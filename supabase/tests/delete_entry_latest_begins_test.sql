-- GOO-1052: the app's launch sweep reads when each stamp was last begun.
--
-- entry_delete_latest_begins() answers (entry_id, begun_at) for the caller's stamped entries, from
-- private.entry_delete_begins. A begin of an entry stamped long ago moves begun_at to now and leaves
-- deleting_at at the first begin, so the sweep's grace counts from the latest begin while the 24 h
-- backstop still counts from the first. Then:
--   1. another account's stamps, and entries not stamped, are not answered;
--   2. a cancel that clears the stamp drops the entry from the answer;
--   3. authenticated only.
-- All names and text are synthetic.
begin;
select plan(9);
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a105200-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1052-alice@test.dev', now(), now(), false),
       ('0a105200-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1052-bob@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a105200-0000-0000-0000-0000000000a1', 'active', 0),
       ('0a105200-0000-0000-0000-0000000000b1', 'active', 0);

-- Failed takes the provider never saw, with no recording: deletable, with nothing in Storage.
insert into public.entries (id, user_id, transcript, status, source, created_at)
values ('0a105200-0000-0000-0000-000000000e01', '0a105200-0000-0000-0000-0000000000a1', null, 'failed', 'take', now()),
       ('0a105200-0000-0000-0000-000000000e02', '0a105200-0000-0000-0000-0000000000a1', null, 'failed', 'take', now()),
       ('0a105200-0000-0000-0000-000000000e03', '0a105200-0000-0000-0000-0000000000b1', null, 'failed', 'take', now());

-- An old stamp on e01 (first begun two days ago) and a stamp on Bob's e03.
update public.entries set deleting_at = now() - interval '2 days'
 where id in ('0a105200-0000-0000-0000-000000000e01', '0a105200-0000-0000-0000-000000000e03');
update private.entry_delete_begins set begun_at = now() - interval '2 days'
 where entry_id = '0a105200-0000-0000-0000-000000000e01';

create function pg_temp.latest(p_entry uuid) returns timestamptz language sql stable as $$
  select begun_at from public.entry_delete_latest_begins() where entry_id = p_entry
$$;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a105200-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a105200-0000-0000-0000-0000000000a1"}';

select ok(pg_temp.latest('0a105200-0000-0000-0000-000000000e01') < now() - interval '1 day',
  'an old stamp answers its old latest begin');
select is((select array_agg(entry_id order by entry_id) from public.entry_delete_latest_begins()),
  array['0a105200-0000-0000-0000-000000000e01'::uuid],
  '1: only the caller''s stamped entries: not an entry without a stamp, not another account''s');

-- The user deletes e01 again: the server's begin records it as the latest begin.
select is(public.begin_entry_delete('0a105200-0000-0000-0000-000000000e01',
                                    '0a105200-0000-0000-0000-00000000aaaa') ->> 'outcome', 'begun',
  'a re-begin of the old stamp answers begun');
select ok(pg_temp.latest('0a105200-0000-0000-0000-000000000e01') > now() - interval '1 minute',
  'the re-begin moves the latest begin to now, so the sweep''s grace counts from it');
reset role;
select ok((select deleting_at from public.entries where id = '0a105200-0000-0000-0000-000000000e01')
            < now() - interval '1 day',
  '... and deleting_at keeps the first begin''s time, so the backstop''s clock does not move');
set local role authenticated;

-- 2. A cancel clears the stamp, and the entry leaves the answer.
select is(public.cancel_entry_delete('0a105200-0000-0000-0000-000000000e01',
                                     '0a105200-0000-0000-0000-00000000aaaa') ->> 'outcome', 'cancelled',
  '2: the cancel under the re-begin''s token clears the stamp');
select is((select count(*)::int from public.entry_delete_latest_begins()), 0,
  '2: ... and nothing is answered for it');
reset role;

-- 3. Grants.
select ok(has_function_privilege('authenticated', 'public.entry_delete_latest_begins()', 'execute'),
  '3: authenticated may call it');
select ok(not has_function_privilege('anon', 'public.entry_delete_latest_begins()', 'execute'),
  '3: anon may not');

select * from finish();
rollback;
