-- GOO-938: reconcile_person refuses to fold a relationship-only mention into a person named by a
-- clearly different relationship. detect-persons can still return "Mom" for "my stepmom" (GOO-931
-- measured ~6 of 80 eval runs); reconcile_person then matched the name, bumped Mom and, through
-- GOO-329's confident overwrite, rewrote her relationship to stepmother. With the guard the mention
-- lands on a separate row named after the incoming relationship ("Stepmother"), Mom is untouched,
-- and one person disambiguate prompt (payload.source = 'relationship_guard') asks the user whether
-- they are the same person.
--
-- Genuine repeats must keep folding: same relationship, spelling variants, generic against
-- specific, a missing or unmapped label on either side, a low relationship confidence, and any
-- pair the user has already merged (the alias rule). Since GOO-1063 a target with a real name is
-- guarded too (reconcile_person_name_guard_test.sql).
--
-- The guard keys on the MENTION being relationship-only (relationship_class(p_name) is not null),
-- not on the target's display name, so a mother the user renamed to "Margaret" is protected too.
-- It also needs the incoming class to conflict with the target's own name class when that has one,
-- so a stored label GOO-329 already corrupted cannot cause a wrong split. The split row's name
-- comes from a fixed class-to-display map, and an existing holder of the incoming class is reused.
--
-- Every user, entry and person here is synthetic. Each scenario has its own user so GOO-329's
-- overwrites in one scenario cannot leak into the next.
begin;
select plan(103);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
select ('a9380000-0000-0000-0000-' || lpad(u::text, 12, '0'))::uuid, '00000000-0000-0000-0000-000000000000',
       'authenticated', 'authenticated', 'goo938-u' || u || '@test.dev', now(), now()
  from generate_series(1, 31) u;

-- Entries e0..e5 per user, each a day apart (reconcile_person dates a mention by occurred_at).
insert into public.entries (id, user_id, transcript, status, occurred_at)
select ('e9380000-0000-0000-' || lpad(u::text, 4, '0') || '-' || lpad(n::text, 12, '0'))::uuid,
       ('a9380000-0000-0000-0000-' || lpad(u::text, 12, '0'))::uuid,
       'synthetic entry', 'enriched', '2026-01-01'::timestamptz + make_interval(days => n)
  from generate_series(1, 31) u, generate_series(0, 5) n;

create function pg_temp.uid(u int) returns uuid language sql immutable as $$
  select ('a9380000-0000-0000-0000-' || lpad(u::text, 12, '0'))::uuid
$$;
create function pg_temp.eid(u int, n int) returns uuid language sql immutable as $$
  select ('e9380000-0000-0000-' || lpad(u::text, 4, '0') || '-' || lpad(n::text, 12, '0'))::uuid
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
create function pg_temp.guard_prompts(u int, only_open boolean default false) returns bigint
language sql stable as $$
  select count(*) from public.prompts
   where user_id = pg_temp.uid(u) and type = 'disambiguate' and target_kind = 'person'
     and payload ->> 'source' = 'relationship_guard'
     and (not only_open or status = 'open')
$$;
create function pg_temp.pidn(u int, p_name text) returns uuid language sql stable as $$
  select id from public.persons where user_id = pg_temp.uid(u) and name = p_name and kind = 'person'
$$;
create function pg_temp.person_count(u int) returns bigint language sql stable as $$
  select count(*) from public.persons where user_id = pg_temp.uid(u)
$$;

-- =================================================================================================
-- User 1: the split, its prompt, and re-runs.
-- =================================================================================================
select pg_temp.rp(1, 0, 'Mom', 'mother', 0.9);
select pg_temp.rp(1, 0, 'Dad', 'father', 0.9);

create temp table split1 as
select * from public.reconcile_person(pg_temp.uid(1), 'Mom', 'person', 'stepmother', null, 0.9, 0.9,
                                      pg_temp.eid(1, 1), 'my stepmom called', '{}');

-- ---- 1-4: a stepmom mention returned as "Mom" lands on its own row ----
select isnt((select person_id from split1), pg_temp.pid(1, 'mom'),
  'a stepmother mention matched to Mom (mother) is recorded on a different person');

select is(
  (select relationship || '|' || frequency || '|' || last_mentioned::date
     from public.persons where id = pg_temp.pid(1, 'mom')),
  'mother|1|2026-01-01',
  'Mom is untouched: relationship, frequency and last_mentioned are what the seed left');

select is(
  (select name || '|' || canonical_name || '|' || relationship || '|' || frequency || '|' || kind
     from public.persons where id = (select person_id from split1)),
  'Stepmother|stepmother|stepmother|1|person',
  'the split row is named after the incoming relationship, at frequency 1');

select is(
  (select old_kind::text || '|' || new_kind::text || '|' || retyped from split1),
  'person|person|false',
  'the split reports a fresh subject, not a retype');

-- ---- 5-6: the entry links to the split row, not to Mom ----
select is(
  (select array_agg(ep.name) from public.entry_persons ep
    where ep.entry_id = pg_temp.eid(1, 1) and ep.person_id = (select person_id from split1)),
  array['Stepmother'],
  'the entry_persons row for the mention points at the split row, under the derived name');

select is(
  (select count(*) from public.entry_persons ep
    where ep.entry_id = pg_temp.eid(1, 1) and ep.person_id = pg_temp.pid(1, 'mom')),
  0::bigint,
  'Mom gains no entry_persons row for the mention');

-- ---- 7-9: one disambiguate prompt in the duplicate stage's shape ----
select is(pg_temp.guard_prompts(1, true), 1::bigint, 'the split queues exactly one open guard prompt');

select is(
  (select text || '|' || priority || '|' || (payload ->> 'suggestedName') || '|' || (payload ? 'reason')
     from public.prompts where user_id = pg_temp.uid(1) and payload ->> 'source' = 'relationship_guard'),
  '"Mom" and "Stepmother" might be the same person. Merge them?|4|Mom|true',
  'the prompt uses the duplicate stage''s text, priority 4, suggestedName = the original, and a reason');

select ok(
  (select target_id = pg_temp.pid(1, 'mom') and target_id_2 = (select person_id from split1)
     from public.prompts where user_id = pg_temp.uid(1) and payload ->> 'source' = 'relationship_guard'),
  'the prompt targets the original person first and the split row second');

-- ---- 10-11: payload shape, and the app's merge banner can show it ----
select is(
  (select status::text || '|' || (payload ? 'confidence') || '|'
          || (payload ->> 'reason' like '%stepmother%' and payload ->> 'reason' like '%mother%')
          || '|' || (payload ->> 'entryId')
     from public.prompts where user_id = pg_temp.uid(1) and payload ->> 'source' = 'relationship_guard'),
  'open|false|true|' || pg_temp.eid(1, 1)::text,
  'the prompt links to its source entry, is open, carries no confidence key, and names both relationships');

-- selectMergeCandidates (apps/goodparts mergeCandidates.ts) shows a person disambiguate prompt only
-- when both targets are persons the user has.
select is(
  (select count(*) from public.prompts q
    where q.user_id = pg_temp.uid(1) and q.payload ->> 'source' = 'relationship_guard'
      and q.type = 'disambiguate' and q.target_kind = 'person'
      and exists (select 1 from public.persons p where p.id = q.target_id and p.user_id = q.user_id)
      and exists (select 1 from public.persons p where p.id = q.target_id_2 and p.user_id = q.user_id)),
  1::bigint,
  'the guard prompt is a person disambiguate prompt whose two targets both exist');

-- ---- 12-13: a re-run bumps the split row, adds no row and no prompt ----
select pg_temp.rp(1, 2, 'Mom', 'stepmother', 0.9);
select is(
  (select count(*) || '|' || max(frequency) from public.persons
    where user_id = pg_temp.uid(1) and canonical_name = 'stepmother'),
  '1|2',
  'the same detection again bumps the one split row');

select is(
  (select frequency from public.persons where id = pg_temp.pid(1, 'mom')) || '|' || pg_temp.guard_prompts(1),
  '1|1',
  'Mom is still at frequency 1 and there is still one guard prompt');

-- ---- 14: a dismissed guard prompt is never queued again ----
update public.prompts set status = 'dismissed'
 where user_id = pg_temp.uid(1) and payload ->> 'source' = 'relationship_guard';
select pg_temp.rp(1, 3, 'Mom', 'stepmother', 0.9);
select is(pg_temp.guard_prompts(1) || '|' || pg_temp.guard_prompts(1, true), '1|0',
  'after a dismissal the pair keeps its one (dismissed) prompt and gets no open one');

-- ---- 15-17: father-in-law against Dad ----
select pg_temp.rp(1, 1, 'Dad', 'father-in-law', 0.9);
select is(
  (select name || '|' || relationship || '|' || frequency from public.persons
    where user_id = pg_temp.uid(1) and canonical_name = 'father_in_law' and kind = 'person'),
  'Father-in-law|father-in-law|1',
  'a father-in-law mention matched to Dad is recorded as Father-in-law');

select is(
  (select relationship || '|' || frequency from public.persons where id = pg_temp.pid(1, 'dad')),
  'father|1',
  'Dad keeps relationship father and frequency 1');

select is(
  pg_temp.guard_prompts(1) || '|' || pg_temp.guard_prompts(1, true) || '|'
    || (select (target_id = pg_temp.pid(1, 'dad'))::text || '|' || (payload ->> 'suggestedName')
          from public.prompts
         where user_id = pg_temp.uid(1) and payload ->> 'source' = 'relationship_guard'
           and target_id_2 = pg_temp.pid(1, 'father_in_law')),
  '2|1|true|Dad',
  'a different pair gets its own open prompt, pairing Dad with Father-in-law');

-- =================================================================================================
-- User 2: a user-set relationship on the target still splits.
-- =================================================================================================
insert into public.persons (user_id, name, canonical_name, relationship, relationship_set_by, kind, frequency)
values (pg_temp.uid(2), 'Mom', 'mom', 'mother', 'user', 'person', 1);

-- ---- 18-19 ----
select isnt(pg_temp.rp(2, 1, 'Mom', 'stepmother', 0.9), pg_temp.pid(2, 'mom'),
  'a stepmother mention against a user-labelled Mom (mother) splits too');
select is(
  (select count(*) from public.persons where user_id = pg_temp.uid(2) and canonical_name = 'stepmother'),
  1::bigint,
  'the user-labelled case creates the Stepmother row');

-- =================================================================================================
-- User 3: genuine repeats keep folding into Mom.
-- =================================================================================================
select pg_temp.rp(3, 0, 'Mom', 'mother', 0.9);

-- ---- 20-24 ----
select is(pg_temp.rp(3, 1, 'Mom', 'mother', 0.9), pg_temp.pid(3, 'mom'), 'same relationship folds');
select is(pg_temp.rp(3, 2, 'Mom', 'mum', 0.9), pg_temp.pid(3, 'mom'), 'a spelling variant (mum) folds');
select is(pg_temp.rp(3, 3, 'Mom', 'My Mother', 0.9), pg_temp.pid(3, 'mom'), 'a possessive variant (My Mother) folds');
select is(pg_temp.rp(3, 4, 'Mom', null, 0), pg_temp.pid(3, 'mom'), 'a missing incoming relationship folds');
select is(pg_temp.rp(3, 5, 'Mom', 'stepmother', 0.5), pg_temp.pid(3, 'mom'),
  'a conflicting relationship below 0.7 confidence folds');

-- ---- 25 ----
select is(
  (select public.relationship_class(relationship) || '|' || frequency from public.persons where id = pg_temp.pid(3, 'mom'))
    || '|' || pg_temp.person_count(3) || '|' || pg_temp.guard_prompts(3),
  'mother|6|1|0',
  'five folds: one row, frequency 6, still a mother (the 0.5 stepmother did not overwrite), no guard prompt');

-- =================================================================================================
-- User 4: edge cases that must fold.
-- =================================================================================================
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
values
  (pg_temp.uid(4), 'Mum', 'mum', null, 'person', 1),
  (pg_temp.uid(4), 'my friend', 'my_friend', 'friend', 'person', 1),
  (pg_temp.uid(4), 'Mom', 'mom', 'parent', 'person', 1),
  (pg_temp.uid(4), 'my boss', 'my_boss', 'boss', 'person', 1),
  (pg_temp.uid(4), 'Linda', 'linda', 'mother', 'person', 1);

-- ---- 26-34 ----
-- A target named by a relationship carries that relationship in its name: "Mum" with no stored
-- label is still the user's mother, so a confident stepmother mention splits rather than stamping
-- stepmother on her (decision recorded in the migration header).
select isnt(pg_temp.rp(4, 1, 'Mum', 'stepmother', 0.9), pg_temp.pid(4, 'mum'),
  'a relationship-named target with no stored relationship: the name stands in, and it splits');
select is((select coalesce(relationship, '<null>') from public.persons where id = pg_temp.pid(4, 'mum')), '<null>',
  'and Mum is never labelled stepmother');
select is(pg_temp.rp(4, 1, 'my friend', 'business contact', 0.9), pg_temp.pid(4, 'my_friend'),
  'an unmapped incoming label (business contact) folds');
select is(pg_temp.rp(4, 2, 'my friend', 'coworker', 0.9), pg_temp.pid(4, 'my_friend'),
  'friend and coworker overlap, so a work friend folds');
select is(pg_temp.rp(4, 1, 'Mom', 'mother', 0.9), pg_temp.pid(4, 'mom'),
  'a specific relationship against its generic (mother vs parent) folds');
select is(pg_temp.rp(4, 1, 'my boss', 'manager', 0.9), pg_temp.pid(4, 'my_boss'),
  'boss and manager are the same relationship');
-- GOO-1063 widened the guard to named mentions: "Linda" stored as mother, mentioned as a
-- stepmother, is now asked about instead of folded and relabelled (reconcile_person_name_guard_test).
create temp table linda4 as select pg_temp.rp(4, 1, 'Linda', 'stepmother', 0.9) as id;
select is((select name from public.persons where id = (select id from linda4)), 'Linda (stepmother)',
  'a named target with a conflicting relationship splits onto "Linda (stepmother)" (GOO-1063)');
select is((select relationship from public.persons where id = pg_temp.pid(4, 'linda')), 'mother',
  'and Linda keeps her relationship: GOO-329 no longer overwrites a conflicting label (GOO-1063)');
select is(pg_temp.person_count(4) || '|' || pg_temp.guard_prompts(4), '7|2',
  'only the Mum and Linda splits created a row and a guard prompt each');

-- =================================================================================================
-- Users 5-7: a merge or rename by the user sticks.
-- =================================================================================================
insert into public.persons (id, user_id, name, canonical_name, relationship, kind, frequency)
values
  ('c9380000-0000-0000-0000-000000000051', pg_temp.uid(5), 'Mom', 'mom', 'mother', 'person', 1),
  ('c9380000-0000-0000-0000-000000000052', pg_temp.uid(5), 'Stepmother', 'stepmother', 'stepmother', 'person', 1),
  ('c9380000-0000-0000-0000-000000000061', pg_temp.uid(6), 'Mom', 'mom', 'mother', 'person', 1),
  ('c9380000-0000-0000-0000-000000000062', pg_temp.uid(6), 'Stepmother', 'stepmother', 'stepmother', 'person', 1),
  ('c9380000-0000-0000-0000-000000000071', pg_temp.uid(7), 'Mom', 'mom', 'mother', 'person', 1),
  ('c9380000-0000-0000-0000-000000000072', pg_temp.uid(7), 'Stepmother', 'stepmother', 'stepmother', 'person', 1),
  ('c9380000-0000-0000-0000-000000000091', pg_temp.uid(9), 'Mom', 'mom', 'mother', 'person', 1),
  ('c9380000-0000-0000-0000-000000000161', pg_temp.uid(16), 'Mom', 'mom', 'mother', 'person', 1);

-- User 16 gets a split before the merge below.
select pg_temp.rp(16, 1, 'Mom', 'stepmother', 0.9);

set local request.headers = '{}';
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a9380000-0000-0000-0000-000000000005","role":"authenticated"}';
select public.merge_persons('c9380000-0000-0000-0000-000000000051', 'c9380000-0000-0000-0000-000000000052');
set local "request.jwt.claims" = '{"sub":"a9380000-0000-0000-0000-000000000006","role":"authenticated"}';
select public.merge_persons('c9380000-0000-0000-0000-000000000062', 'c9380000-0000-0000-0000-000000000061');
set local "request.jwt.claims" = '{"sub":"a9380000-0000-0000-0000-000000000007","role":"authenticated"}';
select * from public.rename_person('c9380000-0000-0000-0000-000000000072', 'Linda S');
set local "request.jwt.claims" = '{"sub":"a9380000-0000-0000-0000-000000000009","role":"authenticated"}';
select * from public.rename_person('c9380000-0000-0000-0000-000000000091', 'Margaret');
set local "request.jwt.claims" = '{"sub":"a9380000-0000-0000-0000-000000000016","role":"authenticated"}';
select public.merge_persons('c9380000-0000-0000-0000-000000000161',
  (select id from public.persons where user_id = 'a9380000-0000-0000-0000-000000000016' and canonical_name = 'stepmother'));
reset role;

-- ---- 35-37: user 5 merged Stepmother into Mom ----
select is(pg_temp.rp(5, 1, 'Mom', 'stepmother', 0.9), 'c9380000-0000-0000-0000-000000000051'::uuid,
  'after the user merged Stepmother into Mom, a stepmother mention folds into Mom');
select is(pg_temp.person_count(5) || '|' || pg_temp.guard_prompts(5), '1|0',
  'no Stepmother row reappears and no guard prompt is queued');
select is((select relationship from public.persons where id = 'c9380000-0000-0000-0000-000000000051'), 'mother',
  'a fold through the merged alias keeps the merged person''s relationship (no GOO-329 flip)');

-- ---- 38-41: user 6 merged Mom into Stepmother ----
select is(pg_temp.rp(6, 1, 'Stepmother', 'mother', 0.9), 'c9380000-0000-0000-0000-000000000062'::uuid,
  'after the user merged Mom into Stepmother, a mother mention named Stepmother folds');
select is(pg_temp.rp(6, 2, 'Mom', 'mother', 0.9), 'c9380000-0000-0000-0000-000000000062'::uuid,
  'and a mother mention named Mom folds through the alias');
select is(pg_temp.person_count(6) || '|' || pg_temp.guard_prompts(6), '1|0',
  'no Mother row is created and no guard prompt is queued');
select is((select relationship from public.persons where id = 'c9380000-0000-0000-0000-000000000062'), 'stepmother',
  'the merged person keeps the relationship merge_persons gave her');

-- ---- 42-43: user 7 renamed Stepmother to "Linda S"; the derived name finds her through the alias ----
select is(pg_temp.rp(7, 1, 'Mom', 'stepmother', 0.9), 'c9380000-0000-0000-0000-000000000072'::uuid,
  'a stepmother mention matched to Mom lands on the renamed split row (Linda S) via its alias');
select is(
  (select frequency from public.persons where id = 'c9380000-0000-0000-0000-000000000072')
    || '|' || pg_temp.person_count(7),
  '2|2',
  'Linda S is bumped and no new Stepmother row is created');

-- ---- 44-46: user 9 renamed Mom to "Margaret" (alias Mom): the guard keys on the mention ----
create temp table split9 as
select * from public.reconcile_person(pg_temp.uid(9), 'Mom', 'person', 'stepmother', null, 0.9, 0.9,
                                      pg_temp.eid(9, 1), 'my stepmom called', '{}');
select isnt((select person_id from split9), 'c9380000-0000-0000-0000-000000000091'::uuid,
  'a stepmother mention named "Mom" does not fold into the renamed mother, Margaret');
select is(
  (select relationship || '|' || frequency from public.persons where id = 'c9380000-0000-0000-0000-000000000091'),
  'mother|1',
  'Margaret keeps relationship mother and frequency 1');
select is(
  (select count(*) || '|' || max(payload ->> 'suggestedName') from public.prompts
    where user_id = pg_temp.uid(9) and payload ->> 'source' = 'relationship_guard'),
  '1|Margaret',
  'one guard prompt, suggesting the current name Margaret');

-- =================================================================================================
-- Users 8 and 10-17: label variants, class lookups, corrupted labels, kinds, merges, compounds.
-- =================================================================================================

-- ---- 47-48: user 8, label variants are one split row ----
select pg_temp.rp(8, 0, 'Mom', 'mother', 0.9);
select pg_temp.rp(8, 1, 'Mom', 'stepmom', 0.9);
select pg_temp.rp(8, 2, 'Mom', 'step-mother', 0.9);
select pg_temp.rp(8, 3, 'Mom', 'my stepmother', 0.9);
select is(
  (select count(*) || '|' || max(name) || '|' || max(frequency) from public.persons
    where user_id = pg_temp.uid(8) and kind = 'person'
      and public.relationship_class(relationship) = 'stepmother'),
  '1|Stepmother|3',
  'stepmom, step-mother and my stepmother land on one Stepmother row, at frequency 3');
select is(pg_temp.person_count(8) || '|' || pg_temp.guard_prompts(8), '2|1',
  'two people and one guard prompt, not one per label variant');

-- ---- 49-51: user 10, an existing named holder of the class is reused ----
select pg_temp.rp(10, 0, 'Mom', 'mother', 0.9);
select pg_temp.rp(10, 0, 'Carol', 'stepmother', 0.9);
select is(pg_temp.rp(10, 1, 'Mom', 'stepmother', 0.9), pg_temp.pid(10, 'carol'),
  'a stepmother mention matched to Mom lands on Carol, the user''s one stepmother');
select is(
  (select frequency from public.persons where id = pg_temp.pid(10, 'carol')) || '|'
    || (select relationship || '|' || frequency from public.persons where id = pg_temp.pid(10, 'mom')),
  '2|mother|1',
  'Carol is bumped and Mom is untouched');
select is(pg_temp.person_count(10) || '|' || pg_temp.guard_prompts(10), '2|0',
  'no Stepmother row and no prompt: Carol and Mom were already two people');

-- ---- 52-53: user 11, a mother mention matched to Dad lands on Mom ----
select pg_temp.rp(11, 0, 'Mom', 'mother', 0.9);
select pg_temp.rp(11, 0, 'Dad', 'father', 0.9);
select is(pg_temp.rp(11, 1, 'Dad', 'mother', 0.9), pg_temp.pid(11, 'mom'),
  'a mother mention returned as "Dad" lands on Mom by class');
select is(
  (select relationship || '|' || frequency from public.persons where id = pg_temp.pid(11, 'dad'))
    || '|' || pg_temp.person_count(11) || '|' || pg_temp.guard_prompts(11),
  'father|1|2|0',
  'Dad is untouched, no Mother row, no prompt');

-- ---- 54-55: user 12, a stored label GOO-329 already corrupted does not cause a split ----
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
values (pg_temp.uid(12), 'Mom', 'mom', 'stepmother', 'person', 1);
select is(pg_temp.rp(12, 1, 'Mom', 'mother', 0.9), pg_temp.pid(12, 'mom'),
  'a mother mention against Mom stored as stepmother folds: the name agrees with it');
select is(pg_temp.person_count(12) || '|' || pg_temp.guard_prompts(12), '1|0',
  'no Mother row and no prompt');

-- ---- 56-57: user 13, two mentions in one entry ----
select pg_temp.rp(13, 0, 'Mom', 'mother', 0.9);
select pg_temp.rp(13, 1, 'Mom', 'mother', 0.9);
select pg_temp.rp(13, 1, 'Mom', 'stepmother', 0.9);
select is(
  (select array_agg(ep.name order by ep.name) from public.entry_persons ep where ep.entry_id = pg_temp.eid(13, 1)),
  array['Mom', 'Stepmother'],
  'one entry mentioning Mom and a stepmother links both people');
select is((select frequency from public.persons where id = pg_temp.pid(13, 'mom')), 2,
  'Mom is bumped once, for her own mention');

-- ---- 58-59: user 14, a low kind confidence still splits ----
select pg_temp.rp(14, 0, 'Mom', 'mother', 0.9);
select isnt(
  (select person_id from public.reconcile_person(pg_temp.uid(14), 'Mom', 'person', 'stepmother', null, 0.5, 0.9,
                                                 pg_temp.eid(14, 1), 'synthetic context', '{}')),
  pg_temp.pid(14, 'mom'),
  'a stepmother mention with kind confidence 0.5 still splits');
select is((select relationship || '|' || frequency from public.persons where id = pg_temp.pid(14, 'mom')), 'mother|1',
  'and Mom is never overwritten to stepmother');

-- ---- 60-61: user 15, the guard is for person detections only ----
select pg_temp.rp(15, 0, 'Mom', 'mother', 0.9);
select is(
  (select person_id from public.reconcile_person(pg_temp.uid(15), 'Mom', 'pet', 'stepmother', null, 0.9, 0.9,
                                                 pg_temp.eid(15, 1), 'synthetic context', '{}')),
  (select id from public.persons where user_id = pg_temp.uid(15) and canonical_name = 'mom'),
  'a pet detection named Mom behaves as before (it retypes Mom)');
select is(
  (select count(*) from public.persons where user_id = pg_temp.uid(15) and canonical_name = 'stepmother')
    || '|' || pg_temp.guard_prompts(15),
  '0|0',
  'no Stepmother row and no guard prompt for a non-person detection');

-- ---- 62-64: user 16 merged the split back into Mom ----
-- merge_persons deletes the secondary but does not touch prompts (soft references, no FK), so the
-- guard prompt now names a missing person. The app hides such a prompt (selectMergeCandidates
-- needs both targets), and detect-person-duplicates deletes it on its next run (worker tests).
select is(
  (select count(*) from public.prompts q
    where q.user_id = pg_temp.uid(16) and q.payload ->> 'source' = 'relationship_guard'
      and not exists (select 1 from public.persons p where p.id = q.target_id_2)),
  1::bigint,
  'after the merge the guard prompt references a missing person (worker cleanup removes it)');
select is(pg_temp.rp(16, 2, 'Mom', 'stepmother', 0.9), 'c9380000-0000-0000-0000-000000000161'::uuid,
  'after merging the split into Mom, a stepmother mention folds into Mom');
select is(pg_temp.person_count(16) || '|' || pg_temp.guard_prompts(16), '1|1',
  'no row reappears and no second prompt is queued');

-- ---- 65-66: user 17, a leftover possessive compound splits under a sentence-cased name ----
select pg_temp.rp(17, 0, 'Mom', 'mother', 0.9);
select isnt(pg_temp.rp(17, 1, 'Mom', 'my boss''s wife', 0.9), pg_temp.pid(17, 'mom'),
  'a "my boss''s wife" mention returned as Mom splits');
select is(
  (select name || '|' || frequency from public.persons
    where user_id = pg_temp.uid(17) and id <> pg_temp.pid(17, 'mom'))
    || '|' || (select relationship from public.persons where id = pg_temp.pid(17, 'mom')),
  'Boss''s wife|1|mother',
  'the split row is named "Boss''s wife" and Mom stays a mother');

-- =================================================================================================
-- Users 18-30: review round (generic step/in-law labels, generic or unmapped stored labels, the
-- class-holder step, user-side wording, compound synonyms, and the three surviving mutations).
-- =================================================================================================

-- ---- 67-69: user 18, a step or in-law person mentioned with the generic label folds ----
select pg_temp.rp(18, 0, 'Stepmom', 'stepmother', 0.9);
select pg_temp.rp(18, 0, 'Sister-in-law', 'sister-in-law', 0.9);
select is(pg_temp.rp(18, 1, 'Stepmom', 'parent', 0.9), pg_temp.pidn(18, 'Stepmom'),
  'Stepmom mentioned with the generic label parent folds');
select is(pg_temp.rp(18, 1, 'Sister-in-law', 'in-law', 0.9), pg_temp.pidn(18, 'Sister-in-law'),
  'Sister-in-law mentioned with the generic label in-law folds');
select is(pg_temp.person_count(18) || '|' || pg_temp.guard_prompts(18), '2|0',
  'no Parent or Parent-in-law row and no guard prompt');

-- ---- 70-72: user 19, a generic stored label does not switch the guard off ----
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
values (pg_temp.uid(19), 'Dad', 'dad', 'parent', 'person', 1);
select isnt(pg_temp.rp(19, 1, 'Dad', 'mother', 0.9), pg_temp.pid(19, 'dad'),
  'Dad stored as parent, mentioned as "Dad" with mother, does not fold into Dad');
select is((select relationship || '|' || frequency from public.persons where id = pg_temp.pid(19, 'dad')), 'parent|1',
  'Dad is never relabelled mother');
select is(pg_temp.guard_prompts(19), 1::bigint,
  'a generic stored label is no class-holder signal: the split asks rather than moving the mention silently');

-- ---- 73-74: user 20, an unmapped stored label does not switch the guard off ----
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
values (pg_temp.uid(20), 'Mom', 'mom', 'mother (deceased)', 'person', 1);
select isnt(pg_temp.rp(20, 1, 'Mom', 'stepmother', 0.9), pg_temp.pid(20, 'mom'),
  'Mom stored as "mother (deceased)" mentioned with stepmother splits');
select is((select relationship || '|' || frequency from public.persons where id = pg_temp.pid(20, 'mom')),
  'mother (deceased)|1', 'and Mom keeps her label');

-- ---- 75-77: user 21, GOO-329 rewriting Mom to an unmapped label cannot open the door later ----
select pg_temp.rp(21, 0, 'Mom', 'mother', 0.9);
select is(pg_temp.rp(21, 1, 'Mom', 'biological mother', 0.9), pg_temp.pid(21, 'mom'),
  'a genuine repeat with an unmapped label folds');
select isnt(pg_temp.rp(21, 2, 'Mom', 'stepmother', 0.9), pg_temp.pid(21, 'mom'),
  'a later stepmother mention still splits');
select is(
  (select (relationship <> 'stepmother')::text || '|' || frequency from public.persons where id = pg_temp.pid(21, 'mom'))
    || '|' || pg_temp.guard_prompts(21),
  'true|2|1', 'Mom is not relabelled stepmother, stays at 2, and one prompt is queued');

-- ---- 78-82: user 22, ambiguous nicknames are not relationship names ----
select pg_temp.rp(22, 0, 'Bro', null, 0);
select pg_temp.rp(22, 0, 'Sam', 'friend', 0.9);
select is(pg_temp.rp(22, 1, 'Bro', 'friend', 0.9), pg_temp.pidn(22, 'Bro'), '"Bro" mentioned as a friend stays Bro');
select is(pg_temp.rp(22, 2, 'Bro', 'friend', 0.9), pg_temp.pidn(22, 'Bro'), 'and again');
select is(
  (select frequency from public.persons where id = pg_temp.pidn(22, 'Bro')) || '|'
    || (select frequency from public.persons where id = pg_temp.pidn(22, 'Sam')) || '|' || pg_temp.guard_prompts(22),
  '3|1|0', 'Bro is at 3, Sam is untouched, and no prompt');
select pg_temp.rp(22, 0, 'Pop', null, 0);
select pg_temp.rp(22, 0, 'Joe', 'grandfather', 0.9);
select is(pg_temp.rp(22, 1, 'Pop', 'grandfather', 0.9), pg_temp.pidn(22, 'Pop'),
  '"Pop" mentioned as a grandfather stays Pop');
select is((select frequency from public.persons where id = pg_temp.pidn(22, 'Joe')), 1,
  'Joe, the user''s labelled grandfather, is untouched');

-- ---- 83-85: user 23, a split decided by the name alone never moves the mention onto a holder ----
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
values (pg_temp.uid(23), 'Mum', 'mum', null, 'person', 1);
select pg_temp.rp(23, 0, 'Carol', 'stepmother', 0.9);
create temp table split23 as select pg_temp.rp(23, 1, 'Mum', 'stepmother', 0.9) as id;
select ok((select id from split23) not in (pg_temp.pidn(23, 'Carol'), pg_temp.pidn(23, 'Mum')),
  'an unlabelled Mum mentioned with stepmother lands on neither Mum nor Carol');
select is((select frequency from public.persons where id = pg_temp.pidn(23, 'Carol')), 1, 'Carol is untouched');
select is(pg_temp.guard_prompts(23), 1::bigint, 'and the split is asked about');

-- ---- 86-88: user 24, user-side wording is not a compound ----
select pg_temp.rp(24, 0, 'Mom', 'mother', 0.9);
select is(pg_temp.rp(24, 1, 'Mom', 'the user''s mother', 0.9), pg_temp.pid(24, 'mom'),
  '"the user''s mother" folds into Mom');
select is(pg_temp.rp(24, 2, 'Mom', 'mother of the speaker', 0.9), pg_temp.pid(24, 'mom'),
  '"mother of the speaker" folds into Mom');
select is(pg_temp.person_count(24) || '|' || pg_temp.guard_prompts(24), '1|0', 'no split row and no prompt');

-- ---- 89-90: user 25, a compound and its classed synonyms are one split row and one prompt ----
select pg_temp.rp(25, 0, 'Mom', 'mother', 0.9);
select pg_temp.rp(25, 1, 'Mom', 'wife''s mother', 0.9);
select pg_temp.rp(25, 2, 'Mom', 'mother-in-law', 0.9);
select pg_temp.rp(25, 3, 'Mom', 'mother of my wife', 0.9);
select is(
  (select count(*) || '|' || max(name) || '|' || max(frequency) from public.persons
    where user_id = pg_temp.uid(25) and id <> pg_temp.pid(25, 'mom')),
  '1|Mother-in-law|3', 'three spellings of a mother-in-law land on one Mother-in-law row');
select is(pg_temp.guard_prompts(25), 1::bigint, 'and queue one prompt');

-- ---- 91-92: user 26, a stored label that agrees with the incoming one folds (M1) ----
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
values (pg_temp.uid(26), 'Mom', 'mom', 'stepmother', 'person', 1);
select is(pg_temp.rp(26, 1, 'Mom', 'stepmother', 0.9), pg_temp.pid(26, 'mom'),
  'Mom stored as stepmother, mentioned with stepmother, folds (the user''s "Mom" is her stepmother)');
select is(pg_temp.person_count(26) || '|' || pg_temp.guard_prompts(26), '1|0', 'no split row and no prompt');

-- ---- 93-95: user 27, two holders of the class: neither is picked (M2) ----
select pg_temp.rp(27, 0, 'Mom', 'mother', 0.9);
select pg_temp.rp(27, 0, 'Carol', 'stepmother', 0.9);
select pg_temp.rp(27, 0, 'Dana', 'stepmother', 0.9);
-- Recorded first: a stable lookup in the same statement would not see the row the call inserts.
create temp table split27 as select pg_temp.rp(27, 1, 'Mom', 'stepmother', 0.9) as id;
select is((select id from split27), pg_temp.pid(27, 'stepmother'),
  'with two stepmothers on the roster the mention goes to the Stepmother row');
select is(
  (select string_agg(name || ':' || frequency, ',' order by name) from public.persons
    where user_id = pg_temp.uid(27) and name in ('Carol', 'Dana', 'Mom')),
  'Carol:1,Dana:1,Mom:1', 'Carol, Dana and Mom are untouched');
select is(pg_temp.guard_prompts(27), 1::bigint, 'and the split is asked about');

-- ---- 96-98: user 28, a renamed split row is found by its alias, ahead of the class holders (M9) ----
select pg_temp.rp(28, 0, 'Mom', 'mother', 0.9);
select pg_temp.rp(28, 1, 'Mom', 'stepmother', 0.9);
set local request.headers = '{}';
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a9380000-0000-0000-0000-000000000028","role":"authenticated"}';
select * from public.rename_person(
  (select id from public.persons where user_id = 'a9380000-0000-0000-0000-000000000028' and canonical_name = 'stepmother'),
  'Linda S');
reset role;
select pg_temp.rp(28, 0, 'Carol', 'stepmother', 0.9);
select is(pg_temp.rp(28, 2, 'Mom', 'stepmother', 0.9), pg_temp.pidn(28, 'Linda S'),
  'a stepmother mention matched to Mom lands on the split row the user renamed Linda S');
select is(
  (select frequency from public.persons where id = pg_temp.pidn(28, 'Linda S')) || '|' || pg_temp.person_count(28),
  '2|3', 'Linda S is bumped and no new Stepmother row appears');
select is(pg_temp.guard_prompts(28), 1::bigint, 'no second prompt');

-- ---- 99-100: user 29, a fold held by a merged alias still fills an empty label ----
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency, name_aliases)
values (pg_temp.uid(29), 'Mum', 'mum', null, 'person', 1, array['Stepmother']);
select is(pg_temp.rp(29, 1, 'Mum', 'stepmother', 0.9), pg_temp.pidn(29, 'Mum'),
  'Mum, who absorbed a Stepmother, takes a stepmother mention');
select is(
  (select relationship from public.persons where id = pg_temp.pidn(29, 'Mum')) || '|' || pg_temp.person_count(29),
  'stepmother|1', 'and her empty label is filled');

-- ---- 101-102: user 30, an existing duplicate-stage prompt for the pair is not repeated ----
select pg_temp.rp(30, 0, 'Mom', 'mother', 0.9);
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
values (pg_temp.uid(30), 'Stepmother', 'stepmother', 'stepmother', 'person', 1);
insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority, status)
values (pg_temp.uid(30), 'disambiguate', 'synthetic', 'person', pg_temp.pid(30, 'stepmother'), pg_temp.pid(30, 'mom'),
        '{"confidence": 0.8}'::jsonb, 4, 'open');
select pg_temp.rp(30, 1, 'Mom', 'stepmother', 0.9);
select is(
  (select count(*) from public.prompts where user_id = pg_temp.uid(30) and type = 'disambiguate' and target_kind = 'person'),
  1::bigint, 'an open duplicate-stage prompt for the pair, in either order, is not repeated');
update public.prompts set status = 'dismissed' where user_id = pg_temp.uid(30);
select pg_temp.rp(30, 2, 'Mom', 'stepmother', 0.9);
select is(
  (select count(*) from public.prompts where user_id = pg_temp.uid(30) and type = 'disambiguate' and target_kind = 'person'),
  1::bigint, 'nor is one the user dismissed');

-- ---- 103: user 31, an unlabelled in-law target names its relationship with a hyphen ----
-- The target has no stored relationship, so the prompt's reason falls back to the class its name
-- implies; it reads as a relationship ("mother-in-law"), the way relationship_display writes it.
insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
values (pg_temp.uid(31), 'Mother-in-law', public.canonicalize_part_name('Mother-in-law'), null, 'person', 1);
select pg_temp.rp(31, 1, 'Mother-in-law', 'mother', 0.9);
select is(
  (select payload ->> 'reason' from public.prompts
    where user_id = pg_temp.uid(31) and payload ->> 'source' = 'relationship_guard'),
  'Recorded separately: relationship mother differs from mother-in-law.',
  'the fallback relationship in the reason is hyphenated like the split row''s name');

select * from finish();
rollback;
