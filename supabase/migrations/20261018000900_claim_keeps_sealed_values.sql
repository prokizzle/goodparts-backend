-- GOO-1154 — a claim keeps the source's sealed values; the claim rekey opens them (decision 031).
--
-- WHY
--   seal_guard rule B nulled every sealed value, blind index and key_version on a re-own, and the
--   claim rekey resealed from plaintext. A sealed-only value (plaintext null, `_enc` set: a vault
--   write, GOO-1121, or a tainted model answer, GOO-1146) has no plaintext, so a claim lost it: an
--   anonymous account's sealed-only values were gone once the user signed in. Nick (2026-10-20):
--   losing them is not accepted, and this blocks GOO-1121 and GOO-1146 PR-B's production effect.
--   Nothing is sealed-only in production yet.
--
-- WHAT THIS DOES
--   1. private.claim_sealed_reowns (table_name, row_id, source_id, destination_id): the rows a
--      claim moved with sealed values still under the source's key. The claim rekey (worker,
--      sealing/claim-reseal.ts) opens each under the source's live key versions, reseals the row
--      under the destination's current key and deletes its entry; the sealer leaves a listed row
--      alone until then. No foreign key on source_id: the claim deletes the source at its end.
--      destination_id cascades with the destination account. No client role.
--   2. seal_guard rule B: a re-own the claim marks (app.claim_source = the row's old owner, the
--      new owner the caller) keeps the sealed values and lists the row; any other re-own nulls
--      them as before. Restated from its live body; rule B is the only change.
--   3. claim_anonymous_data sets app.claim_source (transaction-local) before its folds and
--      re-owns. An anchored splice of the live body.
--   4. delete_app_data_goodparts deletes the destination's listed rows. An anchored splice.
--   5. parts_track_description_provenance (GOO-1146 B1) predicts which sealed description the
--      guard keeps; it now treats a marked re-own as keeping it, so the stamp survives the claim.
--   6. merge_persons (GOO-1146 B2) carries a secondary's sealed-only summary into the primary. Taken
--      from a listed row it is still under the source's key, so the primary is listed too, under
--      every source the secondary was, and the rekey reseals it. An anchored splice of the live body.
--   7. A claim_rekey is not marked erased while its source still has listed rows (a BEFORE UPDATE
--      trigger on public.deletion_register keeps erased_at null, uncharged). The worker deployed
--      before this one does not know the list; with this it keeps rerunning the rekey until the
--      new worker reseals the rows, and the source's content_key waits. It also backs the new
--      worker's own completion check.
--
-- SAFE BEFORE THE WORKER DEPLOYS
--   The deployed worker's rekey reseals only pending rows, so it leaves a listed row as it is: still
--   sealed under the source's key, plaintext intact, which every reader still reads. It then
--   finishes the rekey, and the source's key may be shredded. The worker that ships with this
--   reseals a listed row's plaintext columns from the plaintext, which needs no source key; only a
--   sealed-only value needs it. Nothing is sealed-only in production, so nothing is lost meanwhile.
--   GOO-1121 and GOO-1146 PR-B2/B3, the first sealed-only writers, must wait for that worker.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The list ------------------------------------------------------------------------------------
create table if not exists private.claim_sealed_reowns (
  table_name text not null,
  row_id uuid not null,
  source_id uuid not null,
  destination_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  -- A row can need more than one source's key: a merge can carry a sealed copy from a row listed
  -- under one claim into a row listed under another (two pending claims into one account).
  primary key (table_name, row_id, source_id)
);
create index if not exists claim_sealed_reowns_source_idx on private.claim_sealed_reowns (source_id);
create index if not exists claim_sealed_reowns_destination_idx on private.claim_sealed_reowns (destination_id);

alter table private.claim_sealed_reowns enable row level security;
revoke all on table private.claim_sealed_reowns from public, anon, authenticated, service_role;

comment on table private.claim_sealed_reowns is
  'GOO-1154: the rows a claim moved with sealed values still under the source''s key. Written by '
  'seal_guard on a re-own claim_anonymous_data marks; read and deleted by the claim rekey (worker), '
  'which reseals each row under the destination''s key; the sealer leaves a listed row alone. Ids '
  'only. Deleted by delete_app_data_goodparts and with the destination account. No client role.';

-- 2. seal_guard rule B ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.seal_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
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

  -- B. Re-own: the owner's key sealed every value, so none survives a new owner. But for the
  -- claim's own re-owns (GOO-1154): claim_anonymous_data marks them with app.claim_source, the
  -- source it is moving, and the new owner is its caller. Those keep every sealed value, blind
  -- index and key_version, still the source's, and the row is listed for the claim rekey, which
  -- opens them under the source's key and reseals them under the new owner's. A sealed-only value
  -- (plaintext null) has nothing to be resealed from, so nulling it would lose it. A marked
  -- re-own goes on to rules A, C and D: a plaintext the same statement changes still drops its
  -- stale copy.
  if (v_new -> 'user_id') is distinct from (v_old -> 'user_id') then
    if (v_old ->> 'user_id') = nullif(current_setting('app.claim_source', true), '')
       and (v_new ->> 'user_id') = (auth.uid())::text
       and jsonb_typeof(v_old -> 'id') = 'string' then
      if exists (select 1 from unnest(v_sealed) c
                  where jsonb_typeof(v_old -> c) <> 'null' and (v_old -> c) <> '[]'::jsonb) then
        insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
        values (tg_table_name, (v_old ->> 'id')::uuid, (v_old ->> 'user_id')::uuid, (v_new ->> 'user_id')::uuid)
        on conflict (table_name, row_id, source_id) do update
          set destination_id = excluded.destination_id, created_at = now();
      end if;
    else
      select jsonb_object_agg(c, null) into v_patch from unnest(v_sealed || array['key_version']) c;
      return jsonb_populate_record(new, v_patch);
    end if;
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
$function$;


revoke all on function private.seal_guard() from public, anon, authenticated, service_role;

comment on function private.seal_guard() is
  'GOO-1026 (decision 031 step 5): keeps sealed values consistent with plaintext-only writers. '
  'B: re-own nulls every sealed value, blind index and key_version, except a re-own the claim marks '
  '(app.claim_source = the old owner, the new owner the caller; GOO-1154), which keeps them and lists '
  'the row in private.claim_sealed_reowns for the claim rekey. A: a plaintext change nulls each '
  'dependent the statement did not rewrite. C: a key_version change that keeps a sealed value raises '
  'seal_guard_partial_reseal. D: a row with nothing sealed never keeps a key_version, on INSERT or UPDATE. '
  'GOO-1027 (step 6): S: under app.seal_only = ''on'' an INSERT raises seal_only_write_inserts, an UPDATE '
  'that changes anything but sealed values, blind indexes, key_version and updated_at raises '
  'seal_only_write_changed_plaintext, and updated_at keeps its old value. '
  'Arguments: ''plain:dep[:dep]''.';

-- 2b. B1's description provenance agrees with the guard ---------------------------------------
-- parts_track_description_provenance (…_description_provenance_sealed_only.sql) predicts which
-- sealed description the guard keeps. A marked re-own keeps it now, so a sealed-only description
-- the model wrote keeps its stamp through the claim, and delete_entry still clears it with the
-- entry it came from. Restated from its live body; v_sealed_kept is the only change.
CREATE OR REPLACE FUNCTION private.parts_track_description_provenance()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_model_write constant boolean :=
    coalesce(current_setting('app.part_corrections', true), '') <> 'rpc'
    and current_user not in ('authenticated', 'anon');
  -- The sealed copy as the seal guard (zz_seal_guard, after this trigger) will leave it: nulled
  -- on a change of owner (rule B), but for a re-own the claim marks (GOO-1154: the old owner is
  -- app.claim_source and the new one the caller, the guard's own test, restated here), and on a
  -- plaintext change that does not rewrite it (rule A).
  v_sealed_kept constant boolean :=
    new.description_enc is not null
    and (tg_op = 'INSERT'
         or ((new.user_id is not distinct from old.user_id
              or coalesce(old.user_id::text = nullif(current_setting('app.claim_source', true), '')
                          and new.user_id = auth.uid(), false))
             and (new.description is not distinct from old.description
                  or new.description_enc is distinct from old.description_enc)));
begin
  if tg_op = 'UPDATE' and coalesce(current_setting('app.seal_only', true), '') = 'on' then
    -- A seal-only write (the sealer, a reseal, verify-and-repair) writes no new description, and
    -- rule S2 refuses it changing this column: the stamp stays.
    new.description_model_written_at := old.description_model_written_at;
  -- A description is its plaintext or, written sealed-only (GOO-1146), its sealed copy alone.
  elsif (new.description is null and not v_sealed_kept)
     or new.description_set_by is distinct from 'model' then
    new.description_model_written_at := null;
  elsif tg_op = 'UPDATE' and new.description is not distinct from old.description
        and (new.description is not null or new.description_enc is not distinct from old.description_enc) then
    -- The text did not change: neither may its provenance (a client cannot stamp it).
    new.description_model_written_at := old.description_model_written_at;
  elsif tg_op = 'UPDATE'
        and coalesce(current_setting('app.description_provenance', true), '') = 'carry' then
    -- A rewrite of the same text by its author's rules (propagate_person_rename swapping a
    -- person's name in it) keeps the provenance it had: renaming a person cannot prove that the
    -- model wrote a description the user may have written.
    new.description_model_written_at := old.description_model_written_at;
  elsif tg_op = 'UPDATE'
        and coalesce(current_setting('app.description_provenance', true), '') = 'inherit'
        and current_user not in ('authenticated', 'anon') then
    -- Text moved from another row or a snapshot (merge_parts taking the secondary's description,
    -- undo_merge restoring the primary's, the claim's fold taking a folded part's): the writer
    -- sets the marker that row carried, as given. Without it a description the model wrote from
    -- an entry would arrive unmarked and outlive that entry's delete. A client role never gets
    -- this: it proves nothing.
    null;
  elsif v_model_write then
    new.description_model_written_at := clock_timestamp();
  elsif tg_op = 'INSERT' then
    -- An RPC re-inserting a row it snapshotted (undo_merge) keeps what the snapshot proved; a
    -- client insert proves nothing.
    new.description_model_written_at := case when current_user in ('authenticated', 'anon') then null
                                             else new.description_model_written_at end;
  else
    -- A correction, merge or claim wrote it: not proof the model did.
    new.description_model_written_at := null;
  end if;
  return new;
end;
$function$;

-- 3. The claim marks its re-owns ---------------------------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_anchor constant text := E'  -- 1. Fold parts that exist in BOTH accounts.
';
  v_splice constant text :=
       E'  -- GOO-1154: every re-own below is the claim''s own. seal_guard keeps the sealed values of
'
    || E'  -- the rows it moves, still under the source''s key, and lists them for the claim rekey.
'
    || E'  perform set_config(''app.claim_source'', v_anon::text, true);

'
    || v_anchor;
begin
  if position('app.claim_source' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'claim_anonymous_data: the part fold anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 4. delete_app_data_goodparts deletes the destination's listed rows -----------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure);
  v_anchor constant text := E'  delete from private.seed_prompt_requests where user_id = p_uid;
';
  v_splice constant text := v_anchor
    || E'  -- GOO-1154: the claim rekey''s list of rows still sealed under a claimed source''s key.
'
    || E'  delete from private.claim_sealed_reowns where destination_id = p_uid;
';
begin
  if position('delete from private.claim_sealed_reowns where destination_id = p_uid' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'delete_app_data_goodparts: the seed_prompt_requests delete anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 7. A claim_rekey waits for its source's listed rows -------------------------------------------------
create or replace function private.claim_rekey_waits_for_listed_rows()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.artifact_kind = 'claim_rekey' and old.erased_at is null and new.erased_at is not null
     and exists (select 1 from private.claim_sealed_reowns r where r.source_id::text = new.artifact_ref) then
    -- Still sealed under the source's key: its key must outlive the reseal. Not an error, and not
    -- charged: the drain simply runs the rekey again next pass. An operator giving up on a row
    -- deletes its listing first, accepting that its sealed-only values are lost.
    raise warning 'claim_rekey kept outstanding: its source still has rows listed for resealing';
    new.erased_at := null;
    new.settled_as := old.settled_as;
  end if;
  return new;
end;
$$;
revoke all on function private.claim_rekey_waits_for_listed_rows() from public, anon, authenticated, service_role;

drop trigger if exists claim_rekey_waits_for_listed_rows on public.deletion_register;
create trigger claim_rekey_waits_for_listed_rows
  before update of erased_at on public.deletion_register
  for each row execute function private.claim_rekey_waits_for_listed_rows();

comment on function private.claim_rekey_waits_for_listed_rows() is
  'GOO-1154: keeps a claim_rekey row outstanding (erased_at null, uncharged) while private.claim_sealed_reowns '
  'still lists rows under its source, so the source''s content_key is not shredded under them.';

-- 6. merge_persons lists a primary that takes a listed row's sealed copy -----------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.merge_persons(uuid,uuid,text)'::regprocedure);
  v_anchor constant text := E'    where id = p_primary_person_id and user_id = v_uid;\n\n  return p_primary_person_id;\n';
  v_splice constant text :=
       E'    where id = p_primary_person_id and user_id = v_uid;\n\n'
    || E'  -- GOO-1154: a sealed copy taken from a row a claim moved is still under the claimed source''s\n'
    || E'  -- key. The primary is listed under every source the secondary was, so each one''s key stays\n'
    || E'  -- until the claim rekey reseals the primary whole.\n'
    || E'  if v_take_sealed then\n'
    || E'    insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)\n'
    || E'    select ''persons'', p_primary_person_id, r.source_id, r.destination_id\n'
    || E'      from private.claim_sealed_reowns r\n'
    || E'     where r.table_name = ''persons'' and r.row_id = p_secondary_person_id\n'
    || E'    on conflict (table_name, row_id, source_id) do nothing;\n'
    || E'  end if;\n\n'
    || E'  return p_primary_person_id;\n';
begin
  if position('GOO-1154: a sealed copy taken from a row a claim moved' in v_def) > 0 then
    return;
  end if;
  if position('v_take_sealed' in v_def) = 0 then
    raise exception 'merge_persons: no v_take_sealed (GOO-1146 B2) to list a carried sealed copy by';
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'merge_persons: the primary update anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

reset statement_timeout;
reset lock_timeout;
