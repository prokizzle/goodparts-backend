-- GOO-548: text admission rejects thin takes without side effects; replays stay idempotent.
begin;
select no_plan();
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('54800000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'thin-take@test.dev', now(), now());
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"54800000-0000-0000-0000-000000000001","role":"authenticated"}';
select throws_ok($$select public.submit_entry(null)$$, '22023', 'empty_transcript', 'null stays empty');
select throws_ok($$select public.submit_entry('   ')$$, '22023', 'empty_transcript', 'spaces stay empty');
select throws_ok($$select public.submit_entry('I feel sad.')$$, '22023', 'transcript_too_short', 'three words rejected');
select throws_ok($$select public.submit_entry('I feel sad today')$$, '22023', 'transcript_too_short', 'four words rejected');
select throws_ok($$select public.submit_entry(E' \tI\nfeel\rsad today\t ', null, null, 'short')$$,
  '22023', 'transcript_too_short', 'whitespace padding cannot inflate word count');
set local role postgres;
select is((select count(*)::int from public.entries where user_id = '54800000-0000-0000-0000-000000000001'), 0, 'no entry saved');
select is((select count(*)::int from public.pipeline_jobs where user_id = '54800000-0000-0000-0000-000000000001'), 0, 'no job created');
select is((select count(*)::int from pgmq.q_entry_pipeline where message->>'user_id' = '54800000-0000-0000-0000-000000000001'), 0, 'no pipeline work queued');
select is((select count(*)::int from public.rate_limits where user_id = '54800000-0000-0000-0000-000000000001'), 0, 'daily quota untouched');
select is(coalesce((select trial_entries_used from public.profiles where user_id = '54800000-0000-0000-0000-000000000001'), 0), 0, 'trial untouched');
set local role authenticated;
select lives_ok($$select public.submit_entry(E'  I\tfeel\nsad today, again  ', null, null, 'accepted')$$, 'five words with mixed whitespace accepted');
select is((select public.submit_entry('short replay', null, null, 'accepted')),
  (select id from public.entries where client_submit_key = 'accepted'), 'existing admission replay bypasses the new gate');
set local role postgres;
update public.entries set status = 'failed' where client_submit_key = 'accepted';
set local role authenticated;
select throws_ok($$select public.submit_entry('short retry', null, null, 'accepted')$$,
  '22023', 'transcript_too_short', 'failed-entry re-admission must meet the threshold');
select is((select status from public.entries where client_submit_key = 'accepted'), 'failed', 'rejected re-admission leaves old row failed');
select is((select transcript from public.entries where client_submit_key = 'accepted'), E'I\tfeel\nsad today, again', 'rejected re-admission preserves old transcript');
select lives_ok($$select public.submit_entry('I feel much better today', null, null, 'accepted')$$, 'five-word failed-entry retry works');
select lives_ok($$select public.submit_entry('I feel much better today again')$$, 'legacy delegator accepts more than five words');
select * from finish();
rollback;
