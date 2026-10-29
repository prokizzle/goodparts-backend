-- GOO-1136 PR1 — Record each rotated user's live key versions, and register the rekey a rotation
-- owes (decision 031, "Rotation").
--
-- A user's DEK is rotated only on suspected compromise: the worker writes version N+1 into the
-- user's DynamoDB key item, then a lazy rekey reseals every row still under an older version, and
-- only then retires the old wrap. DynamoDB stays the authority on keys. This table holds no key
-- material, only which version numbers are live, so the database can hold writers to them (PR3:
-- the seal_guard version floor and the blind-index count check) without asking AWS.
--
--   private.user_key_state   one row per user who was ever rotated. No row means version 1 only,
--                            which is every user today, so nothing here changes their writes.
--   record_key_rotation      service_role: N becomes N+1, and a user_rekey row is registered in
--                            the same transaction, so a rotation cannot be recorded without its
--                            rekey.
--   record_key_retired       service_role: drops an old version from the live list, under the
--                            account lock, and refuses while any row or name event still names it.
--   delete_account_core      its residue count leaves out user_rekey, as it does the other key kinds.
--
-- user_rekey (ref = '<user id>:<the version rotated from>', user_id = the user) goes to
-- vendor_erasure_inbox like the other key kinds (20261016000001): a worker that does not know the
-- kind never admits it. Its erased_at means the old version's wrap is gone from DynamoDB.
--
-- The order the worker keeps, so the live list here is never narrower than DynamoDB's:
--   rotate:  DynamoDB adds the new wrap first, then record_key_rotation.
--   retire:  record_key_retired first, then DynamoDB removes the old wrap.
--
-- No foreign key to auth.users, on purpose. A key bookkeeping row is not account data: like
-- deletion_register it would otherwise join GOO-827's claim and delete_app_data coverage lists and
-- the account-deletion manifest the delete dialog is generated from. The auth.users delete trigger
-- that registers content_key removes the row instead.
--
-- Statement by statement, not one transaction (20261001000004's header); every statement is safe
-- to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The live versions ---------------------------------------------------------------------------

create table if not exists private.user_key_state (
  user_id         uuid primary key,
  current_version integer not null,
  live_versions   integer[] not null,
  rotated_at      timestamptz not null default now(),
  constraint user_key_state_current_range check (current_version between 2 and 65535),
  constraint user_key_state_current_is_live check (current_version = any(live_versions)),
  constraint user_key_state_current_is_newest check (current_version >= all(live_versions)),
  constraint user_key_state_live_range
    check (1 <= all(live_versions) and 65535 >= all(live_versions))
);

alter table private.user_key_state enable row level security;
revoke all on table private.user_key_state from public, anon, authenticated, service_role;

comment on table private.user_key_state is
  'GOO-1136: the key versions a rotated user has live, newest first, and the one new values seal '
  'under. Version numbers only; DynamoDB holds the keys. No row means version 1 only. Written by '
  'record_key_rotation and record_key_retired; removed when the account is deleted.';

-- 2. The kind ------------------------------------------------------------------------------------

alter table public.deletion_register
  drop constraint if exists deletion_register_artifact_kind_check;

alter table public.deletion_register
  add constraint deletion_register_artifact_kind_check
  check (artifact_kind in (
    'storage_object',
    'assemblyai_transcript',
    'assemblyai_upload',
    'posthog_person',
    'revenuecat_subscriber',
    'posthog_person_if_orphan',
    'content_key',
    'claim_rekey',
    'user_rekey'
  ))
  not valid;

alter table public.vendor_erasure_inbox
  drop constraint if exists vendor_erasure_inbox_artifact_kind_check;

alter table public.vendor_erasure_inbox
  add constraint vendor_erasure_inbox_artifact_kind_check
  check (artifact_kind in (
    'posthog_person',
    'revenuecat_subscriber',
    'posthog_person_if_orphan',
    'content_key',
    'claim_rekey',
    'user_rekey'
  ))
  not valid;

comment on constraint deletion_register_artifact_kind_check on public.deletion_register is
  'content_key: a deleted user id whose DynamoDB key item the worker tombstones (crypto-shredding). '
  'claim_rekey: an anonymous source id; user_id is the destination whose re-owned rows the worker '
  'reseals before the source''s content_key is shredded (20261016000001, GOO-1035). user_rekey: '
  '''<user id>:<version>'', a rotated user whose rows the worker reseals off that version before '
  'its wrap is retired (GOO-1136). The other kinds are described on the artifact_kind column.';

-- 3. Rotation ------------------------------------------------------------------------------------

create or replace function public.record_key_rotation(
  p_user_id uuid,
  p_from_version integer,
  p_to_version integer
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state private.user_key_state%rowtype;
  v_current integer;
begin
  if p_user_id is null or p_from_version is null or p_to_version is null then
    raise exception 'key_rotation_invalid' using errcode = '22023';
  end if;
  -- The account lock serialises rotations: a first rotation has no state row for FOR UPDATE to
  -- lock, so two 1-to-2 calls would otherwise both pass and record live_versions [2, 2, 1].
  perform public.lock_account_for_write(p_user_id);
  -- The key-share lock holds off a delete of the account (delete_account or a direct auth delete)
  -- until this commits, so the content_key trigger always sees, and removes, the row written here.
  perform 1 from auth.users u where u.id = p_user_id for key share;
  if not found then
    raise exception 'key_rotation_no_user' using errcode = '22023';
  end if;

  select * into v_state from private.user_key_state s where s.user_id = p_user_id for update;
  v_current := coalesce(v_state.current_version, 1);

  -- A retry of the rotation already recorded: the rekey row is already registered.
  if v_current = p_to_version and p_from_version = p_to_version - 1 then
    return;
  end if;
  if p_from_version <> v_current or p_to_version <> v_current + 1 then
    raise exception 'key_rotation_out_of_order'
      using errcode = '40001', detail = format('recorded %s, asked %s to %s', v_current, p_from_version, p_to_version);
  end if;

  insert into private.user_key_state (user_id, current_version, live_versions)
  values (p_user_id, p_to_version, array[p_to_version, p_from_version])
  on conflict (user_id) do update
    set current_version = excluded.current_version,
        live_versions   = array[excluded.current_version] || private.user_key_state.live_versions,
        rotated_at      = now();

  insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
  values (p_user_id, 'user_rekey', p_user_id::text || ':' || p_from_version::text)
  on conflict (artifact_kind, artifact_ref) do nothing;
end;
$$;

revoke all     on function public.record_key_rotation(uuid, integer, integer) from public, anon, authenticated;
grant  execute on function public.record_key_rotation(uuid, integer, integer) to service_role;

comment on function public.record_key_rotation(uuid, integer, integer) is
  'GOO-1136: records that the worker wrote p_to_version (= p_from_version + 1) into the user''s '
  'DynamoDB key item, and registers the user_rekey that reseals the user''s rows off p_from_version. '
  'Idempotent on a retry. service_role only.';

-- 4. Retirement ----------------------------------------------------------------------------------

create or replace function public.record_key_retired(p_user_id uuid, p_version integer)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state private.user_key_state%rowtype;
  v_table record;
  v_in_use boolean;
begin
  if p_user_id is null or p_version is null then
    raise exception 'key_retire_invalid' using errcode = '22023';
  end if;

  -- Serialised with the user's writes, so none can land under p_version between the check below
  -- and the update.
  perform public.lock_account_for_write(p_user_id);

  select * into v_state from private.user_key_state s where s.user_id = p_user_id for update;
  -- Never rotated, or already retired: nothing to drop. A retry after the DynamoDB step lands here.
  if not found or not (p_version = any(v_state.live_versions)) then
    return;
  end if;
  if p_version = v_state.current_version then
    raise exception 'key_retire_current' using errcode = '22023';
  end if;

  -- Every table whose rows name the key version they are sealed under. Found from the catalog, so
  -- a sealed table added later is covered without editing this function.
  for v_table in
    select c.table_schema, c.table_name
      from information_schema.columns c
      join information_schema.columns u
        on u.table_schema = c.table_schema and u.table_name = c.table_name and u.column_name = 'user_id'
     where c.table_schema = 'public' and c.column_name = 'key_version'
  loop
    execute format('select exists (select 1 from %I.%I where user_id = $1 and key_version = $2)',
                   v_table.table_schema, v_table.table_name)
      into v_in_use using p_user_id, p_version;
    if v_in_use then
      raise exception 'key_version_in_use'
        using errcode = '40001', detail = format('%I still has rows under the version', v_table.table_name);
    end if;
  end loop;

  -- A pending name event's sealed names are keyed to key_user_id, not always the event's owner:
  -- the old name, and since 20261026000100 a person rename's destination (new_name_enc), which the
  -- drain opens under key_user_id too (person-rename-sealed.ts).
  if exists (select 1 from private.name_events e
              where e.key_user_id = p_user_id
                and (e.old_key_version = p_version or e.new_key_version = p_version)) then
    raise exception 'key_version_in_use'
      using errcode = '40001', detail = 'name_events still has names under the version';
  end if;

  update private.user_key_state s
     set live_versions = array_remove(s.live_versions, p_version)
   where s.user_id = p_user_id;
end;
$$;

revoke all     on function public.record_key_retired(uuid, integer) from public, anon, authenticated;
grant  execute on function public.record_key_retired(uuid, integer) to service_role;

comment on function public.record_key_retired(uuid, integer) is
  'GOO-1136: drops p_version from the user''s live versions before the worker removes its wrap. '
  'Refuses (40001 key_version_in_use) while any row of a key_version table, or a pending name '
  'event, still names it, and refuses the current version. Values nested in a sealed merge '
  'snapshot are the worker''s to check: SQL cannot open them. Idempotent. service_role only.';

-- 5. The row goes with the account ----------------------------------------------------------------

create or replace function public.register_content_key_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
    values (old.id, 'content_key', old.id::text)
    on conflict (artifact_kind, artifact_ref) do nothing;
    -- GOO-1136: the key versions are bookkeeping for a key the content_key row shreds.
    delete from private.user_key_state where user_id = old.id;
  exception
    -- A deletion is never held hostage by key bookkeeping. No uid in the message: warnings
    -- reach the database log, which is not where account identifiers belong.
    when others then
      raise warning 'content key registration failed during account deletion (%)', sqlstate;
  end;
  -- A BEFORE ROW trigger that returns NULL silently cancels the delete.
  return old;
end;
$$;

revoke all on function public.register_content_key_on_user_delete() from public, anon, authenticated;

-- 6. The residue an account delete reports leaves out user_rekey ---------------------------------
-- 20261017000050 left the key kinds out of delete_account_core's residue count: their shredding
-- does not gate a delete's fulfilment. user_rekey is key bookkeeping too, so once a worker admits
-- one into deletion_register it must not inflate the count either (Sentry on #1246). An anchored
-- splice of the live body: it refuses unless the filter is there exactly once, so a later change to
-- the body fails here rather than being overwritten. The ACL survives CREATE OR REPLACE.
do $$
declare
  v_def text := pg_get_functiondef('public.delete_account_core(uuid)'::regprocedure);
  v_anchor constant text := E'and artifact_kind not in (''content_key'', ''claim_rekey'');';
  v_splice constant text := E'and artifact_kind not in (''content_key'', ''claim_rekey'', ''user_rekey'');';
begin
  if position(v_splice in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'delete_account_core: the residue filter anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;
