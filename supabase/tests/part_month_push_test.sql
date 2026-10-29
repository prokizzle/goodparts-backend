-- GOO-603 AC4: the opt-in look-back push. set_part_month_push is the app's switch;
-- private.part_month_ready restates the card's gate (partMonthSummary.ts) in SQL; and
-- private.claim_part_month_push marks a ready part once, for an opted-in account only.
begin;
select plan(26);

insert into auth.users (id) values
  ('60300000-0000-0000-0000-0000000000a1'),
  ('60300000-0000-0000-0000-0000000000b1');
insert into public.parts (id, user_id, name, canonical_name, role_category) values
  ('60300000-0000-0000-0000-000000000011', '60300000-0000-0000-0000-0000000000a1', 'Synthetic Critic', 'synthetic critic', 'MANAGER'),
  ('60300000-0000-0000-0000-000000000012', '60300000-0000-0000-0000-0000000000a1', 'Synthetic Planner', 'synthetic planner', 'MANAGER'),
  ('60300000-0000-0000-0000-000000000013', '60300000-0000-0000-0000-0000000000a1', 'Synthetic Worrier', 'synthetic worrier', 'MANAGER'),
  ('60300000-0000-0000-0000-000000000014', '60300000-0000-0000-0000-0000000000a1', 'Synthetic Reader', 'synthetic reader', 'MANAGER'),
  ('60300000-0000-0000-0000-000000000015', '60300000-0000-0000-0000-0000000000a1', 'Synthetic Sleeper', 'synthetic sleeper', 'MANAGER'),
  ('60300000-0000-0000-0000-000000000016', '60300000-0000-0000-0000-0000000000a1', 'Synthetic Talker', 'synthetic talker', 'MANAGER'),
  ('60300000-0000-0000-0000-000000000021', '60300000-0000-0000-0000-0000000000b1', 'Synthetic Keeper', 'synthetic keeper', 'MANAGER');

-- One take linking one part at a moment, with a stance or none. Returns the entry id.
create function pg_temp.take(p_user uuid, p_part uuid, p_at timestamptz, p_stance text) returns uuid
language plpgsql as $$
declare v_entry uuid := gen_random_uuid();
begin
  insert into public.entries (id, user_id, transcript, status, created_at)
  values (v_entry, p_user, 'synthetic take', 'enriched', p_at);
  insert into public.entry_parts (user_id, entry_id, part_id, name, stance, created_at)
  values (p_user, v_entry, p_part, 'Synthetic part', p_stance, p_at);
  return v_entry;
end $$;

-- A re-analysis: one more link on an existing entry, later.
create function pg_temp.relink(p_user uuid, p_entry uuid, p_part uuid, p_at timestamptz, p_stance text) returns void
language sql as $$
  insert into public.entry_parts (user_id, entry_id, part_id, name, stance, created_at)
  values (p_user, p_entry, p_part, 'Synthetic part', p_stance, p_at);
$$;

create function pg_temp.ready(p_part uuid, p_zone text default 'UTC') returns boolean
language sql as $$ select private.part_month_ready(p_part, p_zone) $$;

-- The switch ---------------------------------------------------------------------------------------
select col_default_is('public', 'profiles', 'part_month_push', 'false', 'the opt-in is off by default');
select col_is_null('public', 'parts', 'month_push_sent_at', 'the sent marker starts empty');

set local role authenticated;
set local "request.jwt.claims" = '{"role":"authenticated"}';
select throws_ok($$select public.set_part_month_push(true, 'UTC')$$, '28000', 'not_authenticated',
  'no session, no switch');
set local "request.jwt.claims" = '{"sub":"60300000-0000-0000-0000-0000000000a1","role":"authenticated"}';
select throws_ok($$select public.set_part_month_push(true, 'Mars/Olympus_Mons')$$, '22023', 'invalid_time_zone',
  'an unknown zone is refused');
select throws_ok($$select public.set_part_month_push(null, 'UTC')$$, '22023', 'invalid_part_month_push',
  'a null switch is refused');
select is(public.set_part_month_push(true, 'Australia/Sydney'), true, 'turning it on answers true');
set local role postgres;
select is((select part_month_push from public.profiles where user_id = '60300000-0000-0000-0000-0000000000a1'), true,
  'an account with no profile row gets one, opted in');
select is((select time_zone from public.profiles where user_id = '60300000-0000-0000-0000-0000000000a1'), 'Australia/Sydney',
  'the phone''s zone is stored');
set local role authenticated;
select is(public.set_part_month_push(false, null), false, 'turning it off answers false');
set local role postgres;
select is((select time_zone from public.profiles where user_id = '60300000-0000-0000-0000-0000000000a1'), 'Australia/Sydney',
  'turning it off without a zone keeps the stored one');

-- The gate -----------------------------------------------------------------------------------------
-- P11: four stanced takes over three months is one short.
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000011', '2026-08-05T12:00Z', 'critical');
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000011', '2026-09-05T12:00Z', 'blended');
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000011', '2026-09-20T12:00Z', 'critical');
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000011', '2026-10-05T12:00Z', 'observing');
select is(pg_temp.ready('60300000-0000-0000-0000-000000000011'), false, 'four stance-bearing entries do not clear the gate');
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000011', '2026-10-10T12:00Z', 'curious');
select is(pg_temp.ready('60300000-0000-0000-0000-000000000011'), true, 'five over three months do');

-- P12: five stances, all in one month, with unstanced takes in two others: no "Earlier" row.
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000012', '2026-08-05T12:00Z', null);
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000012', '2026-09-05T12:00Z', null);
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000012', d, 'critical')
  from generate_series('2026-10-01T12:00Z'::timestamptz, '2026-10-05T12:00Z', interval '1 day') d;
select is(pg_temp.ready('60300000-0000-0000-0000-000000000012'), false,
  'stances in a single month do not clear it, whatever the span');

-- P13: a re-analysed entry counts once, so five links over four entries are four.
do $$
declare v_entry uuid;
begin
  perform pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000013', '2026-08-05T12:00Z', 'critical');
  perform pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000013', '2026-09-05T12:00Z', 'critical');
  perform pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000013', '2026-10-05T12:00Z', 'critical');
  v_entry := pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000013', '2026-10-06T12:00Z', 'blended');
  perform pg_temp.relink('60300000-0000-0000-0000-0000000000a1', v_entry, '60300000-0000-0000-0000-000000000013', '2026-10-20T12:00Z', 'observing');
end $$;
select is(pg_temp.ready('60300000-0000-0000-0000-000000000013'), false, 'a re-analysed entry counts once');

-- P14: an import is dated by occurred_at, and an undated import drops out.
insert into public.entry_imports (id, user_id, source_kind, entry_count, client_key)
values ('60300000-0000-0000-0000-0000000000e1', '60300000-0000-0000-0000-0000000000a1', 'text', 2, 'goo603-synthetic');
insert into public.entries (id, user_id, transcript, status, created_at, source, import_id, occurred_at) values
  ('60300000-0000-0000-0000-0000000000f1', '60300000-0000-0000-0000-0000000000a1', 'synthetic import', 'enriched',
   '2026-10-01T12:00Z', 'import', '60300000-0000-0000-0000-0000000000e1', '2026-07-10T12:00Z'),
  ('60300000-0000-0000-0000-0000000000f2', '60300000-0000-0000-0000-0000000000a1', 'synthetic undated import', 'enriched',
   '2026-10-01T12:00Z', 'import', '60300000-0000-0000-0000-0000000000e1', null);
insert into public.entry_parts (user_id, entry_id, part_id, name, stance, created_at) values
  ('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-0000000000f1', '60300000-0000-0000-0000-000000000014', 'Synthetic part', 'curious', '2026-10-01T12:05Z'),
  ('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-0000000000f2', '60300000-0000-0000-0000-000000000014', 'Synthetic part', 'curious', '2026-10-01T12:05Z');
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000014', '2026-09-05T12:00Z', 'critical');
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000014', '2026-09-15T12:00Z', 'critical');
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000014', '2026-10-05T12:00Z', 'observing');
select is(pg_temp.ready('60300000-0000-0000-0000-000000000014'), false,
  'four dated entries (the undated import dropped out) are one short');
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000014', '2026-10-15T12:00Z', 'observing');
select is(pg_temp.ready('60300000-0000-0000-0000-000000000014'), true,
  'the dated import counts in July, its occurred month, making a third month');

-- P15: months are the phone's. 2026-08-31T20:00Z is August in UTC and September in Sydney.
select pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000015', d, 'critical')
  from unnest(array['2026-08-31T20:00Z', '2026-09-15T12:00Z', '2026-10-05T12:00Z', '2026-10-06T12:00Z',
                    '2026-10-07T12:00Z']::timestamptz[]) d;
select is(pg_temp.ready('60300000-0000-0000-0000-000000000015', 'UTC'), true, 'in UTC: August, September, October');
select is(pg_temp.ready('60300000-0000-0000-0000-000000000015', 'Australia/Sydney'), false,
  'in Sydney the same moments span only September and October');

-- P16: the app reads at most 100 links and fails closed at the cap; so does the gate.
do $$
declare v_entry uuid;
begin
  perform pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000016', '2026-08-05T12:00Z', 'critical');
  perform pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000016', '2026-09-05T12:00Z', 'critical');
  perform pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000016', '2026-10-05T12:00Z', 'critical');
  perform pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000016', '2026-10-06T12:00Z', 'critical');
  v_entry := pg_temp.take('60300000-0000-0000-0000-0000000000a1', '60300000-0000-0000-0000-000000000016', '2026-10-07T12:00Z', 'critical');
  for i in 1 .. 95 loop
    perform pg_temp.relink('60300000-0000-0000-0000-0000000000a1', v_entry, '60300000-0000-0000-0000-000000000016',
      '2026-10-07T12:00Z'::timestamptz + make_interval(mins => i), 'critical');
  end loop;
end $$;
select is(pg_temp.ready('60300000-0000-0000-0000-000000000016'), false, 'a part at the 100-link cap fails closed');

-- An entry being deleted no longer counts.
update public.entries set deleting_at = now()
 where id = (select entry_id from public.entry_parts
              where part_id = '60300000-0000-0000-0000-000000000011' and created_at = '2026-10-10T12:00Z');
select is(pg_temp.ready('60300000-0000-0000-0000-000000000011'), false, 'an entry being deleted drops out');
update public.entries set deleting_at = null where deleting_at is not null;

-- The claim ----------------------------------------------------------------------------------------
-- B is not opted in: B's ready part is never marked.
select pg_temp.take('60300000-0000-0000-0000-0000000000b1', '60300000-0000-0000-0000-000000000021', d, 'critical')
  from unnest(array['2026-08-05T12:00Z', '2026-09-05T12:00Z', '2026-09-06T12:00Z', '2026-10-05T12:00Z', '2026-10-06T12:00Z']::timestamptz[]) d;
select is(private.claim_part_month_push('60300000-0000-0000-0000-0000000000b1',
  (select entry_id from public.entry_parts where part_id = '60300000-0000-0000-0000-000000000021' order by created_at desc limit 1)),
  0, 'an account that has not opted in claims nothing');

-- A opts back in. One entry touching P11 (ready) and P12 (not ready).
update public.profiles set part_month_push = true where user_id = '60300000-0000-0000-0000-0000000000a1';
select pg_temp.relink('60300000-0000-0000-0000-0000000000a1',
  (select entry_id from public.entry_parts where part_id = '60300000-0000-0000-0000-000000000011' and created_at = '2026-10-10T12:00Z'),
  '60300000-0000-0000-0000-000000000012', '2026-10-10T12:05Z', null);
create temp table goo603_entry as
  select entry_id from public.entry_parts where part_id = '60300000-0000-0000-0000-000000000011' and created_at = '2026-10-10T12:00Z';
select is(private.claim_part_month_push('60300000-0000-0000-0000-0000000000b1', (select entry_id from goo603_entry)),
  0, 'another account''s id claims nothing on this entry');
select is(private.claim_part_month_push('60300000-0000-0000-0000-0000000000a1', (select entry_id from goo603_entry)),
  1, 'an opted-in account claims its one ready part');
select is((select count(*)::int from public.parts
            where user_id = '60300000-0000-0000-0000-0000000000a1' and month_push_sent_at is not null), 1,
  'only the ready part is marked');
select is(private.claim_part_month_push('60300000-0000-0000-0000-0000000000a1', (select entry_id from goo603_entry)),
  0, 'a part is claimed once');

-- Grants -------------------------------------------------------------------------------------------
select ok(not has_function_privilege('authenticated', 'private.claim_part_month_push(uuid,uuid)', 'execute')
      and not has_function_privilege('service_role', 'private.claim_part_month_push(uuid,uuid)', 'execute')
      and not has_function_privilege('authenticated', 'private.part_month_ready(uuid,text)', 'execute'),
  'the gate and the claim are the worker''s alone');

select * from finish();
rollback;
