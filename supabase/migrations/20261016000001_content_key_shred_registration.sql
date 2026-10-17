-- GOO-1035 — Register every deleted account's content key for crypto-shredding, and a claim's
-- rekey before its source's key (decision 031 step 14).
--
-- Decision 031 keeps each user's DEK wrapped in DynamoDB (goodparts-user-keys). Deleting an
-- account must turn that item into a permanent tombstone (UpdateItem, never DeleteItem), so the
-- account's ciphertext in backups and PITR copies cannot be opened once DynamoDB's recovery
-- window passes. Only the worker holds the AWS rights, so the database writes the debt down
-- and the worker pays it, as it already does for Storage objects and vendor records
-- (deletion_register, GOO-670):
--
--   content_key  (ref = the deleted user id) — the worker tombstones that user's key item.
--   claim_rekey  (ref = the anonymous source's id, user_id = the destination) — the worker
--                reseals the rows claim_anonymous_data re-owned, under the destination's keys,
--                and only then lets the source's content_key go.
--
-- Why the rekey comes after the claim, not before it (Nick, 2026-10-08): private.seal_guard
-- nulls every sealed value, blind index and key_version on a re-own (20261008000700), so
-- anything resealed before claim_anonymous_data moves the rows would be thrown away by it. The
-- worker reseals after, from the rows as the destination now owns them. Until the contract
-- step the plaintext is still there to reseal from. Before plaintext goes (GOO-1036), the guard
-- must keep the source's sealed values on a re-own so the rekey can open them with the source's
-- key, and that key must still exist: hence the ordering, built now.
--
-- Where the rows are written:
--   * A BEFORE DELETE trigger on auth.users registers content_key for every deleted account. It
--     sees every path: delete_account, the operator's delete, the orphaned-anonymous sweep, the
--     anonymous source a claim deletes, and a dashboard delete that bypasses all of them.
--   * An AFTER UPDATE trigger on account_merge_claims registers claim_rekey when a claim is first
--     consumed. claim_anonymous_data is the only writer of consumed_at, and runs as the
--     destination, so auth.uid() names it. The update precedes the source's delete in the same
--     transaction.
--
-- Both go to vendor_erasure_inbox, not straight into deletion_register: a worker that does not
-- know these kinds never admits them, so they cannot sit unhandled at the head of its oldest-first
-- batch (20261001000004). The worker that does admits them only while content sealing is on, the
-- only time it has the AWS rights to act.
--
-- Like the vendor trigger, registration never blocks a deletion: a failure is a warning with the
-- SQLSTATE and no uid. An unregistered key is still never used again (the account's rows are
-- gone, and a key is created only to seal pending rows), but it is not shredded, which is why the
-- warning matters.
--
-- Statement by statement, not one transaction (20261001000004's header); every statement is safe
-- to re-run. 5s lock_timeout, as for the earlier triggers on auth.users.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The kinds ------------------------------------------------------------------------------------

-- Dropped and re-added NOT VALID: each predicate is strictly weaker than the one it replaces.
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
    'claim_rekey'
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
    'claim_rekey'
  ))
  not valid;

comment on table public.vendor_erasure_inbox is
  'Rows the auth.users and account_merge_claims triggers write, waiting for a worker that knows '
  'their kind to move them into deletion_register with admit_vendor_erasure_kinds. Vendor '
  'records (20261001000004) and, since 20261016000001 (GOO-1035), the content-key kinds '
  'content_key and claim_rekey, which a worker admits only while content sealing is on. Kept '
  'apart so a worker never reads a kind it does not know. Restricted: no client role.';

comment on constraint deletion_register_artifact_kind_check on public.deletion_register is
  'content_key: a deleted user id whose DynamoDB key item the worker tombstones (crypto-shredding). '
  'claim_rekey: an anonymous source id; user_id is the destination whose re-owned rows the worker '
  'reseals before the source''s content_key is shredded (20261016000001, GOO-1035). The other '
  'kinds are described on the artifact_kind column.';

-- 2. Every deleted account's key -------------------------------------------------------------------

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

drop trigger if exists register_content_key_on_user_delete on auth.users;

create trigger register_content_key_on_user_delete
  before delete on auth.users
  for each row execute function public.register_content_key_on_user_delete();

-- 3. A claim's rekey ---------------------------------------------------------------------------------

create or replace function public.register_claim_rekey_on_consume()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_destination uuid := auth.uid();
begin
  -- Only claim_anonymous_data consumes a claim, as the destination. Without a caller there is no
  -- destination to reseal for; the source's key is shredded all the same.
  if v_destination is null or new.anon_user_id is null or v_destination = new.anon_user_id then
    return null;
  end if;
  begin
    insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
    values (v_destination, 'claim_rekey', new.anon_user_id::text)
    on conflict (artifact_kind, artifact_ref) do nothing;
  exception
    when others then
      raise warning 'claim rekey registration failed (%)', sqlstate;
  end;
  return null;
end;
$$;

revoke all on function public.register_claim_rekey_on_consume() from public, anon, authenticated;

drop trigger if exists register_claim_rekey_on_consume on public.account_merge_claims;

create trigger register_claim_rekey_on_consume
  after update of consumed_at on public.account_merge_claims
  for each row
  when (old.consumed_at is null and new.consumed_at is not null)
  execute function public.register_claim_rekey_on_consume();

reset statement_timeout;
reset lock_timeout;
