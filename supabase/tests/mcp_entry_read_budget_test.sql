-- consume_mcp_entry_read: the ChatGPT connector's daily transcript-read budget (GOO-632).
-- Auth gating, the count climbing, the verdict flipping at the limit, refusals still
-- counting, the day rolling over, per-user isolation, and the daily entry quota being a
-- different bucket that this never touches.
begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- Alice has already used part of her daily ENTRY quota. That is a different bucket, and the
-- assertions at the end prove this function leaves it alone.
insert into public.rate_limits (user_id, bucket, count, day_key)
values ('a1111111-1111-1111-1111-111111111111', 'entries', 7, current_date);

-- ---- Become Alice ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

select is(
  (select public.consume_mcp_entry_read() ->> 'allowed'),
  'true', 'the first transcript read of the day is allowed'
);
select is(
  (select (public.consume_mcp_entry_read() ->> 'reads_today')::int),
  2, 'each call counts one read'
);
select is(
  (select (public.consume_mcp_entry_read() ->> 'daily_limit')::int),
  50, 'the limit is stated by the database, not by the caller'
);

-- Jump to the last read inside the budget rather than calling fifty times.
set local role postgres;
update public.rate_limits set count = 49
  where user_id = 'a1111111-1111-1111-1111-111111111111' and bucket = 'mcp_entry_reads';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select public.consume_mcp_entry_read() ->> 'allowed'),
  'true', 'the 50th read of the day is still allowed'
);
select is(
  (select public.consume_mcp_entry_read() ->> 'allowed'),
  'false', 'the 51st read is refused'
);
select is(
  (select (public.consume_mcp_entry_read() ->> 'reads_today')::int),
  52, 'a refused read still counts, so asking again does not buy another read'
);
select is(
  (select public.consume_mcp_entry_read() ->> 'allowed'),
  'false', 'the refusal holds for the rest of the day'
);

-- ---- A new day resets the counter ----
set local role postgres;
update public.rate_limits
   set count = 52, day_key = current_date - 1
 where user_id = 'a1111111-1111-1111-1111-111111111111' and bucket = 'mcp_entry_reads';

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select is(
  (select (public.consume_mcp_entry_read() ->> 'reads_today')::int),
  1, 'yesterday''s count does not carry into today'
);

-- ---- Bob has his own budget ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"b2222222-2222-2222-2222-222222222222","role":"authenticated"}';
select is(
  (select (public.consume_mcp_entry_read() ->> 'reads_today')::int),
  1, 'one account''s reads do not spend another''s budget'
);

-- ---- The daily entry quota is untouched ----
set local role postgres;
select is(
  (select count from public.rate_limits
    where user_id = 'a1111111-1111-1111-1111-111111111111' and bucket = 'entries'),
  7, 'the daily entry quota bucket is not disturbed by transcript reads'
);
select is(
  (select count(*)::int from public.rate_limits
    where user_id = 'a1111111-1111-1111-1111-111111111111'),
  2, 'the read budget is a second bucket beside the entry quota, not a replacement'
);

-- anon is rejected at the execute grant, before the body's auth.uid() check can run, so the
-- error is 42501 rather than 28000. Message text varies by Postgres version; match the code.
set local role anon;
set local "request.jwt.claims" = '';
select throws_ok(
  $$ select public.consume_mcp_entry_read() $$,
  '42501', null,
  'anon cannot execute consume_mcp_entry_read (blocked by the execute grant)'
);

select * from finish();
rollback;
