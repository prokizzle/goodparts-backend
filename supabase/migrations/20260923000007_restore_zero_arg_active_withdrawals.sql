-- Put the zero-argument active_processing_withdrawals() back, as a wrapper (GOO-686).
--
-- 20260923000004 replaced active_processing_withdrawals() with
-- active_processing_withdrawals(p_expected_uid uuid) by DROPPING the old signature. That is
-- an ordering bug, and the ordering is not ours to choose: apps/goodparts-web deploys to
-- Vercel independently of `supabase db push`, and apps/goodparts ships over EAS Update to
-- installs that may never take another bundle (root CLAUDE.md, "What the fold did NOT
-- change"). The moment the drop lands, every bundle already in service that calls the
-- zero-argument form gets `42883 undefined_function` -- and the two callers are the OAuth
-- verification path and the per-request MCP gate, both of which fail CLOSED by design. The
-- result is not a safeguard, it is an outage of the ChatGPT connector that lasts exactly as
-- long as the deploy lag, for every account, including the ones that never withdrew anything.
--
-- (Both surfaces carry a defensive fallback for a missing RPC -- they retry against
-- current_processing_withdrawals. That fallback is a seatbelt for a window that should not
-- exist; it also costs a Sentry event per request and only exists in bundles new enough to
-- have it. It is not a reason to ship the drop.)
--
-- Why BOTH signatures, and what each is for:
--
--   active_processing_withdrawals(p_expected_uid uuid)  The signature callers should use. Its
--     argument is the uid the CALLER BELIEVED it was acting for, and assert_expected_caller
--     compares that against the x-goodparts-expected-uid header. That is the full
--     stale-session guarantee 20260923000004 added, and nothing here weakens it: this
--     migration does not touch that function.
--
--   active_processing_withdrawals()                     Compatibility only. It derives the
--     caller from auth.uid() and delegates. A bundle old enough to call this one is also old
--     enough not to send the expected-uid header, and assert_expected_caller is a no-op when
--     the header is absent -- so this wrapper is no weaker than the zero-argument function
--     these bundles were written against, which had no caller check at all. When the header
--     IS present, the delegation still enforces it against auth.uid(), so the wrapper can
--     never be the softer door for a caller that has one.
--
-- WHEN THE ZERO-ARGUMENT FORM CAN BE REMOVED: when no bundle that calls it can still be in
-- service. Concretely -- the web deploy carrying the parameterized call is live and cannot be
-- rolled back to a predecessor, and no GoodParts install remains on an OTA runtime older than
-- the one that ships it. The app half is the binding one: `runtimeVersion.policy: fingerprint`
-- means an install can sit on an old bundle indefinitely, so removal wants an install-version
-- reading (EAS Update insights), not a date. Until then, its usage is observable -- a
-- pg_stat_statements row for the zero-argument call, or the absence of one, is the evidence.
--
-- Chosen as a NEW migration rather than an edit to 20260923000004. That file is unmerged, so
-- editing it would have been defensible, but any database that has already replayed this
-- branch -- a developer's `supabase db reset`, a Supabase preview branch built from the PR --
-- would then hold a version this checkout no longer describes, with nothing that could notice:
-- check-migrations-applied compares by VERSION, and the version would still match. A new
-- version replays identically for everyone.
set lock_timeout = '1s';
set statement_timeout = '5s';

create or replace function public.active_processing_withdrawals()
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
  -- Delegation, not a second copy of the query. Two hand-written bodies would be two chances
  -- for the compatibility path and the real one to disagree about what "active" means, which
  -- is the failure mode a privacy gate can least afford.
  return query select * from public.active_processing_withdrawals(v_uid);
end;
$$;

comment on function public.active_processing_withdrawals() is
  'COMPATIBILITY (20260923000007): the pre-20260923000004 zero-argument signature, kept so '
  'independently deployed web and app bundles that predate the parameterized form keep '
  'working. Derives the caller from auth.uid() and delegates to '
  'active_processing_withdrawals(uuid), which retains the assert_expected_caller guarantee. '
  'Removable once no bundle calling this signature can still be in service.';

revoke all on function public.active_processing_withdrawals() from public, anon, authenticated;
grant execute on function public.active_processing_withdrawals() to authenticated;

reset lock_timeout;
reset statement_timeout;
