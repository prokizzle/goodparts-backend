-- GOO-1063: two different people with the same name stop collapsing into one person. When a named
-- mention ("Sam") carries a confident relationship that conflicts with the stored one, reconcile_person
-- records it on a separate person, "Sam (coworker)", and asks with GOO-938's person disambiguate
-- prompt (source 'relationship_guard'). For a named mention friend, coworker and manager conflict
-- (Nick, option b); relationship words ("Mom", "Boss") keep GOO-938's rule. "Same person" (a merge)
-- and "Different people" (a dismissal) both stick.
--
-- Every user, entry and person here is synthetic. Each scenario has its own user.
begin;
select plan(58);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
select ('a1063000-0000-0000-0000-' || lpad(u::text, 12, '0'))::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 'goo1063-u' || u || '@test.dev', now(), now()
  from generate_series(1, 17) u;

insert into public.entries (id, user_id, transcript, status, occurred_at)
select ('e1063000-0000-0000-' || lpad(u::text, 4, '0') || '-' || lpad(n::text, 12, '0'))::uuid,
       ('a1063000-0000-0000-0000-' || lpad(u::text, 12, '0'))::uuid,
       'synthetic entry', 'enriched', '2026-01-01'::timestamptz + make_interval(days => n)
  from generate_series(1, 17) u, generate_series(0, 5) n;

create function pg_temp.uid(u int) returns uuid language sql immutable as $$
  select ('a1063000-0000-0000-0000-' || lpad(u::text, 12, '0'))::uuid
$$;
create function pg_temp.eid(u int, n int) returns uuid language sql immutable as $$
  select ('e1063000-0000-0000-' || lpad(u::text, 4, '0') || '-' || lpad(n::text, 12, '0'))::uuid
$$;
-- A confident person detection (kind confidence 0.9) with the given relationship and its confidence.
create function pg_temp.rp(u int, n int, p_name text, p_rel text, p_rconf numeric) returns uuid
language sql volatile as $$
  select r.person_id
    from public.reconcile_person(pg_temp.uid(u), p_name, 'person', p_rel, null, 0.9, p_rconf,
                                 pg_temp.eid(u, n), 'synthetic context', '{}') r
$$;
create function pg_temp.pid(u int, cn text) returns uuid language sql stable as $$
  select id from public.persons where user_id = pg_temp.uid(u) and canonical_name = cn and kind = 'person'
$$;
create function pg_temp.guard_prompts(u int) returns bigint language sql stable as $$
  select count(*) from public.prompts
   where user_id = pg_temp.uid(u) and type = 'disambiguate' and target_kind = 'person'
     and payload ->> 'source' = 'relationship_guard'
$$;
create function pg_temp.person_count(u int) returns bigint language sql stable as $$
  select count(*) from public.persons where user_id = pg_temp.uid(u)
$$;
-- Volatile, so it sees a row reconcile_person created earlier in the same statement.
create function pg_temp.row_of(p uuid) returns text language sql volatile as $$
  select name || '|' || canonical_name || '|' || coalesce(relationship, '-') || '|' || frequency
    from public.persons where id = p
$$;

-- =================================================================================================
-- User 1: Sam the friend, then Sam the coworker (the issue's example).
-- =================================================================================================
select pg_temp.rp(1, 0, 'Sam', 'friend', 0.9);
create temp table split1 as select pg_temp.rp(1, 1, 'Sam', 'coworker', 0.9) as id;

select isnt((select id from split1), pg_temp.pid(1, 'sam'),
  '1: a coworker mention of Sam the friend is recorded on a different person');
select is(pg_temp.row_of(pg_temp.pid(1, 'sam')), 'Sam|sam|friend|1',
  '2: Sam is untouched: no relationship overwrite, no frequency bump');
select is(pg_temp.row_of((select id from split1)), 'Sam (coworker)|sam_coworker|coworker|1',
  '3: the second person is named "Sam (coworker)" and carries the incoming relationship');
select is(
  (select array_agg(ep.name) from public.entry_persons ep
    where ep.entry_id = pg_temp.eid(1, 1) and ep.person_id = (select id from split1)),
  array['Sam (coworker)'], '4: the entry links to the second person under its name');
select is(
  (select count(*) from public.entry_persons ep
    where ep.entry_id = pg_temp.eid(1, 1) and ep.person_id = pg_temp.pid(1, 'sam')),
  0::bigint, '5: Sam gains no link from that entry');
select is(
  (select text || '|' || status || '|' || priority || '|' || (payload ->> 'suggestedName') || '|'
          || (target_id = pg_temp.pid(1, 'sam')) || '|' || (target_id_2 = (select id from split1)) || '|'
          || (payload ->> 'entryId')
     from public.prompts where user_id = pg_temp.uid(1) and payload ->> 'source' = 'relationship_guard'),
  '"Sam" and "Sam (coworker)" might be the same person. Merge them?|open|4|Sam|true|true|'
    || pg_temp.eid(1, 1)::text,
  '6: one open guard prompt in the existing shape: Sam first, the second person second');
select is(
  (select payload ->> 'reason' from public.prompts
    where user_id = pg_temp.uid(1) and payload ->> 'source' = 'relationship_guard'),
  'Recorded separately: relationship coworker differs from friend.',
  '7: the reason names both relationships');

select is(pg_temp.rp(1, 2, 'Sam', 'coworker', 0.9), (select id from split1),
  '8: a later coworker mention of Sam lands on "Sam (coworker)"');
select is(pg_temp.row_of((select id from split1)), 'Sam (coworker)|sam_coworker|coworker|2',
  '9: ... which counts it');
select is(pg_temp.guard_prompts(1), 1::bigint, '10: and no second prompt is asked about the pair');
select is(pg_temp.rp(1, 3, 'Sam', 'friend', 0.9), pg_temp.pid(1, 'sam'),
  '11: a friend mention of Sam still lands on Sam');
select is(pg_temp.rp(1, 4, 'Sam', null, 0), pg_temp.pid(1, 'sam'),
  '12: a bare Sam with no relationship links to Sam, as before');
select is(pg_temp.person_count(1), 2::bigint, '13: two people, no more');

-- =================================================================================================
-- User 2: other conflicting pairs and their names.
-- =================================================================================================
select pg_temp.rp(2, 0, 'Sam', 'friend', 0.9);
select is(pg_temp.row_of(pg_temp.rp(2, 1, 'Sam', 'my boss', 0.9)), 'Sam (boss)|sam_boss|my boss|1',
  '14: the manager class is written "boss": "(manager)" would canonicalise away as an IFS role');
select pg_temp.rp(2, 0, 'Riley', 'brother', 0.9);
select is(pg_temp.row_of(pg_temp.rp(2, 2, 'Riley', 'coworker', 0.9)),
  'Riley (coworker)|riley_coworker|coworker|1', '15: brother against coworker splits too');
select pg_temp.rp(2, 0, 'Alex', 'friend', 0.9);
select is(pg_temp.row_of(pg_temp.rp(2, 3, 'Alex', 'wife''s mother', 0.9)),
  'Alex (mother-in-law)|alex_mother_in_law|wife''s mother|1',
  '16: a compound relationship takes its class''s display name');

-- =================================================================================================
-- User 3: genuine repeats keep folding.
-- =================================================================================================
select pg_temp.rp(3, 0, 'Sam', 'partner', 0.9);
select is(pg_temp.rp(3, 1, 'Sam', 'ex', 0.9), pg_temp.pid(3, 'sam'),
  '17: partner and ex stay one person over time');
select pg_temp.rp(3, 0, 'Alex', 'friend', 0.9);
select is(pg_temp.rp(3, 1, 'Alex', 'coworker', 0.5), pg_temp.pid(3, 'alex'),
  '18: an unconfident relationship folds');
select is((select relationship from public.persons where id = pg_temp.pid(3, 'alex')), 'friend',
  '19: ... and does not overwrite the stored one');
select pg_temp.rp(3, 0, 'Jo', null, 0);
select is(pg_temp.rp(3, 1, 'Jo', 'coworker', 0.9), pg_temp.pid(3, 'jo'),
  '20: a candidate with no stored relationship folds');
select is((select relationship from public.persons where id = pg_temp.pid(3, 'jo')), 'coworker',
  '21: ... and the relationship is filled');
select pg_temp.rp(3, 0, 'Kim', 'sister', 0.9);
select is(pg_temp.rp(3, 1, 'Kim', 'sibling', 0.9), pg_temp.pid(3, 'kim'),
  '22: a specific relationship against its generic folds');
select pg_temp.rp(3, 0, 'Max', 'friend', 0.9);
select is(pg_temp.rp(3, 1, 'Max', 'friend', 0.9), pg_temp.pid(3, 'max'), '23: the same relationship folds');
select is(pg_temp.guard_prompts(3), 0::bigint, '24: none of these asks anything');

-- =================================================================================================
-- User 4: relationship words keep GOO-938's compatible pairs.
-- =================================================================================================
select pg_temp.rp(4, 0, 'Boss', 'manager', 0.9);
select is(pg_temp.rp(4, 1, 'Boss', 'coworker', 0.9), pg_temp.pid(4, 'boss'),
  '25: "Boss" carrying coworker still folds: friend/coworker/manager stay compatible for relationship words');
select is(pg_temp.guard_prompts(4), 0::bigint, '26: ... with no prompt');

-- =================================================================================================
-- Users 5-7: answers stick.
-- =================================================================================================
select pg_temp.rp(5, 0, 'Sam', 'friend', 0.9);
create temp table split5 as select pg_temp.rp(5, 1, 'Sam', 'coworker', 0.9) as id;
select pg_temp.rp(7, 0, 'Sam', 'friend', 0.9);
create temp table split7 as select pg_temp.rp(7, 1, 'Sam', 'coworker', 0.9) as id;

grant select on split5, split7 to authenticated;
set local request.headers = '{}';
set local role authenticated;
-- "Same person": the app calls merge_persons(target_id, target_id_2).
set local "request.jwt.claims" = '{"sub":"a1063000-0000-0000-0000-000000000005","role":"authenticated"}';
select public.merge_persons(pg_temp.pid(5, 'sam'), (select id from split5));
-- The user renames the second person; rename keeps the old name as an alias.
set local "request.jwt.claims" = '{"sub":"a1063000-0000-0000-0000-000000000007","role":"authenticated"}';
select * from public.rename_person((select id from split7), 'Jordan');
reset role;

select is(pg_temp.rp(5, 2, 'Sam', 'coworker', 0.9), pg_temp.pid(5, 'sam'),
  '27: after "Same person", a coworker mention of Sam folds into the merged Sam');
select is(pg_temp.person_count(5), 1::bigint, '28: ... no new "Sam (coworker)" is created');
select is((select relationship from public.persons where id = pg_temp.pid(5, 'sam')), 'friend',
  '29: ... and the stored relationship is kept, not flipped by GOO-329');
select is(pg_temp.guard_prompts(5), 1::bigint, '30: ... and nothing new is asked');

-- "Different people": the app dismisses the prompt.
select pg_temp.rp(6, 0, 'Sam', 'friend', 0.9);
create temp table split6 as select pg_temp.rp(6, 1, 'Sam', 'coworker', 0.9) as id;
update public.prompts set status = 'dismissed' where user_id = pg_temp.uid(6);
select is(pg_temp.rp(6, 2, 'Sam', 'coworker', 0.9), (select id from split6),
  '31: after "Different people", a coworker mention of Sam lands on the second person');
select is(pg_temp.guard_prompts(6), 1::bigint, '32: ... and the question is not asked again');

select is(pg_temp.rp(7, 2, 'Sam', 'coworker', 0.9), (select id from split7),
  '33: a renamed second person ("Jordan", alias "Sam (coworker)") still takes coworker mentions of Sam');

-- =================================================================================================
-- Users 8-9: a named mention never moves onto another name; a user-set relationship is kept.
-- =================================================================================================
select pg_temp.rp(8, 0, 'Riley', 'coworker', 0.9);
select pg_temp.rp(8, 0, 'Sam', 'friend', 0.9);
select is(pg_temp.row_of(pg_temp.rp(8, 1, 'Sam', 'coworker', 0.9)), 'Sam (coworker)|sam_coworker|coworker|1',
  '34: a coworker mention of Sam makes "Sam (coworker)", even when Riley is the only coworker');
select is(pg_temp.row_of(pg_temp.pid(8, 'riley')), 'Riley|riley|coworker|1', '35: Riley is untouched');

select pg_temp.rp(9, 0, 'Sam', 'friend', 0.9);
update public.persons set relationship_set_by = 'user' where id = pg_temp.pid(9, 'sam');
select isnt(pg_temp.rp(9, 1, 'Sam', 'coworker', 0.9), pg_temp.pid(9, 'sam'),
  '36: a coworker mention of a Sam the user labelled friend splits');
select is((select relationship from public.persons where id = pg_temp.pid(9, 'sam')), 'friend',
  '37: ... and the user''s label stays');

-- =================================================================================================
-- User 10: the GOO-1041 fence edge. One entry names both Sams; the user deletes Sam the friend.
-- The fence keys on the detected name first, so analysing that entry again drops the coworker
-- mention too (recorded in the migration header, as for GOO-938's split rows).
-- =================================================================================================
select pg_temp.rp(10, 1, 'Sam', 'friend', 0.9);
create temp table split10 as select pg_temp.rp(10, 1, 'Sam', 'coworker', 0.9) as id;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1063000-0000-0000-0000-000000000010","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"a1063000-0000-0000-0000-000000000010"}';
select public.delete_person(pg_temp.pid(10, 'sam'));
reset role;

select is(pg_temp.rp(10, 1, 'Sam', 'coworker', 0.9), null::uuid,
  '38: re-analysing the entry adds nothing: "sam" is fenced on it');
select is(pg_temp.row_of((select id from split10)), 'Sam (coworker)|sam_coworker|coworker|1',
  '39: "Sam (coworker)" keeps its earlier link, not counted again');
select is(pg_temp.rp(10, 2, 'Sam', 'coworker', 0.9) is not null, true,
  '40: another entry is not fenced');

-- =================================================================================================
-- PR #1060 review. User 11: a named mention reaching a relationship-named candidate through an
-- alias goes by the stored label, not the candidate's name ("Sam" the manager renamed "Boss").
-- =================================================================================================
select pg_temp.rp(11, 0, 'Sam', 'manager', 0.9);
-- User 12: a classed alias weighs a named mention by the named rule ("Friend" renamed "Sam").
select pg_temp.rp(12, 0, 'Friend', 'friend', 0.9);
-- User 13: "Same person" with the split row surviving: Sam (friend) merged INTO "Sam (coworker)".
select pg_temp.rp(13, 0, 'Sam', 'friend', 0.9);
create temp table split13 as select pg_temp.rp(13, 1, 'Sam', 'coworker', 0.9) as id;
-- User 14: a rename is not a merge: Sam (friend) renamed "Jordan".
select pg_temp.rp(14, 0, 'Sam', 'friend', 0.9);
create temp table renamed as
select pg_temp.pid(11, 'sam') as u11, pg_temp.pid(12, 'friend') as u12, pg_temp.pid(13, 'sam') as u13,
       pg_temp.pid(14, 'sam') as u14;
grant select on split13, renamed to authenticated;

set local request.headers = '{}';
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1063000-0000-0000-0000-000000000011","role":"authenticated"}';
select * from public.rename_person((select u11 from renamed), 'Boss');
set local "request.jwt.claims" = '{"sub":"a1063000-0000-0000-0000-000000000012","role":"authenticated"}';
select * from public.rename_person((select u12 from renamed), 'Sam');
set local "request.jwt.claims" = '{"sub":"a1063000-0000-0000-0000-000000000013","role":"authenticated"}';
select public.merge_persons((select id from split13), (select u13 from renamed));
set local "request.jwt.claims" = '{"sub":"a1063000-0000-0000-0000-000000000014","role":"authenticated"}';
select * from public.rename_person((select u14 from renamed), 'Jordan');
reset role;

create temp table r11 as select pg_temp.rp(11, 1, 'Sam', 'coworker', 0.9) as id;
select isnt((select id from r11), (select u11 from renamed),
  '41: a coworker "Sam" reaching "Boss" (manager) through its alias splits instead of folding');
select is(pg_temp.row_of((select id from r11)), 'Sam (coworker)|sam_coworker|coworker|1',
  '42: ... named after the mention, since it came through an alias');
select is((select relationship from public.persons where id = (select u11 from renamed)), 'manager',
  '43: ... and Boss keeps the manager label');

create temp table r12 as select pg_temp.rp(12, 1, 'Sam', 'coworker', 0.9) as id;
select isnt((select id from r12), (select u12 from renamed),
  '44: a coworker "Sam" whose candidate holds the classed alias "Friend" splits: the alias is weighed by the named rule');
select is((select relationship from public.persons where id = (select u12 from renamed)), 'friend',
  '45: ... and Sam keeps the friend label');

select is(
  (select array_to_string(array(select a from unnest(name_aliases) a order by a), ',')
     from public.persons where id = (select id from split13)),
  'Sam,Sam (friend)',
  '46: merging Sam (friend) into "Sam (coworker)" keeps "Sam" and the qualified "Sam (friend)" as aliases');
select is(pg_temp.rp(13, 2, 'Sam', 'friend', 0.9), (select id from split13),
  '47: after that merge a friend "Sam" folds into the survivor');
select is(pg_temp.rp(13, 3, 'Sam', 'coworker', 0.9), (select id from split13),
  '48: ... and so does a coworker "Sam"');
select is(pg_temp.person_count(13) || '|' || pg_temp.guard_prompts(13), '1|1',
  '49: ... with no new person and no new prompt');

select ok(
  (select name_aliases @> array['Sam (coworker)'] from public.persons where id = pg_temp.pid(5, 'sam')),
  '50: merging the other way (the split row into Sam) leaves "Sam (coworker)" on Sam');

create temp table r14 as select pg_temp.rp(14, 1, 'Sam', 'coworker', 0.9) as id;
select is(pg_temp.row_of((select id from r14)), 'Sam (coworker)|sam_coworker|coworker|1',
  '51: a rename is not a merge: a coworker "Sam" reaching Jordan (friend) through the old name splits');
select is(pg_temp.row_of((select u14 from renamed)), 'Jordan|jordan|friend|1', '52: ... Jordan is untouched');

select is(public.relationship_qualified('Sam (coworker)', 'colleague'), 'Sam (coworker)',
  '53: a name already carrying the qualifier is not qualified twice');
select is(public.person_merge_relationship_aliases('Mom', 'mother', 'Stepmother', 'stepmother'), '{}'::text[],
  '54: relationship-word merges are left to GOO-938''s classed aliases');
select is(public.person_merge_relationship_aliases('Sam', 'partner', 'Sam (ex)', 'ex'), '{}'::text[],
  '55: a merge of compatible relationships adds no qualified alias');

-- =================================================================================================
-- PR #1060 review (Sentry). User 17: a candidate whose name already carries the incoming qualifier
-- ("Sam (coworker)", stored as friend) cannot be split from: the derived name is its own. The
-- mention folds, and the stored label is held instead of overwritten.
-- =================================================================================================
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
values (pg_temp.uid(17), 'Sam (coworker)', 'sam_coworker', 'friend', 'person', 1);
select is(pg_temp.rp(17, 1, 'Sam (coworker)', 'coworker', 0.9), pg_temp.pid(17, 'sam_coworker'),
  '56: a conflicting mention that cannot split folds into the candidate');
select is(pg_temp.row_of(pg_temp.pid(17, 'sam_coworker')), 'Sam (coworker)|sam_coworker|friend|2',
  '57: ... which keeps its friend label: no GOO-329 overwrite when the guard fired but could not split');
select is(pg_temp.person_count(17) || '|' || pg_temp.guard_prompts(17), '1|0', '58: ... with no new person and no prompt');

select * from finish();
rollback;
