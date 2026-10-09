-- GOO-1040: a delete stamp nobody finishes or cancels is cancelled after 24 hours.
--
-- The PR 2 worker defers all model work for an account while any of its entries is stamped
-- (entries.deleting_at), so a stamp the app never sweeps (a user who never reopens it) would hold
-- the account forever. private.expire_entry_delete_stamps, run by pg_cron, cancels every stamp
-- older than private.entry_delete_stamp_backstop_age() through private.cancel_entry_delete_for,
-- the same body public.cancel_entry_delete runs. Here:
--   1. the bound is 24 hours, read from one place;
--   2. a stamp 25 h old is cleared, with everything a cancel does: the content epoch moves, memory
--      is stamped stale, a resynthesis of the entry's parts is queued, and a post-enrichment the
--      begun delete held back is sent again;
--   3. a stamp 23 h old and an unstamped entry are left as they are;
--   4. one run clears at most p_limit stamps, the next one the rest;
--   5. each run that found stamps records its counts in entry_delete_backstop_runs, never an id;
--   6. a second run changes nothing: no epoch move, no second resynthesis, no row;
--   7. the sweep, the shared body and the run log are closed to every API role, while
--      cancel_entry_delete keeps its authenticated grant;
--   8. pg_cron runs the sweep;
--   9. a stamp is cancelled only an hour after its latest begin too: a user who begins again on a
--      stamp already past the bound is not cancelled under the app's audio removal and delete;
--  10. a cancel that fails rolls back alone, the run goes on, and the entry waits an hour before
--      it is tried again, so it cannot hold newer stamps back run after run;
--  11. p_limit must be at least 1;
--  12. the run log keeps 90 days;
--  13. 48 hours after the first begin the stamp is cancelled whatever later begins came: the
--      re-begin grace holds only before that cap;
--  14. the step the sweep runs for each scanned entry answers 'gone', without error, for an entry
--      deleted or cancelled between the scan and the lock, and 'cleared' for one still due.
-- Not pinned here: an account another writer holds is skipped (skipped_busy). Advisory locks are
-- re-entrant within one session, so a held lock cannot be staged in one transaction; checked by
-- hand from a second session (decision 032, 24h stamp backstop).
-- All names and text are synthetic.
begin;
select plan(60);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout). Section 9 drives
-- begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104b00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040bs-alice@test.dev', now(), now(), false),
       ('0a104b00-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040bs-wren@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used, content_epoch)
values ('0a104b00-0000-0000-0000-0000000000a1', 'active', 3, 7),
       ('0a104b00-0000-0000-0000-0000000000a2', 'active', 1, 2);

-- Alice: O (e01) stamped 25 h ago with a held post-enrichment and a part, Y (e02) stamped 23 h ago,
-- U (e03) not stamped. Wren: W (e04) stamped 30 h ago.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104b00-0000-0000-0000-000000000e01', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic o', 'enriched', 'take', now(), now()),
       ('0a104b00-0000-0000-0000-000000000e02', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic y', 'enriched', 'take', now(), now()),
       ('0a104b00-0000-0000-0000-000000000e03', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic u', 'enriched', 'take', now(), now()),
       ('0a104b00-0000-0000-0000-000000000e04', '0a104b00-0000-0000-0000-0000000000a2', 'synthetic w', 'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 3 from public.entries
 where user_id in ('0a104b00-0000-0000-0000-0000000000a1', '0a104b00-0000-0000-0000-0000000000a2');
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by, summary)
values ('0a104b00-0000-0000-0000-0000000000b1', '0a104b00-0000-0000-0000-0000000000a1', 'The Lamplighter',
        'the lamplighter', 'MANAGER', 'synthetic description', 'model', 'synthetic summary');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104b00-0000-0000-0000-000000000e01', '0a104b00-0000-0000-0000-0000000000a1',
        '0a104b00-0000-0000-0000-0000000000b1', 'The Lamplighter', 'a synthetic quote');
insert into public.memory (user_id, summary, key_insights, recurring_themes, synthesized_at)
values ('0a104b00-0000-0000-0000-0000000000a1', 'synthetic memory', '{"one"}', '{work}', now() - interval '1 hour');

-- The stamps as begin_entry_delete leaves them, aged. O's post-enrichment send landed under the
-- stamp and the worker retired it (entries_hold_post_enrichment_while_deleting recorded it).
update public.entries set deleting_at = now() - interval '25 hours', post_enrichment_held_at = now() - interval '25 hours'
 where id = '0a104b00-0000-0000-0000-000000000e01';
update public.entries set deleting_at = now() - interval '23 hours'
 where id = '0a104b00-0000-0000-0000-000000000e02';
update public.entries set deleting_at = now() - interval '30 hours'
 where id = '0a104b00-0000-0000-0000-000000000e04';
-- Their begins as long ago as their stamps (the trigger recorded them as of now).
update private.entry_delete_begins b set begun_at = e.deleting_at
  from public.entries e where e.id = b.entry_id and e.user_id in
       ('0a104b00-0000-0000-0000-0000000000a1', '0a104b00-0000-0000-0000-0000000000a2');

create function pg_temp.stamped(p_entry text) returns boolean language sql stable as $$
  select deleting_at is not null from public.entries
   where id = ('0a104b00-0000-0000-0000-000000000' || p_entry)::uuid
$$;
create function pg_temp.epoch(p_uid text) returns bigint language sql stable as $$
  select content_epoch from public.profiles where user_id = ('0a104b00-0000-0000-0000-0000000000' || p_uid)::uuid
$$;
create function pg_temp.resyntheses(p_uid text) returns setof jsonb language sql stable as $$
  select q.message from pgmq.q_resynthesis q
   where q.message ->> 'user_id' = '0a104b00-0000-0000-0000-0000000000' || p_uid
$$;
create function pg_temp.post_enrichments(p_entry text) returns setof jsonb language sql stable as $$
  select q.message from pgmq.q_post_enrichment q
   where q.message ->> 'entry_id' = '0a104b00-0000-0000-0000-000000000' || p_entry
$$;
create function pg_temp.runs() returns integer language sql stable as $$
  select count(*)::int from public.entry_delete_backstop_runs
$$;
create temporary table _mark (k text primary key, n integer) on commit drop;

-- 1.
select is(private.entry_delete_stamp_backstop_age(), interval '24 hours',
  '1: the backstop cancels stamps older than 24 hours');

-- 4. W is the oldest, so a run limited to one stamp takes W first.
insert into _mark values ('before', pg_temp.runs());
select is(private.expire_entry_delete_stamps(1), 1, '4: a run limited to one stamp clears one');
select ok(not pg_temp.stamped('e04') and pg_temp.stamped('e01'),
  '4: the oldest stamp first; the next one waits for the next run');
select is(pg_temp.runs(), (select n + 1 from _mark where k = 'before'), '5: the run is recorded');
select is((select to_jsonb(r) - 'id' - 'ran_at' from public.entry_delete_backstop_runs r order by r.id desc limit 1),
  jsonb_build_object('cleared', 1, 'skipped_busy', 0, 'skipped_gone', 0, 'failed', 0, 'invoked_by', session_user::text),
  '5: with its counts and the role that ran it, and no id of an entry or account');

select is(private.expire_entry_delete_stamps(), 1, '4: the next run clears the rest');

-- 2.
select ok(not pg_temp.stamped('e01'), '2: the 25 h stamp is cleared');
select ok((select post_enrichment_held_at is null from public.entries where id = '0a104b00-0000-0000-0000-000000000e01'),
  '2: and the record of the held post-enrichment with it');
select is(pg_temp.epoch('a1'), 8::bigint, '2: the content epoch moves, as a cancel moves it');
select ok((select stale_since is not null and summary = 'synthetic memory' from public.memory
            where user_id = '0a104b00-0000-0000-0000-0000000000a1'),
  '2: memory is stamped stale with its text kept');
select is((select array_agg(m) from pg_temp.resyntheses('a1') m),
  array[jsonb_build_object('user_id', '0a104b00-0000-0000-0000-0000000000a1',
                           'part_ids', jsonb_build_array('0a104b00-0000-0000-0000-0000000000b1'),
                           'person_ids', '[]'::jsonb, 'epoch', 8)],
  '2: one resynthesis of the entry''s part is queued under the new epoch');
select is((select array_agg(m) from pg_temp.post_enrichments('e01') m),
  array[jsonb_build_object('entry_id', '0a104b00-0000-0000-0000-000000000e01',
                           'user_id', '0a104b00-0000-0000-0000-0000000000a1', 'generation', 3)],
  '2: the held post-enrichment is sent again, once, under the job''s generation');
select ok(not pg_temp.stamped('e04') and pg_temp.epoch('a2') = 3,
  '2: another account''s old stamp is cleared under its own epoch');
select is((select count(*)::int from pg_temp.resyntheses('a2')), 1, '2: with its own resynthesis');

-- 3.
select ok(pg_temp.stamped('e02'), '3: a stamp 23 h old is left as it is');
select ok((select deleting_at between now() - interval '23 hours 1 minute' and now() - interval '22 hours 59 minutes'
             from public.entries where id = '0a104b00-0000-0000-0000-000000000e02'),
  '3: with its time unchanged');
select ok(not pg_temp.stamped('e03'), '3: an unstamped entry is left unstamped');

-- 6.
insert into _mark values ('after', pg_temp.runs());
select is(private.expire_entry_delete_stamps(), 0, '6: a second run clears nothing');
select ok(pg_temp.epoch('a1') = 8 and pg_temp.epoch('a2') = 3, '6: and moves no epoch');
select is((select count(*)::int from pgmq.q_resynthesis
            where message ->> 'user_id' in ('0a104b00-0000-0000-0000-0000000000a1', '0a104b00-0000-0000-0000-0000000000a2')),
  2, '6: queues no second resynthesis');
select is(pg_temp.runs(), (select n from _mark where k = 'after'), '6: and records no run when it found nothing to clear');

-- 7.
select ok(not has_function_privilege(r, 'private.expire_entry_delete_stamps(integer, uuid[])', 'execute')
          and not has_function_privilege(r, 'private.cancel_entry_delete_for(uuid, uuid)', 'execute')
          and not has_function_privilege(r, 'private.entry_delete_stamp_backstop_age()', 'execute')
          and not has_function_privilege(r, 'private.entry_delete_stamp_backstop_cap()', 'execute')
          and not has_function_privilege(r, 'private.expire_entry_delete_stamp(uuid, uuid)', 'execute'),
  '7: ' || r || ' cannot execute the sweep, the shared cancel body or the bound')
  from unnest(array['anon', 'authenticated']) r;
select ok(not has_function_privilege('service_role', 'private.expire_entry_delete_stamps(integer, uuid[])', 'execute')
          and not has_function_privilege('service_role', 'private.cancel_entry_delete_for(uuid, uuid)', 'execute')
          and not has_function_privilege('service_role', 'private.expire_entry_delete_stamp(uuid, uuid)', 'execute')
          and has_function_privilege('authenticated', 'public.cancel_entry_delete(uuid)', 'execute')
          and not has_function_privilege('anon', 'public.cancel_entry_delete(uuid)', 'execute')
          and not has_table_privilege('authenticated', 'public.entry_delete_backstop_runs', 'select')
          and not has_table_privilege('anon', 'public.entry_delete_backstop_runs', 'select')
          and not has_table_privilege('service_role', 'private.entry_delete_begins', 'select')
          and not has_function_privilege('authenticated', 'private.record_entry_delete_begin()', 'execute'),
  '7: nor can service_role; cancel_entry_delete keeps its grants; no client reads the run log');

-- 8.
select is((select schedule || ' | ' || command from cron.job where jobname = 'expire-entry-delete-stamps'),
  '*/15 * * * * |  select private.expire_entry_delete_stamps() ',
  '8: pg_cron runs the sweep every 15 minutes');

-- 9. R (e05): its stamp is 30 h old, and its owner begins the delete again now.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104b00-0000-0000-0000-000000000e05', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic r', 'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
values ('0a104b00-0000-0000-0000-000000000e05', '0a104b00-0000-0000-0000-0000000000a1', 'enriched', 'done', 1);
update public.entries set deleting_at = now() - interval '30 hours' where id = '0a104b00-0000-0000-0000-000000000e05';
update private.entry_delete_begins set begun_at = now() - interval '30 hours'
 where entry_id = '0a104b00-0000-0000-0000-000000000e05';
select ok((select deleting_at = now() - interval '30 hours' from public.entries
            where id = '0a104b00-0000-0000-0000-000000000e05')
          and (select begun_at = now() - interval '30 hours' from private.entry_delete_begins
                where entry_id = '0a104b00-0000-0000-0000-000000000e05'),
  '9: setup: R''s stamp and its begin are 30 h old');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104b00-0000-0000-0000-0000000000a1","role":"authenticated"}';
select is(public.begin_entry_delete('0a104b00-0000-0000-0000-000000000e05') ->> 'outcome', 'begun',
  '9: the owner begins R''s delete again');
reset role;
select ok((select deleting_at = now() - interval '30 hours' from public.entries
            where id = '0a104b00-0000-0000-0000-000000000e05'),
  '9: begin keeps the first stamp, so the 24 h bound still counts from it');
select ok((select begun_at > clock_timestamp() - interval '1 minute' from private.entry_delete_begins
            where entry_id = '0a104b00-0000-0000-0000-000000000e05'),
  '9: and the latest begin is recorded');
select is(private.expire_entry_delete_stamps(), 0, '9: a run within the hour after it cancels nothing');
select ok(pg_temp.stamped('e05'), '9: R stays stamped while the app removes its audio and deletes it');
update private.entry_delete_begins set begun_at = now() - interval '61 minutes'
 where entry_id = '0a104b00-0000-0000-0000-000000000e05';
select is(private.expire_entry_delete_stamps(), 1, '9: an hour after the latest begin the stamp is cancelled');
select ok(not pg_temp.stamped('e05')
          and not exists (select 1 from private.entry_delete_begins
                           where entry_id = '0a104b00-0000-0000-0000-000000000e05'),
  '9: and its begin record goes with the stamp');
select is(private.expire_entry_delete_stamps(), 0, '9: a second run changes nothing');

-- 10. Two more accounts, one stamp each: F (e06, finch) older, G (e07, gull) newer. F's cancel
-- fails (a trigger here raises on finch's profile update, the content epoch bump).
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104b00-0000-0000-0000-0000000000a3', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040bs-finch@test.dev', now(), now(), false),
       ('0a104b00-0000-0000-0000-0000000000a4', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040bs-gull@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used, content_epoch)
values ('0a104b00-0000-0000-0000-0000000000a3', 'active', 1, 1),
       ('0a104b00-0000-0000-0000-0000000000a4', 'active', 1, 1);
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104b00-0000-0000-0000-000000000e06', '0a104b00-0000-0000-0000-0000000000a3', 'synthetic f', 'enriched', 'take', now(), now()),
       ('0a104b00-0000-0000-0000-000000000e07', '0a104b00-0000-0000-0000-0000000000a4', 'synthetic g', 'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 1 from public.entries
 where id in ('0a104b00-0000-0000-0000-000000000e06', '0a104b00-0000-0000-0000-000000000e07');
update public.entries set deleting_at = now() - interval '40 hours' where id = '0a104b00-0000-0000-0000-000000000e06';
update public.entries set deleting_at = now() - interval '26 hours' where id = '0a104b00-0000-0000-0000-000000000e07';
update private.entry_delete_begins b set begun_at = e.deleting_at
  from public.entries e where e.id = b.entry_id
   and e.id in ('0a104b00-0000-0000-0000-000000000e06', '0a104b00-0000-0000-0000-000000000e07');
create function public.goo1040bs_refuse_finch() returns trigger language plpgsql as $$
begin
  if new.user_id = '0a104b00-0000-0000-0000-0000000000a3' then
    raise exception 'synthetic failure';
  end if;
  return new;
end;
$$;
create trigger goo1040bs_refuse_finch before update on public.profiles
  for each row execute function public.goo1040bs_refuse_finch();
delete from _mark where k = 'after';
insert into _mark values ('after', pg_temp.runs());

select is(private.expire_entry_delete_stamps(1), 0, '10: F, the oldest, is taken first and its cancel fails');
select ok(pg_temp.stamped('e06') and pg_temp.epoch('a3') = 1
          and (select count(*)::int from pgmq.q_resynthesis
                where message ->> 'user_id' = '0a104b00-0000-0000-0000-0000000000a3') = 0,
  '10: F''s cancel rolls back whole: still stamped, no epoch move, no resynthesis');
select ok((select backstop_failed_at is not null from private.entry_delete_begins
            where entry_id = '0a104b00-0000-0000-0000-000000000e06'),
  '10: the failure is recorded against F');
select is((select to_jsonb(r) - 'id' - 'ran_at' - 'invoked_by' from public.entry_delete_backstop_runs r order by r.id desc limit 1),
  '{"cleared": 0, "skipped_busy": 0, "skipped_gone": 0, "failed": 1}'::jsonb,
  '10: the run logs the failure');
select is(private.expire_entry_delete_stamps(1), 1,
  '10: the next run, limited to one stamp, passes over F and clears G');
select ok(not pg_temp.stamped('e07') and pg_temp.stamped('e06'),
  '10: G is cleared; F waits');
select is(pg_temp.runs(), (select n + 2 from _mark where k = 'after'), '10: one row per run');
update private.entry_delete_begins set backstop_failed_at = now() - interval '61 minutes'
 where entry_id = '0a104b00-0000-0000-0000-000000000e06';
drop trigger goo1040bs_refuse_finch on public.profiles;
select is(private.expire_entry_delete_stamps(), 1, '10: an hour after its failure F is tried again');
select ok(not pg_temp.stamped('e06') and pg_temp.epoch('a3') = 2, '10: and cleared');

-- 11.
select throws_ok($$ select private.expire_entry_delete_stamps(0) $$, '22023', null,
  '11: a limit of 0 is refused');
select throws_ok($$ select private.expire_entry_delete_stamps(null) $$, '22023', null,
  '11: a null limit is refused');

-- 12. A row 91 days old goes when a run writes its own; one 89 days old stays.
insert into public.entry_delete_backstop_runs (ran_at, cleared, skipped_busy, skipped_gone, failed, invoked_by)
values (now() - interval '91 days', 1, 0, 0, 0, 'goo1040bs-old'),
       (now() - interval '89 days', 1, 0, 0, 0, 'goo1040bs-kept');
update public.entries set deleting_at = now() - interval '25 hours' where id = '0a104b00-0000-0000-0000-000000000e03';
update private.entry_delete_begins set begun_at = now() - interval '25 hours'
 where entry_id = '0a104b00-0000-0000-0000-000000000e03';
select is(private.expire_entry_delete_stamps(), 1, '12: a run that clears a stamp');
select is((select string_agg(invoked_by, ',' order by ran_at) from public.entry_delete_backstop_runs
            where invoked_by like 'goo1040bs-%'),
  'goo1040bs-kept', '12: drops the run rows older than 90 days');

-- 13. P (e08, alice): first begin 25 h ago, latest 30 min ago. Q (e09, alice): first begin 49 h
-- ago, latest 10 min ago (an app relaunched every few minutes, say).
select is(private.entry_delete_stamp_backstop_cap(), interval '48 hours',
  '13: the cap is 48 hours after the first begin');
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104b00-0000-0000-0000-000000000e08', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic p', 'enriched', 'take', now(), now()),
       ('0a104b00-0000-0000-0000-000000000e09', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic q', 'enriched', 'take', now(), now());
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 1 from public.entries
 where id in ('0a104b00-0000-0000-0000-000000000e08', '0a104b00-0000-0000-0000-000000000e09');
update public.entries set deleting_at = now() - interval '25 hours' where id = '0a104b00-0000-0000-0000-000000000e08';
update public.entries set deleting_at = now() - interval '49 hours' where id = '0a104b00-0000-0000-0000-000000000e09';
update private.entry_delete_begins set begun_at = now() - interval '30 minutes'
 where entry_id = '0a104b00-0000-0000-0000-000000000e08';
update private.entry_delete_begins set begun_at = now() - interval '10 minutes'
 where entry_id = '0a104b00-0000-0000-0000-000000000e09';
select is(private.expire_entry_delete_stamps(), 1, '13: one run clears one of them');
select ok(pg_temp.stamped('e08'), '13: first begin 25 h ago, latest 30 min ago: left alone (grace, before the cap)');
select ok(not pg_temp.stamped('e09'), '13: first begin 49 h ago, latest 10 min ago: cancelled (past the cap)');
-- Past the cap a failed cancel still waits its hour: the deferral is retry pacing, not the bound.
update public.entries set deleting_at = now() - interval '50 hours' where id = '0a104b00-0000-0000-0000-000000000e09';
update private.entry_delete_begins set begun_at = now() - interval '5 minutes', backstop_failed_at = now() - interval '10 minutes'
 where entry_id = '0a104b00-0000-0000-0000-000000000e09';
select is(private.expire_entry_delete_stamps(), 0, '13: past the cap, a cancel that failed 10 min ago waits');
update private.entry_delete_begins set backstop_failed_at = now() - interval '61 minutes'
 where entry_id = '0a104b00-0000-0000-0000-000000000e09';
select is(private.expire_entry_delete_stamps(), 1, '13: and is tried again an hour after the failure');
select ok(not pg_temp.stamped('e09') and pg_temp.stamped('e08'), '13: Q cleared, P still in its grace');

-- 14. The per-entry step, called as the sweep calls it after its scan. P is past its grace now; D
-- (e10) is scanned, then deleted before the step; C (e08) is scanned, then cancelled by its owner.
update private.entry_delete_begins set begun_at = now() - interval '2 hours'
 where entry_id = '0a104b00-0000-0000-0000-000000000e08';
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104b00-0000-0000-0000-000000000e10', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic d', 'enriched', 'take', now(), now());
update public.entries set deleting_at = now() - interval '26 hours' where id = '0a104b00-0000-0000-0000-000000000e10';
update private.entry_delete_begins set begun_at = now() - interval '26 hours'
 where entry_id = '0a104b00-0000-0000-0000-000000000e10';
create temporary table _scanned on commit drop as
  select e.id, e.user_id from public.entries e
   where e.id in ('0a104b00-0000-0000-0000-000000000e08', '0a104b00-0000-0000-0000-000000000e10');
select is((select count(*)::int from _scanned), 2, '14: setup: both scanned');
delete from public.entries where id = '0a104b00-0000-0000-0000-000000000e10';
select lives_ok($$ select private.expire_entry_delete_stamp(id, user_id) from _scanned
                    where id = '0a104b00-0000-0000-0000-000000000e10' $$,
  '14: the step does not error for an entry deleted after the scan');
select is((select private.expire_entry_delete_stamp(id, user_id) from _scanned
            where id = '0a104b00-0000-0000-0000-000000000e10'),
  'gone', '14: and answers gone, which the sweep counts as skipped_gone');
-- P's stamp cleared between scan and step (as a cancel clears it), then put back for the last case.
update public.entries set deleting_at = null where id = '0a104b00-0000-0000-0000-000000000e08';
select is((select private.expire_entry_delete_stamp(id, user_id) from _scanned
            where id = '0a104b00-0000-0000-0000-000000000e08'),
  'gone', '14: an entry whose stamp was cleared after the scan is gone too');
update public.entries set deleting_at = now() - interval '25 hours' where id = '0a104b00-0000-0000-0000-000000000e08';
update private.entry_delete_begins set begun_at = now() - interval '2 hours'
 where entry_id = '0a104b00-0000-0000-0000-000000000e08';
select is((select private.expire_entry_delete_stamp(id, user_id) from _scanned
            where id = '0a104b00-0000-0000-0000-000000000e08'),
  'cleared', '14: one still due under the lock is cleared');
select ok(not pg_temp.stamped('e08'), '14: and its stamp is gone');

select * from finish();
rollback;
