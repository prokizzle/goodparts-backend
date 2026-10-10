-- GOO-1027: decision 031 step 6, seal-only writes.
--
-- The worker's sealer (backend/worker/src/sealing/sealer.ts) seals what is already stored: it
-- reads a row's plaintext, seals it, and writes back only the sealed siblings, blind indexes and
-- key_version. Those UPDATEs fire the tables' set_updated_at triggers, so without this every
-- sealed row would look freshly edited. updated_at is read as "last edit" by suggest-prompts'
-- follow-up cadence, the stranded-completion sweep (both in the worker) and the app's entry
-- mapper and push routing. The first sweep after sealing is switched on seals every old row of
-- a user, and the step-8 backfill seals everyone's.
--
-- WHAT IT CHANGES
--   private.seal_guard() (the zz_seal_guard trigger on all 13 sealed tables, from
--   …_encryption_expand.sql) gains one rule, S, for a transaction that set
--   app.seal_only = 'on' (set_config(..., true), so it ends with the transaction):
--     S1. INSERT raises seal_only_write_inserts: the sealer never inserts.
--     S2. UPDATE: if any column other than the sealed values, blind indexes, key_version and
--         updated_at differs from OLD, raise seal_only_write_changed_plaintext. The mark cannot
--         hide a plaintext edit, and a sealer bug that would write plaintext fails loudly.
--     S3. UPDATE: updated_at is put back to OLD's, where the table has one. zz_seal_guard sorts
--         after every *_updated_at trigger, so it sees the value set_updated_at wrote.
--   Rules A to D run after S exactly as before, so a seal-only write still has to satisfy rule C
--   and the sealed CHECKs.
--   Without the mark nothing changes.
--
-- Who can set the mark: any session can call set_config, but PostgREST exposes no way to set an
-- arbitrary GUC, and the mark only ever narrows what a statement may do (S1, S2) and keeps a
-- timestamp (S3). No grant changes.
--
-- The body is restated from the expand migration with only rule S added. CREATE OR REPLACE keeps
-- the owner, ACL and the 13 triggers; the revoke and comment are restated. Safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function private.seal_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_new jsonb;
  v_old jsonb;
  v_patch jsonb := '{}'::jsonb;
  v_sealed text[] := '{}';
  v_link text[];
  v_dep text;
  v_seal_only constant boolean := coalesce(current_setting('app.seal_only', true), '') = 'on';
  i int;
begin
  -- Every sealed value and blind index on this table, from the 'plain:dep[:dep]' arguments.
  for i in 0 .. tg_nargs - 1 loop
    v_sealed := v_sealed || (string_to_array(tg_argv[i], ':'))[2:];
  end loop;

  v_new := to_jsonb(new);

  -- S1. The sealer only rewrites rows that exist.
  if tg_op = 'INSERT' and v_seal_only then
    raise exception 'seal_only_write_inserts'
      using errcode = 'P0001', detail = format('%I: INSERT under app.seal_only', tg_table_name);
  end if;

  -- D on INSERT: a new row with nothing sealed names no version. The per-column CHECKs require a
  -- version only beside a sealed value, so without this an unsealed row could arrive versioned and
  -- be picked up by the (user_id, key_version) rekey sweep. An empty alias index does not count.
  if tg_op = 'INSERT' then
    if jsonb_typeof(v_new -> 'key_version') <> 'null'
       and not exists (select 1 from unnest(v_sealed) c
                        where jsonb_typeof(v_new -> c) <> 'null' and (v_new -> c) <> '[]'::jsonb) then
      return jsonb_populate_record(new, jsonb_build_object('key_version', null));
    end if;
    return new;
  end if;

  v_old := to_jsonb(old);

  -- S2 and S3. A seal-only write changes sealed values and nothing else, and is not an edit.
  if v_seal_only then
    if (v_new - (v_sealed || array['key_version', 'updated_at']))
       is distinct from (v_old - (v_sealed || array['key_version', 'updated_at'])) then
      raise exception 'seal_only_write_changed_plaintext'
        using errcode = 'P0001',
              detail = format('%I: a seal-only write changed a column that is not sealed', tg_table_name);
    end if;
    if v_old ? 'updated_at' then
      v_patch := jsonb_build_object('updated_at', v_old -> 'updated_at');
    end if;
  end if;

  -- B. Re-own: the owner's key sealed every value, so none survives a new owner.
  if (v_new -> 'user_id') is distinct from (v_old -> 'user_id') then
    select jsonb_object_agg(c, null) into v_patch from unnest(v_sealed || array['key_version']) c;
    return jsonb_populate_record(new, v_patch);
  end if;

  -- A. A changed plaintext takes down each dependent the same statement did not rewrite.
  for i in 0 .. tg_nargs - 1 loop
    v_link := string_to_array(tg_argv[i], ':');
    if (v_new -> v_link[1]) is distinct from (v_old -> v_link[1]) then
      foreach v_dep in array v_link[2:] loop
        if jsonb_typeof(v_old -> v_dep) <> 'null' and (v_new -> v_dep) is not distinct from (v_old -> v_dep) then
          v_patch := v_patch || jsonb_build_object(v_dep, null);
        end if;
      end loop;
    end if;
  end loop;

  -- C. A version change reseals the whole row or nothing. An empty alias index ('{}', jsonb '[]')
  -- is the same under every key version, so it is no sealed value to rewrite.
  if (v_new -> 'key_version') is distinct from (v_old -> 'key_version') then
    foreach v_dep in array v_sealed loop
      if jsonb_typeof(v_old -> v_dep) <> 'null' and (v_old -> v_dep) <> '[]'::jsonb
         and (v_new -> v_dep) is not distinct from (v_old -> v_dep)
         and not (v_patch ? v_dep) then
        raise exception 'seal_guard_partial_reseal'
          using errcode = 'P0001',
                detail = format('%I.%I kept its sealed value across a key_version change', tg_table_name, v_dep);
      end if;
    end loop;
  end if;

  -- D. Nothing sealed left: no version to name, whatever the statement set. An empty alias index
  -- does not count (rule C).
  if jsonb_typeof(v_new -> 'key_version') <> 'null'
     and not exists (select 1 from unnest(v_sealed) c
                      where not (v_patch ? c) and jsonb_typeof(v_new -> c) <> 'null'
                        and (v_new -> c) <> '[]'::jsonb) then
    v_patch := v_patch || jsonb_build_object('key_version', null);
  end if;

  if v_patch = '{}'::jsonb then
    return new;
  end if;

  return jsonb_populate_record(new, v_patch);
end;
$$;

revoke all on function private.seal_guard() from public, anon, authenticated, service_role;

comment on function private.seal_guard() is
  'GOO-1026 (decision 031 step 5): keeps sealed values consistent with plaintext-only writers. '
  'B: re-own nulls every sealed value, blind index and key_version. A: a plaintext change nulls each '
  'dependent the statement did not rewrite. C: a key_version change that keeps a sealed value raises '
  'seal_guard_partial_reseal. D: a row with nothing sealed never keeps a key_version, on INSERT or UPDATE. '
  'GOO-1027 (step 6): S: under app.seal_only = ''on'' an INSERT raises seal_only_write_inserts, an UPDATE '
  'that changes anything but sealed values, blind indexes, key_version and updated_at raises '
  'seal_only_write_changed_plaintext, and updated_at keeps its old value. '
  'Arguments: ''plain:dep[:dep]''.';

reset statement_timeout;
reset lock_timeout;
