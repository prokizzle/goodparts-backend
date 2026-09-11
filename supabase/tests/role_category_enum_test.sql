-- GOO-378 — role_category stays four-valued (plus UNKNOWN), and the reason is reachable
-- from the database catalog rather than only from Linear (pgTAP).
--
-- The enum has been correct all along; what this pins is that it STAYS correct, and that
-- the argument against adding SELF is discoverable at the point of temptation. A comment
-- nobody asserts is a comment that survives until the first person who does not read it.
begin;
select plan(4);

-- The four functional roles, plus the not-yet-classified sentinel. Sorted, so this asserts
-- the SET rather than the declaration order.
select is(
  (select array_agg(enumlabel::text order by enumlabel)
     from pg_enum where enumtypid = 'public.role_category'::regtype),
  array['EXILE', 'FIREFIGHTER', 'MANAGER', 'PROTECTOR', 'UNKNOWN'],
  'role_category holds exactly the four IFS functional roles plus UNKNOWN'
);

-- Stated separately from the set assertion above, because this is the one that carries the
-- decision. A future SELF value would fail both, but only this failure names why.
select is(
  (select count(*)::int from pg_enum
     where enumtypid = 'public.role_category'::regtype and enumlabel = 'SELF'),
  0,
  'role_category has no SELF value — Self is not a part (decision 017), and coerceRole in '
  'the worker would rewrite a fifth one to UNKNOWN before it could be stored'
);

-- `ok(... is not null)` rather than `isnt(..., null)`: an untyped NULL makes pgTAP's
-- polymorphic signature ambiguous, so the form with no inference to get wrong is the right
-- one regardless of where it runs.
select ok(
  obj_description('public.role_category'::regtype, 'pg_type') is not null,
  'the type carries a comment, so someone reading it in psql finds the reason'
);

select matches(
  obj_description('public.role_category'::regtype, 'pg_type'),
  '017-self-is-not-a-part',
  'and that comment points at the decision doc rather than merely asserting the rule'
);

select * from finish();
rollback;
