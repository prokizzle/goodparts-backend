-- effective_at must not be able to claim more than the drain actually achieved (GOO-685).
--
-- 20260923000004's confirming pass stopped requiring `erased_at is not null` for a
-- deletion_register row that has spent its attempts ceiling. That change was right on its own
-- terms -- deletion-register.ts excludes such a row from its work query forever, so requiring
-- erasure meant ONE dead-lettered vendor delete could block an episode from ever being
-- reported enforced -- but it bought that liveness by making effective_at say something
-- weaker than it used to, without changing anything an auditor can read.
--
-- effective_at means "enforcement was VERIFIED to have taken hold everywhere: queued jobs
-- stopped, in-flight vendor work resolved, connector tokens refused" (20260920000020's
-- header). After that change, an episode can carry that stamp while an AssemblyAI transcript
-- demonstrably still exists at the vendor, and the ONLY trace of the difference was a
-- console.warn in a Cloud Run log with a 30-day retention. A log is not a record. The claim
-- lives in the database; the qualification has to live next to it.
--
-- So the count is persisted on the row, measured inside the same transaction and under the
-- same account lock that stamps effective_at, from the same table the readiness predicate
-- consulted. Three states, and they are distinguishable by any reader:
--
--   unerased_vendor_copies = 0     enforcement complete. No vendor copy outstanding. This is
--                                  what effective_at used to mean unconditionally.
--   unerased_vendor_copies > 0     enforcement confirmed WITH RESIDUE. That many AssemblyAI
--                                  transcripts were still unerased and past the retry ceiling
--                                  at the moment of confirmation. The deletion_register rows
--                                  are still there, still erased_at null, still carrying their
--                                  last_error; raising the ceiling resumes them.
--   unerased_vendor_copies is null enforcement was confirmed by a worker that could not
--                                  measure -- an episode stamped before this migration, or a
--                                  Cloud Run revision still calling the one-argument
--                                  record_withdrawal_effective. NOT the same as zero, and
--                                  deliberately not defaulted to zero: a backfill would be
--                                  this table inventing evidence it never had.
set lock_timeout = '1s';
set statement_timeout = '30s';

alter table public.processing_withdrawals
  add column if not exists unerased_vendor_copies integer;

-- Two invariants, both about not letting the column drift from what it claims:
--   * a count without a stamp is meaningless -- nothing was confirmed, so there is no moment
--     the measurement belongs to;
--   * a negative count is a bug in the caller, not a datum.
-- Added NOT VALID and left that way, the same disposition as entries_subject_kind_known
-- (20260808000002) and entry_parts_stance_known (20260813000002), and for the same reason.
-- NOT VALID skips the scan at ADD time and still enforces the constraint on every row
-- written from here on, which is the whole guarantee wanted. The column is new, so every
-- existing row is null on it and satisfies the first disjunct outright -- there is no
-- historical data a scan could find fault with. VALIDATE CONSTRAINT here would be a lock
-- taken to confirm what the ADD COLUMN above already implies, and squawk's
-- constraint-missing-not-valid flags doing it alongside the add: an ACCESS EXCLUSIVE lock
-- held from the add through the scan blocks reads on a table that sits on the submit path's
-- account lock. Doing it in a follow-up migration instead would be ceremony for the same
-- nothing.
alter table public.processing_withdrawals
  add constraint processing_withdrawals_residue_needs_effective
  check (unerased_vendor_copies is null or (effective_at is not null and unerased_vendor_copies >= 0))
  not valid;

comment on column public.processing_withdrawals.unerased_vendor_copies is
  'How many AssemblyAI transcripts were still unerased and past the deletion retry ceiling at '
  'the moment effective_at was stamped. 0 = enforcement complete. >0 = confirmed WITH RESIDUE: '
  'effective_at does NOT mean the vendor copies are gone for this episode. NULL = not measured '
  '(stamped before 20260923000006, or by a worker still calling the one-argument form). Never '
  'backfilled: an invented zero would be worse than an honest null.';

-- ---------------------------------------------------------------------------
-- The stamp, now carrying its own qualification.
-- ---------------------------------------------------------------------------
-- A second signature rather than a replacement. The worker is a Cloud Run service and deploys
-- independently of these migrations (root CLAUDE.md, "What the fold did NOT change"), so for
-- the length of the window between this migration landing and the new revision rolling out,
-- the revision in service is still calling record_withdrawal_effective(bigint). Dropping that
-- signature would turn the confirming pass into an undefined_function on every episode --
-- withdrawals would stop being confirmed entirely, silently, for exactly as long as the
-- deploy lag. The one-argument form is kept, and kept HONEST: it records null, which the
-- column's three states already have a meaning for.
create function public.record_withdrawal_effective(p_id bigint, p_unerased_vendor_copies integer)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  v_updated integer;
begin
  if p_unerased_vendor_copies is not null and p_unerased_vendor_copies < 0 then
    raise exception 'negative_unerased_vendor_copies' using errcode = '22023';
  end if;

  -- Same predicate as the one-argument form, for the same reasons: a reinstated or
  -- already-confirmed episode has nothing left to confirm, and false means stop, not retry.
  update public.processing_withdrawals
     set effective_at = now(),
         unerased_vendor_copies = p_unerased_vendor_copies
   where id = p_id
     and reinstated_at is null
     and effective_at is null;

  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;

comment on function public.record_withdrawal_effective(bigint, integer) is
  'GOO-683/GOO-685: mark enforcement VERIFIED for one withdrawal EPISODE and record, in the '
  'same statement, how many vendor transcripts were still unerased past the retry ceiling when '
  'it was verified. Pass 0 for a clean confirmation -- it is an assertion, not a default. '
  'Internal: service_role only.';

revoke all on function public.record_withdrawal_effective(bigint, integer)
  from public, anon, authenticated;

create or replace function public.record_withdrawal_effective(p_id bigint)
returns boolean
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  -- Deprecated, and kept only for worker revisions that predate 20260923000006. It records
  -- null rather than zero on purpose: this caller did not measure, and a stamp that claimed
  -- "no residue" on a caller that never looked would be the swallowed-success bug this
  -- table's header warns about, reintroduced through the compatibility path.
  -- Removable once no Cloud Run revision older than the one that ships the two-argument call
  -- can be rolled back to.
  return public.record_withdrawal_effective(p_id, null::integer);
end;
$$;

comment on function public.record_withdrawal_effective(bigint) is
  'DEPRECATED (20260923000006): the pre-residue signature, kept for worker revisions that '
  'deploy independently of this migration. Delegates with a NULL count, meaning "not '
  'measured". New callers use record_withdrawal_effective(bigint, integer).';

revoke all on function public.record_withdrawal_effective(bigint)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The reads that quote effective_at have to be able to quote the qualification.
-- ---------------------------------------------------------------------------
-- The app's privacy screen and the connector gate both read effective_at through these two
-- functions, and both of them present it as "enforcement complete". A column nobody can reach
-- through the intended door is back to being a log line -- the table is service_role only by
-- design, so an RPC that omits the count leaves every client reading the old, now-overstated
-- meaning.
--
-- Appended LAST in both return tables, and nothing else about them changes. Every caller
-- selects by NAME (apps/goodparts/src/supabase/journal.ts, apps/goodparts-web/src/lib/
-- withdrawal-gate.ts), so a bundle that predates this migration keeps working untouched and
-- simply ignores the extra field; a drop-and-create is unavoidable because Postgres will not
-- let `create or replace` change a function's OUT columns.
drop function if exists public.current_processing_withdrawals();

create function public.current_processing_withdrawals()
returns table (
  scope text,
  requested_at timestamptz,
  requested_by text,
  effective_at timestamptz,
  reinstated_at timestamptz,
  unerased_vendor_copies integer
)
language sql
stable
security definer
set search_path = public, extensions
as $$
  select w.scope, w.requested_at, w.requested_by, w.effective_at, w.reinstated_at,
         w.unerased_vendor_copies
    from public.processing_withdrawals w
   where w.user_id = auth.uid()
   order by w.requested_at desc;
$$;

comment on function public.current_processing_withdrawals() is
  'GOO-683: the calling account''s withdrawal history, newest first. Takes the account from '
  'auth.uid(), never an argument. unerased_vendor_copies qualifies effective_at: >0 means '
  'enforcement was confirmed with vendor transcripts still unerased past the retry ceiling.';

revoke all     on function public.current_processing_withdrawals() from public, anon;
grant  execute on function public.current_processing_withdrawals() to authenticated;

drop function if exists public.active_processing_withdrawals(uuid);

create function public.active_processing_withdrawals(p_expected_uid uuid)
returns table (
  scope text,
  requested_at timestamptz,
  requested_by text,
  effective_at timestamptz,
  reinstated_at timestamptz,
  unerased_vendor_copies integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(p_expected_uid);
  return query
  select w.scope, w.requested_at, w.requested_by, w.effective_at, w.reinstated_at,
         w.unerased_vendor_copies
    from public.processing_withdrawals w
   where w.user_id = v_uid
     and w.reinstated_at is null
   order by w.requested_at desc;
end;
$$;

comment on function public.active_processing_withdrawals(uuid) is
  'GOO-686: the caller''s ACTIVE withdrawal episodes, pinned to the uid the caller believed it '
  'was acting for. unerased_vendor_copies qualifies effective_at -- see the column comment.';

revoke all on function public.active_processing_withdrawals(uuid) from public, anon, authenticated;
grant execute on function public.active_processing_withdrawals(uuid) to authenticated;

reset lock_timeout;
reset statement_timeout;
