-- GOO-1007: public.insights.carried_forward_at (pgTAP).
-- Run with: supabase test db
--
-- The synthesize stage (worker/src/stages/insight-write.ts) refreshes a matching insight in place
-- instead of deleting and re-inserting the set, and stamps carried_forward_at = now() on every
-- insert and refresh. The worker reads a null as created_at, so the migration adds the column
-- nullable with no default and no backfill.
--
-- Under test: (1) the column exists as timestamptz, nullable, without a default; (2) a row that
-- existed before reads null; (3) an in-place refresh can stamp it without touching id, created_at
-- or is_read, and does not trip migration A's evidence floor (an UPDATE is not watched);
-- (4) clients gain nothing: the owner reads it, but authenticated cannot update or insert it.

begin;
select plan(9);

-- Synthetic users and text only.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('c7000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dana@test.dev', now(), now());

-- Three takes on three days, so an insight citing them meets the backstop floor at commit.
insert into public.entries (id, user_id, status, source, transcript, created_at)
values
  ('c7000000-0000-0000-0000-0000000000e1', 'c7000000-0000-0000-0000-000000000001', 'enriched', 'take', 'a take', now() - interval '9 days'),
  ('c7000000-0000-0000-0000-0000000000e2', 'c7000000-0000-0000-0000-000000000001', 'enriched', 'take', 'a take', now() - interval '5 days'),
  ('c7000000-0000-0000-0000-0000000000e3', 'c7000000-0000-0000-0000-000000000001', 'enriched', 'take', 'a take', now() - interval '1 day');

-- An insight as the pre-GOO-1007 worker wrote it: no carried_forward_at named.
insert into public.insights (id, user_id, type, title, body, is_read, created_at)
values ('c7000000-0000-0000-0000-0000000000a1', 'c7000000-0000-0000-0000-000000000001',
        'pattern', 'Synthetic pattern', 'body', true, now() - interval '3 days');
insert into public.insight_entries (insight_id, entry_id, user_id)
select 'c7000000-0000-0000-0000-0000000000a1', e, 'c7000000-0000-0000-0000-000000000001'
  from unnest(array['c7000000-0000-0000-0000-0000000000e1', 'c7000000-0000-0000-0000-0000000000e2',
                    'c7000000-0000-0000-0000-0000000000e3']::uuid[]) as e;

-- (1) Shape.
select has_column('public', 'insights', 'carried_forward_at', 'insights carries carried_forward_at');
select col_type_is('public', 'insights', 'carried_forward_at', 'timestamp with time zone',
  'carried_forward_at is timestamptz');
select col_is_null('public', 'insights', 'carried_forward_at', 'carried_forward_at is nullable');
select col_hasnt_default('public', 'insights', 'carried_forward_at',
  'carried_forward_at has no default: null reads as created_at, no backfill');

-- (2) An existing row reads null.
select is(
  (select carried_forward_at from public.insights where id = 'c7000000-0000-0000-0000-0000000000a1'),
  null::timestamptz,
  'a row written before the column existed reads null');

-- (3) The worker's in-place refresh: identity and read state survive, the row stays active.
update public.insights
   set title = 'Synthetic pattern, restated', body = 'new body', carried_forward_at = now()
 where id = 'c7000000-0000-0000-0000-0000000000a1';
select is(
  (select row(id, is_read, created_at < now() - interval '2 days', expires_at is null, carried_forward_at = now())::text
     from public.insights where title = 'Synthetic pattern, restated'),
  row('c7000000-0000-0000-0000-0000000000a1'::uuid, true, true, true, true)::text,
  'a refresh keeps id, is_read and created_at, stamps carried_forward_at, and leaves the row active');

-- (4) Client roles gain nothing.
select ok(
  not has_column_privilege('authenticated', 'public.insights', 'carried_forward_at', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.insights', 'carried_forward_at', 'INSERT'),
  'authenticated cannot write carried_forward_at');
select ok(
  not has_table_privilege('anon', 'public.insights', 'SELECT'),
  'anon cannot read insights');

set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub":"c7000000-0000-0000-0000-000000000001","role":"authenticated"}', true);
select is(
  (select count(*)::int from public.insights where carried_forward_at is not null),
  1,
  'the owner reads their own insight, carried_forward_at included');
reset role;

select * from finish();
rollback;
