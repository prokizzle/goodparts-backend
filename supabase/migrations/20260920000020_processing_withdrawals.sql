-- processing_withdrawals — the account-level record of a withdrawal of consent to collection
-- or to optional sharing (GOO-683, under GOO-669).
--
-- Before this migration there was no server-side consent concept at all. A grep of every
-- migration for consent/withdraw/opt_out/suspend/paused returned zero domain hits, `profiles`
-- had no such column, the worker had none, and all three edge functions stopped at
-- auth.getUser(). The only withdrawal path was a mailto: from the app's privacy screen, which
-- `apps/goodparts/context/intent/feature-privacy-controls.md` records as a deliberate choice —
-- "Account-wide withdrawal is an operator-handled request, not a local engine switch."
--
-- That choice is what GOO-669 revisits, because a device-local consent stamp cannot stop
-- collection on a second device, on an old build that will never receive an OTA update, in a
-- PGMQ job already queued, or through an OAuth connector token already issued.
--
-- This migration deliberately enforces NOTHING. It only records. The gates are separate
-- issues: the admit RPCs (GOO-684), the worker drains (GOO-685), the MCP connector (GOO-686)
-- and the app's own surface (GOO-687). Landing the record first means each of those has one
-- authority to consult rather than four inconsistent ones.
--
-- Shape follows deletion_register (20260920000002), which is the closest precedent in the
-- schema: an account-level obligation the ordinary cascade cannot reach, recorded in its own
-- table, with a completion timestamp that only a verifying drain may set. Its rule that
-- "registering is not erasing" maps exactly onto the distinction GOO-669's acceptance turns
-- on — intake is not enforcement.
--
-- Two timestamps, and the difference between them is the entire point:
--
--   requested_at — when the account holder or an operator asked. Withdrawal is IN FORCE from
--                  this moment; every gate refuses on the presence of an active row, never on
--                  effective_at. Failing closed the instant the request lands is the only safe
--                  direction, and it is what lets a gate be a single cheap existence check.
--   effective_at — when enforcement was VERIFIED to have taken hold everywhere: queued jobs
--                  stopped, in-flight vendor work resolved, connector tokens refused. Only the
--                  verifying drain may set it. GOO-669 requires recording the time enforcement
--                  actually takes effect and confirming only after verification, and a single
--                  column cannot carry both meanings — the same reason deletion_register keeps
--                  erased_at separate from recorded_at.
--
-- A row that claimed enforcement on the way in would be the swallowed-success bug moved into
-- the database, which is precisely what deletion_register's comment warns against.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table if not exists public.processing_withdrawals (
  id bigint generated always as identity primary key,
  -- FK to auth.users with ON DELETE CASCADE, unlike deletion_register. The distinction is
  -- deliberate: that table exists to OUTLIVE the user, because it describes artifacts left
  -- behind after deletion. This one describes how a LIVE account is to be treated, so once the
  -- account is gone the row has nothing left to govern and deletion is the correct outcome.
  user_id uuid not null references auth.users (id) on delete cascade,
  -- 'collection'       — stop collecting and processing new journal content.
  -- 'optional_sharing' — stop optional onward sharing (the ChatGPT connector) while ordinary
  --                      journaling continues.
  -- Kept as two distinct scopes because GOO-669 scopes them separately and the product
  -- surfaces them separately: withdrawing sharing must not stop a plain entry submit. A single
  -- boolean would force the gates to collapse them and over-refuse.
  scope text not null check (scope in ('collection', 'optional_sharing')),
  -- In force from here. Gates read the row's existence, not effective_at.
  requested_at timestamptz not null default now(),
  -- 'account_holder' via the self-service RPC, 'operator' via the service-role RPC for a
  -- request that arrived by email (GOO-668's intake). Recorded because GOO-669 asks who
  -- approved each transfer basis, and an operator-initiated withdrawal has a different
  -- evidence trail from one the user performed themselves.
  requested_by text not null check (requested_by in ('account_holder', 'operator')),
  -- Free text for the operator path: which request this answers, minus anything sensitive.
  -- Null for self-service. Never journal content — this table is evidence, not data.
  note text,
  -- Set ONLY by the verifying drain, ONLY on confirmed enforcement. Never on insert.
  effective_at timestamptz,
  -- Non-null once withdrawal is lifted. The row is retained rather than deleted: GOO-669
  -- requires the history, and an account that withdrew and later reinstated is a materially
  -- different evidence position from one that never withdrew.
  reinstated_at timestamptz,
  -- Guards the ordering the two timestamps are supposed to express. Without this a drain bug
  -- could record enforcement as having taken hold before it was asked for, and the column
  -- would quietly stop meaning what its comment claims.
  constraint processing_withdrawals_effective_after_request
    check (effective_at is null or effective_at >= requested_at),
  constraint processing_withdrawals_reinstated_after_request
    check (reinstated_at is null or reinstated_at >= requested_at)
);

-- At most one ACTIVE withdrawal per account per scope. Partial on reinstated_at so the history
-- is unbounded while the live state stays single-valued — a withdraw/reinstate/withdraw cycle
-- leaves three rows and exactly one of them active.
--
-- This is what lets every gate be `exists (...)` rather than a sort-and-take-latest, which
-- matters because the gate runs inside lock_account_for_write on the hot submit path.
create unique index if not exists processing_withdrawals_active_scope
  on public.processing_withdrawals (user_id, scope) where reinstated_at is null;

-- The verifying drain's work queue: withdrawals in force but not yet confirmed enforced,
-- oldest first. Mirrors deletion_register_outstanding.
create index if not exists processing_withdrawals_unenforced
  on public.processing_withdrawals (requested_at)
  where reinstated_at is null and effective_at is null;

-- The history read, which neither index above can serve. Both are partial on active or
-- unenforced rows, and this table retains every episode forever by design — so the rows
-- current_processing_withdrawals() exists to return are precisely the ones that fall OUTSIDE
-- them once reinstated. Without this, a client history read degrades to a scan and sort of the
-- whole table as other accounts' history accumulates.
--
-- Ordered descending to match the RPC's `order by requested_at desc` so the sort is read
-- straight off the index rather than performed.
create index if not exists processing_withdrawals_user_history
  on public.processing_withdrawals (user_id, requested_at desc);

comment on table public.processing_withdrawals is
  'Account-level withdrawal of consent to collection or optional sharing (GOO-669). Restricted: '
  'service_role only; clients reach it through the RPCs below. Withdrawal is IN FORCE from '
  'requested_at — gates read row existence. effective_at is set only by the verifying drain on '
  'confirmed enforcement across queues, vendors and connectors, never on insert.';

-- Restricted exactly as deletion_register is. RLS on with no policy denies every client role
-- outright; service_role bypasses RLS. Clients read their own state through
-- current_processing_withdrawals() below, so no client role needs table access — the RPC is
-- the intended door, per backend/CLAUDE.md.
alter table public.processing_withdrawals enable row level security;
revoke all on table public.processing_withdrawals from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The predicate every gate will use.
-- ---------------------------------------------------------------------------
-- Factored out so GOO-684's four admit RPCs, GOO-685's worker drains and GOO-686's connector
-- all ask the same question in the same words. Four hand-written `exists` clauses would be
-- four chances to disagree about whether a reinstated row still counts.
--
-- Takes the uid as an argument rather than reading auth.uid(): the worker and the connector
-- call it as service_role on behalf of an account, with no JWT in scope. That makes it an
-- internal definer helper of the kind backend/CLAUDE.md permits, and the revoke below is what
-- keeps it internal — no client role may ask this about an arbitrary account.
create or replace function public.has_withdrawn_processing(p_uid uuid, p_scope text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
begin
  -- Reject an unknown scope rather than answering false for it. This is the one place in the
  -- design where a silent false is not the safe direction: every caller is a GATE, and a gate
  -- that cannot recognise its own scope must refuse to answer rather than report "not
  -- withdrawn". A typo in an admit RPC, or a scope added to this table without updating a
  -- caller, would otherwise let collection continue for an account that has withdrawn — failing
  -- OPEN, on the one predicate the whole enforcement story rests on.
  --
  -- The public RPCs already raise this for the same input; matching them here means a caller
  -- cannot get a different answer to the same bad argument depending on which door it used.
  if p_scope is null or p_scope not in ('collection', 'optional_sharing') then
    raise exception 'unknown_withdrawal_scope' using errcode = '22023';
  end if;

  return exists (
    select 1
      from public.processing_withdrawals w
     where w.user_id = p_uid
       and w.scope = p_scope
       and w.reinstated_at is null
  );
end;
$$;

comment on function public.has_withdrawn_processing(uuid, text) is
  'GOO-683: is this account currently withdrawn for this scope? True from requested_at, not '
  'from effective_at — gates must fail closed the moment a request lands. Internal: service_role '
  'only, since it answers about an arbitrary uid.';

revoke all on function public.has_withdrawn_processing(uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Self-service withdrawal.
-- ---------------------------------------------------------------------------
create or replace function public.withdraw_account_processing(p_scope text)
returns timestamptz
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid uuid := auth.uid();
  v_requested_at timestamptz;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Validated here as well as by the CHECK so a typo returns a named error rather than a
  -- constraint violation the client cannot interpret.
  if p_scope is null or p_scope not in ('collection', 'optional_sharing') then
    raise exception 'unknown_withdrawal_scope' using errcode = '22023';
  end if;

  -- Pin the caller before writing, in the same position every other account-writing RPC does
  -- it (submit_entry, 20260920000016:159). The app sends an expected-UID header; if the session
  -- changed between the tap and this request being handled, an unpinned RPC would withdraw the
  -- NEWLY resolved account. For a privacy control that is the worst possible failure — it acts
  -- on the wrong person's data while reporting success to someone who asked about their own.
  perform public.assert_expected_caller(v_uid);

  -- Serialise against the account-writing RPCs, all of which take this lock. Without it a
  -- submit_entry already past its own gate can commit AFTER this insert, and that entry would
  -- be collected under a withdrawal that was already in force — the exact straddle
  -- delete_account takes the same lock to prevent.
  perform public.lock_account_for_write(v_uid);

  -- Idempotent by the partial unique index: asking twice is not an error, and the ORIGINAL
  -- requested_at is preserved. That matters for evidence — GOO-668 tracks its 45-day period
  -- from receipt, so a repeated request must not restart the clock.
  --
  -- `do nothing` rather than the `least(...)` the operator path uses, and the asymmetry is
  -- deliberate. This path has no receipt parameter: its timestamp is always the column default,
  -- so it can never be EARLIER than a row that already exists and `least` would be a no-op
  -- dressed up as a rule. The operator path can carry a receipt from before the existing row
  -- and therefore has to compare.
  insert into public.processing_withdrawals (user_id, scope, requested_by)
  values (v_uid, p_scope, 'account_holder')
  on conflict (user_id, scope) where reinstated_at is null do nothing;

  select w.requested_at into v_requested_at
    from public.processing_withdrawals w
   where w.user_id = v_uid and w.scope = p_scope and w.reinstated_at is null;

  return v_requested_at;
end;
$$;

comment on function public.withdraw_account_processing(text) is
  'GOO-683: the account holder withdraws consent for a scope. Returns the moment withdrawal '
  'took force. Idempotent — a repeated request preserves the original requested_at so the '
  'rights-request clock is not restarted.';

revoke all     on function public.withdraw_account_processing(text) from public, anon;
grant  execute on function public.withdraw_account_processing(text) to authenticated;

-- ---------------------------------------------------------------------------
-- Reinstatement.
-- ---------------------------------------------------------------------------
-- GOO-669 forbids silently converting a withdrawal into deletion or into a subscription
-- cancellation. The corollary is that it must be reversible: an account that withdrew and
-- changed its mind has to be able to come back without losing its entries or its subscription.
create or replace function public.reinstate_account_processing(p_scope text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  if p_scope is null or p_scope not in ('collection', 'optional_sharing') then
    raise exception 'unknown_withdrawal_scope' using errcode = '22023';
  end if;

  -- Pinned for the same reason as withdraw_account_processing, and it matters as much in this
  -- direction: a stale session must not REINSTATE collection on an account that is still
  -- withdrawn.
  perform public.assert_expected_caller(v_uid);

  perform public.lock_account_for_write(v_uid);

  -- Closes the active row rather than deleting it. The history is the evidence.
  -- Silent when nothing was withdrawn: reinstating an account that never withdrew is a no-op,
  -- not an error, so a client need not read state before writing.
  update public.processing_withdrawals
     set reinstated_at = now()
   where user_id = v_uid and scope = p_scope and reinstated_at is null;
end;
$$;

comment on function public.reinstate_account_processing(text) is
  'GOO-683: lift an active withdrawal, closing the row rather than deleting it so the history '
  'survives. No-op when nothing was withdrawn.';

revoke all     on function public.reinstate_account_processing(text) from public, anon;
grant  execute on function public.reinstate_account_processing(text) to authenticated;

-- ---------------------------------------------------------------------------
-- The caller's own state.
-- ---------------------------------------------------------------------------
-- GOO-687 makes the app defer to the server rather than to its device-local stamp, and
-- GOO-669 requires preserving authenticated rights access — a withdrawn user must still be
-- able to see that they withdrew, and when. Exposed as an RPC so the table itself stays
-- service-role only.
--
-- Returns the history, not just the active rows, so the app can show "withdrawn on X,
-- reinstated on Y" rather than a bare boolean.
create or replace function public.current_processing_withdrawals()
returns table (
  scope text,
  requested_at timestamptz,
  requested_by text,
  effective_at timestamptz,
  reinstated_at timestamptz
)
language sql
stable
security definer
set search_path = public, extensions
as $$
  select w.scope, w.requested_at, w.requested_by, w.effective_at, w.reinstated_at
    from public.processing_withdrawals w
   where w.user_id = auth.uid()
   order by w.requested_at desc;
$$;

comment on function public.current_processing_withdrawals() is
  'GOO-683: the calling account''s withdrawal history, newest first. Takes the account from '
  'auth.uid(), never an argument.';

revoke all     on function public.current_processing_withdrawals() from public, anon;
grant  execute on function public.current_processing_withdrawals() to authenticated;

-- ---------------------------------------------------------------------------
-- Operator paths (service_role only).
-- ---------------------------------------------------------------------------
-- GOO-668's intake arrives by email, so an operator must be able to record a withdrawal on
-- behalf of an account that cannot or did not use the in-app control. Takes a uid on purpose —
-- an internal definer helper of the kind backend/CLAUDE.md permits, kept safe by holding no
-- client grant rather than by reading auth.uid().
-- p_requested_at is the RECEIPT time, and defaulting it to now() would be wrong whenever the
-- mailbox is not read the instant the mail arrives. requested_at is what GOO-668 counts its
-- 45-day rights-request period from — from receipt, explicitly, not from completion — so an
-- operator processing Friday's email on Monday would otherwise silently grant themselves three
-- extra days and move the moment the withdrawal took force. The intake path knows the real
-- receipt time; this makes it pass it rather than lose it.
create or replace function public.operator_withdraw_account_processing(
  p_uid uuid,
  p_scope text,
  p_note text default null,
  p_requested_at timestamptz default null
)
returns timestamptz
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_requested_at timestamptz;
  v_received_at timestamptz := coalesce(p_requested_at, now());
begin
  if p_uid is null then
    raise exception 'unknown_account' using errcode = '22023';
  end if;

  if p_scope is null or p_scope not in ('collection', 'optional_sharing') then
    raise exception 'unknown_withdrawal_scope' using errcode = '22023';
  end if;

  -- A receipt cannot be in the future. Rejected rather than clamped: a future timestamp means
  -- the intake path is wrong (a clock skew, a mis-parsed header, a swapped argument), and
  -- silently clamping it to now() would hide that while still recording a number nobody can
  -- trust. It would also be the wrong direction to fail in — the row would claim the request
  -- arrived later than it did, shortening the user's own window.
  if v_received_at > now() then
    raise exception 'withdrawal_receipt_in_future' using errcode = '22023';
  end if;

  perform public.lock_account_for_write(p_uid);

  -- Keep the EARLIEST request, rather than whichever arrived at the table first.
  --
  -- `do nothing` was wrong in one direction that matters. A user can tap the in-app control on
  -- Monday and their email, sent on Friday, can be read by an operator afterwards — the row
  -- already exists, so the Friday receipt was discarded and the 45-day clock GOO-668 counts
  -- from receipt started three days late. That is the same loss the p_requested_at parameter
  -- was added to prevent, arriving by the other path.
  --
  -- `least` is the safe direction on its own terms: an earlier requested_at can only lengthen
  -- the window the user is owed, and both check constraints (effective_at and reinstated_at at
  -- or after requested_at) are only made more true by moving it earlier.
  --
  -- The note is filled rather than replaced. A self-service withdrawal records none, so an
  -- operator arriving later can attach the ticket reference the evidence trail wants; an
  -- operator note already present is not overwritten by a second operator's.
  insert into public.processing_withdrawals (user_id, scope, requested_by, note, requested_at)
  values (p_uid, p_scope, 'operator', p_note, v_received_at)
  on conflict (user_id, scope) where reinstated_at is null do update
    set requested_at = least(public.processing_withdrawals.requested_at, excluded.requested_at),
        note = coalesce(public.processing_withdrawals.note, excluded.note);

  select w.requested_at into v_requested_at
    from public.processing_withdrawals w
   where w.user_id = p_uid and w.scope = p_scope and w.reinstated_at is null;

  return v_requested_at;
end;
$$;

comment on function public.operator_withdraw_account_processing(uuid, text, text, timestamptz) is
  'GOO-683: record a withdrawal that arrived through the rights-request mailbox (GOO-668). '
  'Internal: service_role only.';

revoke all on function public.operator_withdraw_account_processing(uuid, text, text, timestamptz)
  from public, anon, authenticated;

-- The other half of the two-timestamp design: the ONLY way effective_at is ever set.
-- Called by the verifying drain (GOO-685) once queued work has stopped and in-flight vendor
-- work has resolved.
--
-- Takes the ROW ID, not (user_id, scope). That pair does not identify a withdrawal episode:
-- reinstatement retains episode A and a later request opens episode B for the same account and
-- the same scope, so a keyed-by-pair update matches whichever episode happens to be active when
-- it runs. A drain still working A — slow vendor confirmation, a retry, a redelivered message —
-- would then land on B and stamp it verified although nothing verified B. Its queued work is
-- different work; it was enqueued after A was lifted.
--
-- That is precisely the swallowed-success failure this table's header warns about: a row
-- claiming enforcement it never had, and claiming it in the one column an auditor would trust.
-- The id is immutable and belongs to exactly one episode, so it cannot drift onto another.
--
-- The drain reads its queue from the processing_withdrawals_unenforced index, so it already
-- holds the id and needs no extra lookup to call this.
--
-- Still refuses a reinstated or already-confirmed episode. A drain that verified enforcement
-- for an episode the user has since lifted has nothing left to confirm: false means stop, not
-- retry.
create or replace function public.record_withdrawal_effective(p_id bigint)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_updated integer;
begin
  update public.processing_withdrawals
     set effective_at = now()
   where id = p_id
     and reinstated_at is null
     and effective_at is null;

  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;

comment on function public.record_withdrawal_effective(bigint) is
  'GOO-683: mark enforcement as VERIFIED for one withdrawal EPISODE, identified by row id. Set '
  'only by the drain, only on confirmed enforcement, never on registration. Keyed by id rather '
  'than (user_id, scope) because that pair does not identify an episode across a '
  'withdraw/reinstate/withdraw cycle. Returns false when there was nothing outstanding to '
  'confirm. Internal: service_role only.';

revoke all on function public.record_withdrawal_effective(bigint)
  from public, anon, authenticated;
