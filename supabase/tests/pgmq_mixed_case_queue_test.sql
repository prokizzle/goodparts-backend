-- GOO-1043: the pgmq purges work on a queue whose name has capital letters.
--
-- pgmq stores a queue's tables under pgmq.format_table_name(queue_name, prefix), which lowercases
-- the name: queue 'Goo1043Mixed' lives in pgmq.q_goo1043mixed and pgmq.a_goo1043mixed. The purges
-- built the names as 'q_' || queue_name and quoted them with %I, which keeps the case, so a
-- mixed-case queue made account deletion (purge_pgmq_for_user), the hourly archive retention
-- (purge_pgmq_archives) and the orphan sweep (purge_pgmq_orphans) fail with "relation does not
-- exist". Every queue today is lowercase, so production never hit it.
begin;
select plan(7);

select pgmq.create('Goo1043Mixed');

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous) values
  ('c1043000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', now(), now(), true);

select is(pgmq.format_table_name('Goo1043Mixed', 'q'), 'q_goo1043mixed',
  'pgmq keeps a mixed-case queue in lowercase tables');

-- purge_pgmq_for_user: one live row and one archived row for the account.
select pgmq.send('Goo1043Mixed', '{"user_id":"c1043000-0000-0000-0000-0000000000a1"}'::jsonb);
select pgmq.archive('Goo1043Mixed',
  (select pgmq.send('Goo1043Mixed', '{"user_id":"c1043000-0000-0000-0000-0000000000a1"}'::jsonb)));
select lives_ok(
  $$ select public.purge_pgmq_for_user('c1043000-0000-0000-0000-0000000000a1') $$,
  'purge_pgmq_for_user runs with a mixed-case queue present');
select is(
  (select count(*)::int from pgmq.q_goo1043mixed) + (select count(*)::int from pgmq.a_goo1043mixed), 0,
  'and removes the account''s live and archived rows from it');

-- purge_pgmq_archives: an archived row older than the cutoff.
select pgmq.archive('Goo1043Mixed', (select pgmq.send('Goo1043Mixed', '{"note":"old"}'::jsonb)));
update pgmq.a_goo1043mixed set archived_at = clock_timestamp() - interval '2 days';
select lives_ok($$ select public.purge_pgmq_archives(interval '1 day') $$,
  'purge_pgmq_archives runs with a mixed-case queue present');
select is((select count(*)::int from pgmq.a_goo1043mixed), 0, 'and removes its aged archive rows');

-- purge_pgmq_orphans: a live row for an account that no longer exists.
select pgmq.send('Goo1043Mixed', '{"user_id":"c1043000-0000-0000-0000-0000000000ff"}'::jsonb);
update pgmq.q_goo1043mixed set enqueued_at = clock_timestamp() - interval '1 hour',
                               vt = clock_timestamp() - interval '1 hour';
select lives_ok($$ select public.purge_pgmq_orphans(interval '5 minutes') $$,
  'purge_pgmq_orphans runs with a mixed-case queue present');
select is((select count(*)::int from pgmq.q_goo1043mixed), 0, 'and removes the orphaned row');

select * from finish();
rollback;
