-- operator_delete_account: delete an account on a rights request, the way delete_account does,
-- and record it against the request (GOO-895, GOO-668 C7).
--
-- WHY. An operator fulfilling an emailed or recorded deletion request had one tool: the
-- dashboard's "Delete user" (or auth.admin.deleteUser), which is a plain `delete from auth.users`.
-- The auth.users BEFORE DELETE triggers fire on that path (vendor erasure, the queue purge, the
-- withdrawal and consent history), but delete_account's own steps do not:
--   * register_goodparts_residue never runs, so audio objects left under `{uid}/` in entry-audio
--     and AssemblyAI transcript ids on entries are destroyed with no record. The operator path also
--     skips the client's own Storage API purge, so EVERY audio object is residue there;
--   * llm_calls has no FK and is orphaned;
--   * nothing ties the deletion to the request that asked for it.
-- operator_delete_account_test.sql part A pins that gap.
--
-- WHAT THIS ADDS.
--   1. rights_requests.deletion_executed_at: when the account named by a `delete` request was
--      deleted. It is NOT the response. GOO-654-LAUNCH.md ("Closing a `delete` request") forbids
--      answering `fulfilled` until the worker has erased the PostHog person and the RevenueCat
--      customer (at least 15 minutes later) and the register shows it. Writing outcome =
--      'fulfilled' at deletion time would be the false completion claim that procedure exists to
--      prevent, so the wrapper never sets responded_at or outcome. The operator closes the request
--      with operator_update_rights_request(ref, 'respond', ...) after that check. The issue asked
--      for "outcome"; this is the strictest reading of it (recorded in ADR 021, D2).
--   2. delete_account_core(uid): delete_account's destructive steps, unchanged and in the same
--      order (lock, register residue, purge llm_calls, count residue, delete auth.users), now in
--      one private function. delete_account() keeps its own caller checks and calls it, so the two
--      doors cannot drift. No API role may execute the core, service_role included: a raw
--      service-key call would delete an account with no request on record, the bypass this closes.
--   3. operator_delete_account(...), service_role only. Two modes:
--        * p_ref: the request is on record already (filed in the app, or recorded when the email
--          arrived). Most delete requests are, and a wrapper that always inserted a row would leave
--          the original open in the deadline report. The row must be a `delete`, authenticated,
--          unanswered, and bound to this account: account_uid must already equal p_uid. A request
--          that names no account is refused (rights_request_account_unbound) rather than bound to
--          whatever uid is typed here, because its authentication never covered that account; the
--          operator links it first with operator_update_rights_request(ref, 'authenticate', ...,
--          p_account_uid => ...), so a mistyped uid has to be typed twice. The row gets handled_by,
--          the note (appended to the recorded one, never replacing it) and deletion_executed_at. A
--          second call with an executed reference changes nothing and returns the first execution
--          with already_executed = true, so a re-run after an uncertain SQL-editor session is safe.
--        * no p_ref: the request is recorded in the same transaction through
--          operator_record_rights_request (its validation and reference retry), channel email or
--          web, already authenticated (in_app_code or email_match: a uid alone is not
--          authentication), with the receipt time stated explicitly and no authentication before
--          it. email_match must prove the uid: p_requester_email (the address the request came
--          from) has to equal the account's auth.users.email, case and surrounding spaces aside,
--          so a mistyped uid fails instead of deleting someone else. An account with no email (an
--          anonymous journal) cannot be authenticated by email_match at all.
--      Every argument check and the request write happen in the transaction that deletes, so a
--      refusal or a failed delete leaves neither a request nor a deletion.
--
-- WHO MAY CALL. service_role (or the SQL editor) only, by grant AND by a guard in the body that
-- does not depend on grants. The guard refuses any caller with an auth.uid() (an app session, or
-- a ChatGPT connector token, which is an `authenticated` JWT carrying client_id), any JWT whose
-- role is not service_role, and the anon and authenticated database roles themselves. Checking
-- auth.uid() alone is not enough: the anon key carries no sub, so auth.uid() is null for it too.
-- delete_account_core carries the same guard, except that a caller may name their own uid (the
-- delete_account path). So a later migration's mistaken grant cannot expose either function, and
-- neither can the moment, in a statement-by-statement apply, between a function's creation (new
-- public functions are born with EXECUTE for anon and authenticated by default privilege) and
-- its revoke. service_role is a shared credential, so the database cannot tell operators apart;
-- p_handled_by is required and is the only operator identity, the trust model of C2
-- (20261001000007).
--
-- The account path in the history: the withdrawal history trigger records deletion_path
-- 'operator' (no JWT), and the vendor trigger registers the PostHog person as for any no-JWT
-- deletion (posthog_person for a signed-in account, posthog_person_if_orphan for an anonymous one).
--
-- NOT REACHED, here or by delete_account (the runbook covers them): pending-claim anonymous
-- journals (the claim token lives only on the device), BecomingOne and Simple Rituals data in
-- Firebase goodparts-prod, processors such as Twilio, and backups.
--
-- The Supabase CLI applies this file statement by statement, not in one transaction
-- (20261001000004's header). Every statement is safe to re-run: `add column if not exists`,
-- `drop constraint if exists` before the constraint, and `create or replace`. The core is created
-- before delete_account is restated to call it.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. deletion_executed_at ---------------------------------------------------------------------

-- Nullable, no default: a catalog-only change, no table rewrite.
alter table public.rights_requests
  add column if not exists deletion_executed_at timestamptz;

-- NOT VALID (20260924000001's reasoning): every existing row has the column null, which passes,
-- and NOT VALID still checks every new or updated row.
alter table public.rights_requests
  drop constraint if exists rights_requests_deletion_executed_check;
alter table public.rights_requests
  add constraint rights_requests_deletion_executed_check
  check (deletion_executed_at is null
         or (kind = 'delete' and deletion_executed_at >= received_at)) not valid;

comment on column public.rights_requests.deletion_executed_at is
  'GOO-895: when operator_delete_account deleted the account this delete request names. Written '
  'only by that function. It is not the response: the request is answered with '
  'operator_update_rights_request(ref, ''respond'', ...) after the vendor erasure check.';

-- 2. The shared core --------------------------------------------------------------------------

-- delete_account's body from 20261002000006 after its caller checks, statement for statement.
-- The caller pins and checks the account; this deletes it. The lock is re-entrant (a
-- transaction-scoped advisory lock), so taking it again under a caller that holds it is free,
-- and it keeps the core safe for any future caller that forgets.
create or replace function public.delete_account_core(p_uid uuid)
-- The account's deletion_register rows still outstanding before auth.users went: the audio and
-- transcript copies the drain owes. Vendor rows are written by the auth.users trigger during the
-- delete, so they are never counted (GOO-654-LAUNCH.md says what that means for a response).
returns integer
language plpgsql
security definer
set search_path = public, auth, storage, pgmq, extensions
set statement_timeout = '60s'
as $$
declare
  v_residue integer := 0;
begin
  -- Only the account itself (delete_account, which has pinned and locked it) or the operator.
  -- This holds whatever the grants say, so it also covers the instant between this function's
  -- creation and its revoke below.
  if auth.uid() is distinct from p_uid
     and (auth.uid() is not null
          or coalesce(auth.jwt() ->> 'role', 'service_role') <> 'service_role'
          or current_setting('role', true) in ('anon', 'authenticated')) then
    raise exception 'operator_only' using errcode = '42501';
  end if;

  perform public.lock_account_for_write(p_uid);

  -- Record what the deletion cannot reach, BEFORE the rows carrying the identifiers go, in the
  -- same transaction as the delete below.
  perform public.register_goodparts_residue(p_uid);

  -- llm_calls.user_id is a soft ref (no FK), so it is NOT reached by the auth.users
  -- cascade — purge it explicitly first so no per-user LLM telemetry is orphaned.
  delete from public.llm_calls where user_id = p_uid;

  -- Counted before the cascade, while the rows are still readable under this uid.
  select count(*) into v_residue
    from public.deletion_register
   where user_id = p_uid and erased_at is null;

  -- Every other user-owned table has an ON DELETE CASCADE FK to auth.users, so this
  -- single delete purges the rest; its BEFORE DELETE triggers register the vendor records.
  delete from auth.users where id = p_uid;

  return v_residue;
end;
$$;

-- Directly after the create: the default privileges grant a new public function to anon and
-- authenticated, and the CLI applies this file one statement at a time.
revoke all on function public.delete_account_core(uuid)
  from public, anon, authenticated, service_role;

comment on function public.delete_account_core(uuid) is
  'GOO-895: the destructive half of delete_account, shared with operator_delete_account. '
  'Callable by neither clients nor service_role: only through those two. Refuses (operator_only) '
  'any caller other than the account itself or the operator, whatever the grants say.';

-- 3. delete_account, through the core ---------------------------------------------------------

-- Restated from 20261002000006 with its destructive steps replaced by the core call. The caller
-- checks are unchanged and the statements run in the same order, so the return value is the same
-- integer. CREATE OR REPLACE keeps its ACL (EXECUTE for authenticated).
create or replace function public.delete_account()
returns integer
language plpgsql
security definer
set search_path = public, auth, storage, pgmq, extensions
set statement_timeout = '60s'
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Pin the caller before anything destructive (20260920000002).
  perform public.assert_expected_caller(v_uid);

  -- Serialise against the account-writing RPCs before reading anything (20260920000002).
  perform public.lock_account_for_write(v_uid);

  -- Register the residue, purge llm_calls, delete the account (shared with
  -- operator_delete_account). The caller's JWT is invalid after this returns, so the client
  -- signs out locally.
  return public.delete_account_core(v_uid);
end;
$$;

-- 4. operator_delete_account --------------------------------------------------------------------

-- The first four arguments have no default, as operator_withdraw_account_processing's have none:
-- the operator states each, a null receipt or note included. p_received_at is the RECEIPT time
-- (every deadline counts from it). With p_ref it must be null or equal the recorded receipt.
-- p_requester_email is only for a new email_match request, and is checked, never stored.
create or replace function public.operator_delete_account(
  p_uid uuid,
  p_received_at timestamptz,
  p_note text,
  p_handled_by text,
  p_ref text default null,
  p_channel text default null,
  p_auth_method text default null,
  p_authenticated_at timestamptz default null,
  p_requester_email text default null
)
-- {ref, account_uid, received_at, due_at, deletion_executed_at, residue, already_executed}.
-- residue means what delete_account's return value means: audio and transcript copies only, null
-- on a repeat (that count was taken once, before the account went). Nothing here says the
-- request is complete: the vendors are erased later and the operator responds after checking.
returns jsonb
language plpgsql
security definer
set search_path = public, auth, storage, pgmq, extensions
set statement_timeout = '60s'
as $$
declare
  v_row public.rights_requests;
  v_ref text;
  v_residue integer;
  v_note text;
  v_account_email text;
begin
  -- Only the operator, whatever the grants say (header: WHO MAY CALL). service_role and the SQL
  -- editor carry no sub; the anon key carries none either, so the role is checked as well.
  if auth.uid() is not null
     or coalesce(auth.jwt() ->> 'role', 'service_role') <> 'service_role'
     or current_setting('role', true) in ('anon', 'authenticated') then
    raise exception 'operator_only' using errcode = '42501';
  end if;

  -- Arguments, before anything is locked or written.
  if p_uid is null then
    raise exception 'unknown_account' using errcode = '22023';
  end if;
  if p_handled_by is null then
    raise exception 'invalid_handled_by' using errcode = '22023';
  end if;
  perform public.rights_request_assert_text(p_note, p_handled_by);
  if p_received_at is not null and p_received_at > now() then
    raise exception 'rights_request_receipt_in_future' using errcode = '22023';
  end if;

  if p_ref is not null then
    -- The intake belongs to the recorded request. Accepting it here would mean silently ignoring
    -- it or silently rewriting the record; both hide a mistake.
    if p_channel is not null or p_auth_method is not null or p_authenticated_at is not null
       or p_requester_email is not null then
      raise exception 'rights_request_ref_with_intake' using errcode = '22023',
        hint = 'With p_ref, leave p_channel, p_auth_method, p_authenticated_at and '
               'p_requester_email null.';
    end if;
  else
    if p_received_at is null then
      raise exception 'receipt_time_required' using errcode = '22023',
        hint = 'Pass when the request was received, not when it was read.';
    end if;
    -- in_app requests are filed by the app (submit_rights_request) and arrive with a reference.
    if p_channel is null or p_channel not in ('email', 'web') then
      raise exception 'unknown_rights_request_channel' using errcode = '22023';
    end if;
    if p_auth_method is null or p_auth_method = 'none' then
      raise exception 'authentication_required' using errcode = '22023',
        hint = 'Authenticate the requester first (GOO-654-LAUNCH.md step 2); a uid alone is not proof.';
    end if;
    if p_auth_method not in ('in_app_code', 'email_match') then
      raise exception 'unknown_auth_method' using errcode = '22023';
    end if;
    if p_authenticated_at is not null and p_authenticated_at > now() then
      raise exception 'rights_request_time_in_future' using errcode = '22023';
    end if;
    if p_authenticated_at is not null and p_authenticated_at < p_received_at then
      raise exception 'rights_request_authenticated_before_receipt' using errcode = '22023',
        hint = 'The requester is authenticated after the request arrives: check both times.';
    end if;
    if p_auth_method = 'email_match' and nullif(btrim(p_requester_email), '') is null then
      raise exception 'requester_email_required' using errcode = '22023',
        hint = 'Pass the address the request came from; it must be the account''s email.';
    end if;
  end if;

  -- The account lock, then the request row: submit_rights_request's order. One cycle remains,
  -- and delete_account and the dashboard path share it: when the account is an anonymous claim
  -- source, its auth.users delete needs the account_merge_claims row (ON DELETE SET NULL,
  -- 20260924000001), and a concurrent claim_anonymous_data holds that row FOR UPDATE while it
  -- waits for this lock. Postgres detects the deadlock (40P01) and aborts one transaction whole;
  -- nothing half-done is left, and the runbook says to re-run the call.
  perform public.lock_account_for_write(p_uid);

  if p_ref is not null then
    select * into v_row from public.rights_requests where ref = p_ref for update;
    if not found then
      raise exception 'unknown_rights_request' using errcode = 'P0002';
    end if;
    if v_row.kind <> 'delete' then
      raise exception 'rights_request_not_delete' using errcode = '22023';
    end if;
    -- The request must already name this account. An unbound request is not bound here: its
    -- authentication never covered the uid typed in this call.
    if v_row.account_uid is null then
      raise exception 'rights_request_account_unbound' using errcode = '55000',
        hint = 'Link the account first: operator_update_rights_request(ref, ''authenticate'', '
               '..., p_account_uid => ...).';
    end if;
    if v_row.account_uid <> p_uid then
      raise exception 'rights_request_account_mismatch' using errcode = '55000';
    end if;
    if p_received_at is not null and p_received_at <> v_row.received_at then
      raise exception 'rights_request_receipt_mismatch' using errcode = '22023',
        hint = 'Pass null to use the recorded receipt, or correct the record first.';
    end if;

    -- Already executed: return what happened then, change nothing.
    if v_row.deletion_executed_at is not null then
      return jsonb_build_object(
        'ref', v_row.ref,
        'account_uid', v_row.account_uid,
        'received_at', v_row.received_at,
        'due_at', coalesce(v_row.extended_due_at, v_row.due_at),
        'deletion_executed_at', v_row.deletion_executed_at,
        'residue', null,
        'already_executed', true);
    end if;

    if v_row.authenticated_at is null then
      raise exception 'rights_request_not_authenticated' using errcode = '55000',
        hint = 'Authenticate it first: operator_update_rights_request(ref, ''authenticate'', ...).';
    end if;
    if v_row.responded_at is not null then
      raise exception 'rights_request_already_responded' using errcode = '55000';
    end if;

    -- The operator's note is added to the recorded one (the intake note is evidence), within the
    -- column's 500 characters.
    v_note := case
      when p_note is null then v_row.note
      when v_row.note is null then p_note
      else v_row.note || E'\n' || p_note
    end;
    if char_length(v_note) > 500 then
      raise exception 'rights_request_text_too_long' using errcode = '22023',
        hint = 'The note is appended to the recorded note; shorten it.';
    end if;
  end if;

  -- The account must exist now, under the lock (delete_app_data's pattern).
  if not exists (select 1 from auth.users where id = p_uid) then
    -- Every removal except the claim handoff registers the account's own RevenueCat customer under
    -- its own uid, and neither table ever deletes an admitted row (20261002000002's reasoning).
    if exists (
      select 1 from public.vendor_erasure_inbox i
       where i.artifact_kind = 'revenuecat_subscriber'
         and i.artifact_ref = p_uid::text and i.user_id = p_uid
    ) or exists (
      select 1 from public.deletion_register d
       where d.artifact_kind = 'revenuecat_subscriber'
         and d.artifact_ref = p_uid::text and d.user_id = p_uid
    ) then
      raise exception 'account_already_deleted' using errcode = 'P0002',
        hint = 'Nothing left to delete: run the vendor check (GOO-654-LAUNCH.md) and respond.';
    end if;
    raise exception 'account_not_found' using errcode = 'P0002',
      hint = 'No such account. An anonymous journal claimed into a signed-in account lives on '
             'under that account: find it and delete that one.';
  end if;

  -- email_match proves this uid only if the account's address is the sender's.
  if p_ref is null and p_auth_method = 'email_match' then
    select email into v_account_email from auth.users where id = p_uid;
    if nullif(btrim(v_account_email), '') is null then
      raise exception 'account_has_no_email' using errcode = '22023',
        hint = 'email_match cannot authenticate an account with no email (an anonymous journal). '
               'Use in_app_code.';
    end if;
    if lower(btrim(v_account_email)) <> lower(btrim(p_requester_email)) then
      raise exception 'requester_email_mismatch' using errcode = '22023',
        hint = 'The account''s email is not the sender''s: check the uid.';
    end if;
  end if;

  -- The request record, in the transaction that deletes.
  if p_ref is null then
    v_ref := public.operator_record_rights_request(
      p_kind             => 'delete',
      p_channel          => p_channel,
      p_received_at      => p_received_at,
      p_account_uid      => p_uid,
      p_auth_method      => p_auth_method,
      p_authenticated_at => coalesce(p_authenticated_at, now()),
      p_note             => p_note,
      p_handled_by       => p_handled_by);
  else
    v_ref := v_row.ref;
    update public.rights_requests
       set handled_by = btrim(p_handled_by),
           note = v_note,
           updated_at = now()
     where id = v_row.id;
  end if;

  v_residue := public.delete_account_core(p_uid);

  update public.rights_requests
     set deletion_executed_at = now(), updated_at = now()
   where ref = v_ref
  returning * into v_row;

  return jsonb_build_object(
    'ref', v_row.ref,
    'account_uid', v_row.account_uid,
    'received_at', v_row.received_at,
    'due_at', coalesce(v_row.extended_due_at, v_row.due_at),
    'deletion_executed_at', v_row.deletion_executed_at,
    'residue', v_residue,
    'already_executed', false);
end;
$$;

-- Directly after the create, as for the core.
revoke all on function public.operator_delete_account(uuid, timestamptz, text, text, text, text, text, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.operator_delete_account(uuid, timestamptz, text, text, text, text, text, timestamptz, text)
  to service_role;

comment on function public.operator_delete_account(uuid, timestamptz, text, text, text, text, text, timestamptz, text) is
  'GOO-895: delete an account on a rights request as delete_account does (residue registered, '
  'llm_calls purged, vendor triggers fired) and record deletion_executed_at on the request, '
  'recording it first when p_ref is null. Never sets the response. service_role only, and '
  'refuses (operator_only) any other caller whatever the grants say.';

reset statement_timeout;
reset lock_timeout;
