-- GOO-1050: a delete stamp belongs to the begin that set it.
--
-- Two phones delete one entry. Each begin_entry_delete(id, stamp) records the caller's stamp token
-- (private.entry_delete_begins.stamp); a later begin takes the stamp over with its own token and
-- keeps deleting_at, the first begin's time, which the 24 h backstop counts from. Then:
--   1. cancel_entry_delete(id, stamp) clears the stamp only when the token is the latest begin's;
--      another token answers cancelled with superseded = true and changes nothing;
--   2. delete_entry takes no token: a phone whose begin was taken over still finishes its delete, so
--      a recording it already removed never leaves a live entry behind (A removes, B begins,
--      A deletes); once the entry is gone, B's delete re-scrubs and B's cancel keeps nothing;
--   3. the one-argument forms (builds before GOO-1050) keep their behaviour: begin(id) takes the
--      stamp over with a token no caller holds, cancel(id) ignores tokens;
--   4. a null token in the two-argument forms acts as the one-argument form;
--   5. a cancel that clears the stamp removes its token with it;
--   6. the new overloads are authenticated-only, as their one-argument forms, and delete_entry has
--      no token overload.
-- All names and text are synthetic.
begin;
select plan(30);
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a105000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1050-alice@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a105000-0000-0000-0000-0000000000a1', 'active', 0);

-- Failed takes the provider never saw, with no recording: deletable, with nothing in Storage.
insert into public.entries (id, user_id, transcript, status, source, created_at)
select ('0a105000-0000-0000-0000-000000000e0' || n)::uuid, '0a105000-0000-0000-0000-0000000000a1',
       null, 'failed', 'take', now()
  from generate_series(1, 8) n;

create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;
create function pg_temp.ans(p_step text) returns jsonb language sql stable as $$
  select r from _ans where step = p_step
$$;
create function pg_temp.stamp_of(p_entry uuid) returns uuid language sql stable security definer
set search_path = '' as $$
  select b.stamp from private.entry_delete_begins b where b.entry_id = p_entry
$$;
grant execute on function pg_temp.stamp_of(uuid) to authenticated;
create function pg_temp.stamped(p_entry uuid) returns boolean language sql stable as $$
  select deleting_at is not null from public.entries where id = p_entry
$$;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a105000-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a105000-0000-0000-0000-0000000000a1"}';

-- 1 and 2: phone A begins, phone B takes over.
insert into _ans values ('a_begin', public.begin_entry_delete('0a105000-0000-0000-0000-000000000e01',
                                                              '0a105000-0000-0000-0000-00000000aaaa'));
select is(pg_temp.ans('a_begin') ->> 'outcome', 'begun', 'A: begin answers begun');
select is(pg_temp.ans('a_begin') ->> 'stamp', '0a105000-0000-0000-0000-00000000aaaa',
  'A: begin answers the token it recorded');
select is(pg_temp.stamp_of('0a105000-0000-0000-0000-000000000e01'), '0a105000-0000-0000-0000-00000000aaaa'::uuid,
  'A: the token is recorded beside the stamp');
reset role;
create temporary table _first on commit drop as
  select deleting_at from public.entries where id = '0a105000-0000-0000-0000-000000000e01';
set local role authenticated;

insert into _ans values ('b_begin', public.begin_entry_delete('0a105000-0000-0000-0000-000000000e01',
                                                              '0a105000-0000-0000-0000-00000000bbbb'));
select is(pg_temp.ans('b_begin') ->> 'stamp', '0a105000-0000-0000-0000-00000000bbbb',
  'B: a second begin takes the stamp over with its own token');
reset role;
select is((select deleting_at from public.entries where id = '0a105000-0000-0000-0000-000000000e01'),
          (select deleting_at from _first),
  'B: the takeover keeps deleting_at, the first begin''s time (the backstop counts from it)');
set local role authenticated;

insert into _ans values ('a_cancel', public.cancel_entry_delete('0a105000-0000-0000-0000-000000000e01',
                                                                '0a105000-0000-0000-0000-00000000aaaa'));
select is(pg_temp.ans('a_cancel') ->> 'outcome', 'cancelled', '1: A''s cancel answers cancelled');
select is(pg_temp.ans('a_cancel') -> 'superseded', 'true'::jsonb, '1: ... marked superseded');
select ok(pg_temp.stamped('0a105000-0000-0000-0000-000000000e01'), '1: ... and B''s stamp stands');

-- 2: A has removed the recording (Storage; this entry has none) when B takes the stamp over.
insert into _ans values ('a_delete', public.delete_entry('0a105000-0000-0000-0000-000000000e01'));
select is(pg_temp.ans('a_delete') ->> 'outcome', 'deleted',
  '2: A, taken over after removing the recording, still finishes its delete');
select ok(not exists (select 1 from public.entries where id = '0a105000-0000-0000-0000-000000000e01'),
  '2: ... and the entry row is gone, so no live entry is left without its recording');

insert into _ans values ('b_delete', public.delete_entry('0a105000-0000-0000-0000-000000000e01'));
select is(pg_temp.ans('b_delete') ->> 'outcome', 'deleted',
  '2: B''s delete then re-scrubs and answers deleted');
insert into _ans values ('b_cancel', public.cancel_entry_delete('0a105000-0000-0000-0000-000000000e01',
                                                                '0a105000-0000-0000-0000-00000000bbbb'));
select ok(not exists (select 1 from public.entries where id = '0a105000-0000-0000-0000-000000000e01')
          and pg_temp.stamp_of('0a105000-0000-0000-0000-000000000e01') is null,
  '2: B''s cancel restores nothing, and no token is left behind');

-- 5: a cancel under the latest token clears the stamp and its token.
select is(public.begin_entry_delete('0a105000-0000-0000-0000-000000000e02',
                                    '0a105000-0000-0000-0000-00000000aaaa') ->> 'outcome', 'begun',
  '5 (setup): A begins on e02');
insert into _ans values ('e2_cancel', public.cancel_entry_delete('0a105000-0000-0000-0000-000000000e02',
                                                                 '0a105000-0000-0000-0000-00000000aaaa'));
select ok(not pg_temp.stamped('0a105000-0000-0000-0000-000000000e02')
          and (pg_temp.ans('e2_cancel') -> 'superseded') is null,
  '5: the owner''s cancel clears the stamp, not marked superseded');
select is(pg_temp.stamp_of('0a105000-0000-0000-0000-000000000e02'), null, '5: ... and its token goes with it');

-- 3: a build before GOO-1050.
select is(public.begin_entry_delete('0a105000-0000-0000-0000-000000000e03',
                                    '0a105000-0000-0000-0000-00000000aaaa') ->> 'outcome', 'begun',
  '3 (setup): A begins on e03');
insert into _ans values ('legacy_begin', public.begin_entry_delete('0a105000-0000-0000-0000-000000000e03'));
select ok((pg_temp.ans('legacy_begin') ->> 'outcome') = 'begun'
          and pg_temp.stamp_of('0a105000-0000-0000-0000-000000000e03') is not null
          and pg_temp.stamp_of('0a105000-0000-0000-0000-000000000e03') <> '0a105000-0000-0000-0000-00000000aaaa',
  '3: a one-argument begin takes the stamp over with a token of its own');
select is(public.cancel_entry_delete('0a105000-0000-0000-0000-000000000e03',
                                     '0a105000-0000-0000-0000-00000000aaaa') -> 'superseded', 'true'::jsonb,
  '3: ... so A''s cancel no longer clears it');
select is(public.cancel_entry_delete('0a105000-0000-0000-0000-000000000e03') ->> 'outcome', 'cancelled',
  '3: a one-argument cancel answers cancelled');
select ok(not pg_temp.stamped('0a105000-0000-0000-0000-000000000e03'), '3: ... and clears the stamp, whoever set it');

-- 4: a null token is the one-argument form.
select is(public.begin_entry_delete('0a105000-0000-0000-0000-000000000e05',
                                    '0a105000-0000-0000-0000-00000000aaaa') ->> 'outcome', 'begun',
  '4 (setup): A begins on e05');
select is(public.cancel_entry_delete('0a105000-0000-0000-0000-000000000e05', null) -> 'superseded', null,
  '4: a cancel with a null token clears whatever stamp stands');
reset role;

-- 7: a stamp with no token (begun before GOO-1050) is cancelled under any token.
set local role authenticated;
select is(public.begin_entry_delete('0a105000-0000-0000-0000-000000000e07') ->> 'outcome', 'begun',
  '7 (setup): a one-argument begin on e07');
reset role;
update private.entry_delete_begins set stamp = null where entry_id = '0a105000-0000-0000-0000-000000000e07';
set local role authenticated;
insert into _ans values ('e7_cancel', public.cancel_entry_delete('0a105000-0000-0000-0000-000000000e07',
                                                                 '0a105000-0000-0000-0000-00000000aaaa'));
select ok((pg_temp.ans('e7_cancel') -> 'superseded') is null
          and not pg_temp.stamped('0a105000-0000-0000-0000-000000000e07'),
  '7: cancel_entry_delete under a token clears a stamp that has none');

-- 8: the backstop ignores tokens; its failure marker keeps the token.
select is(public.begin_entry_delete('0a105000-0000-0000-0000-000000000e08',
                                    '0a105000-0000-0000-0000-00000000aaaa') ->> 'outcome', 'begun',
  '8 (setup): A begins on e08');
reset role;
select ok(private.record_entry_delete_backstop_failure('0a105000-0000-0000-0000-000000000e08')
          and pg_temp.stamp_of('0a105000-0000-0000-0000-000000000e08') = '0a105000-0000-0000-0000-00000000aaaa',
  '8: a backstop failure marker leaves the token as it was');
select is(private.cancel_entry_delete_for('0a105000-0000-0000-0000-0000000000a1',
                                          '0a105000-0000-0000-0000-000000000e08') ->> 'outcome', 'cancelled',
  '8: the backstop''s cancel clears a stamp that carries a token');
select ok(not pg_temp.stamped('0a105000-0000-0000-0000-000000000e08')
          and pg_temp.stamp_of('0a105000-0000-0000-0000-000000000e08') is null,
  '8: ... the stamp and its token both');

-- 6.
select ok(not has_function_privilege('anon', 'public.begin_entry_delete(uuid, uuid)', 'execute')
          and not has_function_privilege('anon', 'public.cancel_entry_delete(uuid, uuid)', 'execute')
          and not has_function_privilege('service_role', 'public.begin_entry_delete(uuid, uuid)', 'execute')
          and not has_function_privilege('service_role', 'public.cancel_entry_delete(uuid, uuid)', 'execute')
          and has_function_privilege('authenticated', 'public.begin_entry_delete(uuid, uuid)', 'execute')
          and has_function_privilege('authenticated', 'public.cancel_entry_delete(uuid, uuid)', 'execute'),
  '6: the token overloads are authenticated-only');
select hasnt_function('public', 'delete_entry', array['uuid', 'uuid'],
  '6: delete_entry has no token overload: a delete always finishes');

select * from finish();
rollback;
