-- Check the caller's stated account against the SESSION, not against itself (GOO-686).
--
-- 20260923000004 added `perform public.assert_expected_caller(p_expected_uid)` to
-- active_processing_withdrawals, and 20260923000006 carried it forward unchanged. That guard
-- cannot fire. assert_expected_caller compares its argument against the
-- `x-goodparts-expected-uid` request header, and here BOTH sides of that comparison come from
-- the same client in the same request -- apps/goodparts sends them from one variable:
--
--     withExpectedCaller(
--       supabase.rpc('active_processing_withdrawals', { p_expected_uid: expectedUid ?? null }),
--       expectedUid,
--     )                                  -- apps/goodparts/src/supabase/journal.ts
--
-- so the assertion compared a value to a copy of itself and held for every session. It is the
-- only place in the series that passes anything but `v_uid`: the other 22 call sites, from
-- 20260913000001 through 20260923000003, all pass auth.uid(), which is what makes the check a
-- check. Meanwhile the row filter reads `w.user_id = v_uid`, so the rows returned describe
-- whichever session actually arrived.
--
-- The result was the exact race GOO-557 introduced the header for, still open on the one RPC
-- that was supposed to close it: a sign-in completing between the app reading its uid and this
-- request going out is accepted, and the withdrawal gate is answered about the replacement
-- account. Both directions are wrong, and the dangerous one is quiet -- an account that
-- withdrew is reported clear, and collection carries on.
--
-- WHAT THE RIGHT ASSERTION IS. The header and the parameter are both the CLIENT stating which
-- account it believes it is acting as. Neither can validate the other; both are worth something
-- only against the session the database sees. So both are now compared against auth.uid():
--
--   the header     assert_expected_caller(v_uid), identical to every other call site.
--   the parameter  checked directly, and this is not redundant. apps/goodparts-web's
--                  WithdrawalRpcClient has no setHeader -- the connector gate passes
--                  p_expected_uid and sends NO header (apps/goodparts-web/src/lib/
--                  withdrawal-gate.ts). A missing header is deliberately "no expectation", so
--                  checking only the header left that surface with no guard at all. Checking
--                  the parameter is the only guard it gets.
--
-- A null parameter stays "no expectation", matching how an absent header has always behaved, so
-- journal.ts's `expectedUid ?? null` call and older bundles keep working rather than starting to
-- fail closed on a path that never stated anything.
--
-- The row filter is left on v_uid. It was already right, and it is what must not change: the
-- parameter is a claim to be checked, never a key to read by. Reading by p_expected_uid would
-- turn a stale-session bug into a cross-account read.
--
-- A new migration rather than an edit to 20260923000004/6: both are already applied on developer
-- databases and Supabase preview branches built from this branch, and check-migrations-applied
-- compares by VERSION -- an edited file would leave those databases holding a definition this
-- checkout no longer describes, with nothing able to notice. Same reasoning as 20260923000007.
--
-- CREATE OR REPLACE, with the six OUT columns of 20260923000006 unchanged, so there is no DROP:
-- existing grants survive, and 20260923000007's zero-argument wrapper -- which delegates with
-- `return query select * from public.active_processing_withdrawals(v_uid)` -- keeps
-- type-checking. That wrapper needs no change and gets none: it already passes auth.uid(), so it
-- satisfies the parameter check by construction and can never reject itself.
set lock_timeout = '1s';
set statement_timeout = '5s';

create or replace function public.active_processing_withdrawals(p_expected_uid uuid)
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
  -- The header channel, against the session -- as at every other call site.
  perform public.assert_expected_caller(v_uid);
  -- The parameter channel, against the same session. Null states nothing, exactly as an absent
  -- header does. Same errcode and same message as assert_expected_caller raises, because it is
  -- the same refusal arriving by the other door: isSessionMismatch (apps/goodparts) and the
  -- connector gate both match on that message, and a second spelling would read as an unhandled
  -- failure on clients that already know this one.
  if p_expected_uid is not null and p_expected_uid <> v_uid then
    raise exception 'session_mismatch' using errcode = '28000';
  end if;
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
  'GOO-686: the caller''s ACTIVE withdrawal episodes, pinned to the account the caller believed '
  'it was acting for. Both the x-goodparts-expected-uid header and p_expected_uid are the '
  'CLIENT''s belief and are each checked against auth.uid(); a null parameter or absent header '
  'states no expectation. The rows are always read by auth.uid(), never by the parameter. '
  'unerased_vendor_copies qualifies effective_at -- see the column comment.';

reset lock_timeout;
reset statement_timeout;
