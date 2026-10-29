-- GOO-1136 PR3 — Hold writers to a rotated user's live key versions (decision 031 "Rotation").
--
-- PR1 recorded each rotated user's live versions (private.user_key_state); PR2's worker rotates and
-- rekeys. Two checks now use that record, both from the database's side, so no writer can quietly
-- keep using a version the user has moved off, and writes are never frozen (Nick, 2026-10-24):
--
--   1. The version floor. A BEFORE trigger on every sealed table, zzz_key_version_floor, refuses
--      (40001 stale_key_version) a write that puts sealed bytes under a version older than the
--      user's current one: an INSERT with a key_version, or an UPDATE that changes key_version or a
--      sealed value. It is named to fire after zz_seal_guard, so it judges the row the guard leaves.
--      A plaintext edit of a row still under the old version is not refused (it writes no sealed
--      bytes), nor is the claim's own re-own, which keeps the source's sealed values and version
--      for the claim rekey (GOO-1154).
--   2. Every live version's blind index. The five sealed name writers take the name's index under
--      each live version (p_name_bidxs, and reconcile_person_sealed's p_resolved_bidxs) and look a
--      collision up under all of them. They now refuse (40001 stale_key_version) a list shorter than
--      the user's live versions, which only a caller that has not seen a rotation sends. A null or
--      empty list (the plaintext path: no keys) is not checked; until step 15 the canonical_name
--      unique indexes still hold uniqueness there. The call is spliced into each live definition
--      (section 3), so the name propagation switch's rename_person_sealed stays as it is.
--
-- Both start only once the rotation has settled: KEY_ROTATION_SETTLE (15 minutes) after rotated_at,
-- the keyring's 10-minute cache lifetime plus margin. Until then a worker process may still cache
-- the old current version, and neither stage treats 40001 as transient, so refusing it would fail
-- that user's entries. Inside the window the user rekey sweeps any old-version row on every pass,
-- and it retires the old version only after the same window (USER_REKEY_RETIRE_AFTER_MS in
-- backend/worker/src/user-rekey.ts; the two must stay equal). After it, a refusal means a stale
-- writer, which is the point.
--
-- The vault already treats stale_key_version as a race: it retries once, then sends the plaintext
-- twin (sealed-call.ts). That fallback ends at step 15, so before it the vault must refresh its
-- cached versions on that code (GOO-1136 PR4, with GOO-1036).
--
-- No user has a user_key_state row until an operator rotates one, so nothing changes for anyone
-- today. The worker that rotates (PR2) must be deployed first.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The settled floor ---------------------------------------------------------------------------

create or replace function private.rotation_settle_window()
returns interval
language sql
immutable
set search_path = ''
as $$ select interval '15 minutes' $$;

comment on function private.rotation_settle_window() is
  'GOO-1136: how long after a rotation the version floor and the blind-index count apply: the '
  'keyring cache lifetime plus margin. Equal to USER_REKEY_RETIRE_AFTER_MS in the worker.';

-- The trigger runs as whichever role writes the table. service_role writes sealed tables directly
-- and has no USAGE on schema private, so the lookup is a definer function in public that only the
-- trigger's writers may execute.
--
-- clock_timestamp, not now(): a writer whose transaction began before the boundary may get the
-- account lock only after the user rekey retired a version (Copilot on #1259). Inside the window the
-- floor is the oldest live version, so a later rotation never reopens a version already retired.
-- undo_merge restores its snapshot's rows as they were sealed (app.snapshot_restore): any live version
-- is taken, since the user rekey reseals them and retirement waits for no row to use the old one.
create or replace function public.key_version_floor(p_user_id uuid)
returns integer
language sql
volatile
security definer
set search_path = ''
as $$
  select case
           when s.rotated_at <= clock_timestamp() - private.rotation_settle_window()
                and current_setting('app.snapshot_restore', true) is distinct from 'on'
             then s.current_version
           else (select min(v) from unnest(s.live_versions) v)
         end
    from private.user_key_state s
   where s.user_id = p_user_id
$$;

revoke all     on function public.key_version_floor(uuid) from public, anon, authenticated;
grant  execute on function public.key_version_floor(uuid) to service_role;

comment on function public.key_version_floor(uuid) is
  'GOO-1136: the oldest key version a user''s new sealed writes may use: the current one once their '
  'last rotation has settled (rotation_settle_window), else, and for undo_merge''s restore, the oldest '
  'live one. Null for a user never rotated. service_role only.';

create or replace function private.sealed_version_floor_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_new jsonb := to_jsonb(new);
  v_old jsonb;
  v_floor integer;
begin
  if jsonb_typeof(v_new -> 'key_version') <> 'number' then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    v_old := to_jsonb(old);
    -- The claim's own re-own keeps the source's version for the claim rekey (GOO-1154).
    if (v_new -> 'user_id') is distinct from (v_old -> 'user_id')
       and (v_old ->> 'user_id') = nullif(current_setting('app.claim_source', true), '') then
      return new;
    end if;
    -- No sealed byte written: a plaintext edit of a row still under its old version.
    if (v_new -> 'key_version') is not distinct from (v_old -> 'key_version')
       and not exists (select 1 from jsonb_object_keys(v_new) k(col)
                        where (k.col like '%\_enc' or k.col like '%\_bidx')
                          and (v_new -> k.col) is distinct from (v_old -> k.col)
                          and jsonb_typeof(v_new -> k.col) <> 'null') then
      return new;
    end if;
  end if;
  v_floor := public.key_version_floor((v_new ->> 'user_id')::uuid);
  if v_floor is not null and (v_new ->> 'key_version')::integer < v_floor then
    raise exception 'stale_key_version'
      using errcode = '40001',
            detail = format('%I: a sealed write under a key version older than the user''s current one', tg_table_name);
  end if;
  return new;
end;
$$;

revoke all on function private.sealed_version_floor_guard() from public, anon, authenticated;

comment on function private.sealed_version_floor_guard() is
  'GOO-1136: refuses a sealed write under a key version older than the user''s settled current one.';

do $$
declare
  v_table text;
begin
  foreach v_table in array array[
    'entries', 'entry_parts', 'entry_persons', 'parts', 'persons', 'insights', 'memory', 'forecasts',
    'prompts', 'part_suggestions', 'part_relationships', 'part_visits', 'part_merge_history'
  ] loop
    execute format('drop trigger if exists zzz_key_version_floor on public.%I', v_table);
    execute format(
      'create trigger zzz_key_version_floor before insert or update on public.%I '
      'for each row execute function private.sealed_version_floor_guard()', v_table);
  end loop;
end;
$$;

-- 2. Every live version's index ------------------------------------------------------------------

create or replace function private.assert_bidxs_cover_live(p_user_id uuid, p_bidxs bytea[])
returns void
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_live integer;
begin
  -- No list, or an empty one: the caller has no keys (sealing off, or keys it could not load), so
  -- the write takes the plaintext path.
  if coalesce(cardinality(p_bidxs), 0) = 0 then
    return;
  end if;
  select cardinality(s.live_versions) into v_live
    from private.user_key_state s
   where s.user_id = p_user_id
     and s.rotated_at <= clock_timestamp() - private.rotation_settle_window();
  if v_live is not null and cardinality(p_bidxs) < v_live then
    raise exception 'stale_key_version'
      using errcode = '40001', detail = 'fewer blind indexes than the user has live key versions';
  end if;
end;
$$;

revoke all on function private.assert_bidxs_cover_live(uuid, bytea[]) from public, anon, authenticated;

comment on function private.assert_bidxs_cover_live(uuid, bytea[]) is
  'GOO-1136: refuses a sealed name write whose blind-index list is shorter than the user''s live '
  'key versions, once their last rotation has settled. A null or empty list (the plaintext path) passes.';

-- 3. The five writers check the list ---------------------------------------------------------------
-- Each is spliced from its live definition, never restated whole: since PR3 was first drafted the
-- name propagation switch (20261025000300) and 20261026000100 rewrote rename_person_sealed and
-- merge_parts_sealed, and a restated body would quietly undo them. The one statement goes right
-- after the account lock. Each splice refuses unless its anchor is there exactly once, so a later
-- change to a body fails here instead of being overwritten; a writer already carrying the call is
-- left as it is. CREATE OR REPLACE keeps each function's owner and ACL.
do $$
declare
  v_writer record;
  v_def text;
  v_anchor text;
  v_check text;
begin
  for v_writer in
    select * from (values
      ('public.reconcile_part_v2(uuid,uuid,text,role_category,text,numeric,text,text,integer,bytea,bytea[],bytea,bytea,bytea)'::regprocedure,
       'p_user_id', array['p_name_bidxs']),
      ('public.reconcile_person_sealed(uuid,uuid,text,mention_kind,text,numeric,numeric,numeric,text,text[],uuid,timestamp with time zone,boolean,uuid,timestamp with time zone,text,boolean,bytea[],bytea[],integer,bytea,bytea,bytea,bytea,bytea,bytea)'::regprocedure,
       'p_user_id', array['p_name_bidxs', 'p_resolved_bidxs']),
      ('public.rename_part_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],text[])'::regprocedure,
       'v_uid', array['p_name_bidxs']),
      ('public.rename_person_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,text[])'::regprocedure,
       'v_uid', array['p_name_bidxs']),
      ('public.merge_parts_sealed(uuid,uuid,text,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,bytea,text[],text)'::regprocedure,
       'v_uid', array['p_name_bidxs'])
    ) as w(proc, uid, lists)
  loop
    v_def := pg_get_functiondef(v_writer.proc);
    v_anchor := format(E'  perform public.lock_account_for_write(%s);\n', v_writer.uid);
    select string_agg(format(E'  perform private.assert_bidxs_cover_live(%s, %s);\n', v_writer.uid, l), '')
      into v_check from unnest(v_writer.lists) as l;
    v_check := E'  -- GOO-1136: every live key version''s index, once a rotation has settled.\n' || v_check;

    if position('private.assert_bidxs_cover_live(' in v_def) > 0 then
      continue;
    end if;
    if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
      raise exception '%: the account lock anchor is not there exactly once', v_writer.proc;
    end if;
    execute replace(v_def, v_anchor, v_anchor || v_check);
  end loop;
end
$$;

-- 4. undo_merge restores its snapshot under the versions it was sealed with ----------------------------
-- The snapshot's rows keep their key_version and ciphertext; the user rekey reseals snapshots only
-- after the window (Sentry and Copilot on #1259). Spliced, as section 3, right after the lock.
do $$
declare
  v_def text := pg_get_functiondef('public.undo_merge(uuid)'::regprocedure);
  v_anchor constant text := E'  perform public.lock_account_for_write(v_uid);\n';
begin
  if position('app.snapshot_restore' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'undo_merge: the account lock anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_anchor
    || E'  -- GOO-1136: the restored rows may stay under any live key version (key_version_floor).\n'
    || E'  perform set_config(''app.snapshot_restore'', ''on'', true);\n');
end
$$;

revoke all on function public.reconcile_part_v2(uuid, uuid, text, role_category, text, numeric, text, text, integer, bytea, bytea[], bytea, bytea, bytea) from public, anon, authenticated;
revoke all on function public.reconcile_person_sealed(uuid, uuid, text, mention_kind, text, numeric, numeric, numeric, text, text[], uuid, timestamp with time zone, boolean, uuid, timestamp with time zone, text, boolean, bytea[], bytea[], integer, bytea, bytea, bytea, bytea, bytea, bytea) from public, anon, authenticated;

reset statement_timeout;
reset lock_timeout;
