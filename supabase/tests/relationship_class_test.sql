-- GOO-938: relationship_class(text) normalises a free-text persons.relationship label to a coarse
-- class, and relationships_conflict(a, b) says whether two labels name clearly different
-- relationships. reconcile_person uses them to refuse folding a relationship-only mention
-- ("my stepmom") into a person named by a different relationship ("Mom", mother).
--
-- relationship_display(label) names the split row from the label's class, never from the raw label,
-- so "stepmom", "step-mother" and "my stepmother" land on one "Stepmother" row.
--
-- An unmapped label returns null and never conflicts: the guard only fires on a clear difference.
-- Common possessive compounds map to their class ("wife's mother" and "mother of my wife" ->
-- mother_in_law, "dad's wife" -> stepmother), so they land on the same row as the plain label. A
-- leftover compound ("boss's wife") has no class but conflicts with any classed label: it names a
-- third person. A label written from the user's side ("the user's mother", "mother of the speaker")
-- is not a compound: it classifies as the relationship it names.
-- Nicknames that are as often a friend's or a stranger's ("bro", "pop", "kid", "sis") are unmapped.
-- Labels under 6 are the prod vocabulary (aggregate read, 2026-10-02); the rest are the issue's cases.
begin;
select plan(18);

-- ---- 1-4: spelling variants collapse to one class ----
select is(
  (select array_agg(public.relationship_class(x) order by o)
     from unnest(array['mom', 'Mom', 'mum', 'mama', 'mother', 'my mother', ' Mother ']) with ordinality t(x, o)),
  array['mother', 'mother', 'mother', 'mother', 'mother', 'mother', 'mother'],
  'mother variants, case, a leading possessive and whitespace all map to mother');

select is(
  (select array_agg(public.relationship_class(x) order by o)
     from unnest(array['stepmom', 'step-mom', 'step mom', 'stepmother', 'step-mother', 'stepmum']) with ordinality t(x, o)),
  array['stepmother', 'stepmother', 'stepmother', 'stepmother', 'stepmother', 'stepmother'],
  'stepmother variants map to stepmother, not mother');

select is(
  (select array_agg(public.relationship_class(x) order by o)
     from unnest(array['dad', 'father', 'daddy', 'father-in-law', 'father in law']) with ordinality t(x, o)),
  array['father', 'father', 'father', 'father_in_law', 'father_in_law'],
  'father variants map to father; father-in-law is its own class');

select is(
  (select array_agg(public.relationship_class(x) order by o)
     from unnest(array['boss', 'manager', 'supervisor', 'my boss']) with ordinality t(x, o)),
  array['manager', 'manager', 'manager', 'manager'],
  'boss, manager and supervisor are one class');

-- ---- 5: the prod vocabulary that is mapped ----
select is(
  (select array_agg(public.relationship_class(x) order by o)
     from unnest(array['parent', 'sister', 'ex-partner', 'friend', 'coworker', 'colleague', 'therapist']) with ordinality t(x, o)),
  array['parent', 'sister', 'ex', 'friend', 'coworker', 'coworker', 'therapist'],
  'prod labels map to their classes');

-- ---- 6: unmapped labels (incl. prod's compound ones) return null ----
select is(
  (select array_agg(coalesce(public.relationship_class(x), '<null>') order by o)
     from unnest(array[null, '', 'dating app match / brief romantic interest', 'friend''s child',
                       'acquaintance', 'pet', 'romantic interest', 'business contact',
                       'romantic interest / ex']) with ordinality t(x, o)),
  array['<null>', '<null>', '<null>', '<null>', '<null>', '<null>', '<null>', '<null>', '<null>'],
  'null, empty and unmapped labels return null');

-- ---- 7-8: conflicts ----
select is(
  (select array_agg(public.relationships_conflict(a, b) order by o)
     from (values (1, 'mother', 'stepmother'), (2, 'father', 'father-in-law'), (3, 'parent', 'mother-in-law'),
                  (4, 'friend', 'sister'), (5, 'partner', 'mother'), (6, 'mother', 'mother-in-law'),
                  (7, 'stepmom', 'Mom')) v(o, a, b)),
  array[true, true, true, true, true, true, true],
  'clearly different relationships conflict, in either order');

select is(
  (select array_agg(public.relationships_conflict(a, b) order by o)
     from (values (1, 'mom', 'mother'), (2, 'boss', 'manager'), (3, 'parent', 'mother'),
                  (4, 'mother', 'parent'), (5, 'sibling', 'sister'), (6, 'girlfriend', 'wife'),
                  (7, null, 'mother'), (8, '', 'mother'), (9, 'business contact', 'mother'),
                  (10, 'mother', null), (11, 'friend', 'coworker'), (12, 'ex', 'partner'),
                  (13, 'boyfriend', 'ex-boyfriend'), (14, 'friend', 'colleague'), (15, 'coworker', 'boss')) v(o, a, b)),
  array[false, false, false, false, false, false, false, false, false, false, false, false, false, false, false],
  'variants, generic-vs-specific, overlapping (friend/coworker/boss) and temporal (partner/ex) labels, '
  'and missing or unmapped labels never conflict');

-- ---- 9-10: possessive compounds map to the in-law or step class they spell; leftovers conflict ----
-- Folding "my wife's mother" into Mom is the bug this guard exists for, and three spellings of one
-- mother-in-law must be one class so they land on one row with one prompt.
select is(
  (select array_agg(coalesce(public.relationship_class(x), '<null>') order by o)
     from unnest(array['wife''s mother', 'Husband’s father', 'my partner''s parents', 'dad''s wife',
                       'mom''s husband', 'mother of my wife', 'father of my husband', 'brother''s wife',
                       'mom’s boyfriend', 'friend''s child', 'my boss''s wife']) with ordinality t(x, o)),
  array['mother_in_law', 'father_in_law', 'parent_in_law', 'stepmother', 'stepfather', 'mother_in_law',
        'father_in_law', 'sister_in_law', '<null>', '<null>', '<null>'],
  'spouse''s parent, parent''s spouse and sibling''s spouse compounds map to a class; others stay unmapped');
select is(
  (select array_agg(public.relationships_conflict(a, b) order by o)
     from (values (1, 'mother', 'wife''s mother'), (2, 'mother', 'dad''s wife'), (3, 'father', 'mom’s boyfriend'),
                  (4, 'friend', 'friend''s child'), (5, 'wife''s mother', 'Mom'), (6, 'wife''s mother', 'business contact'),
                  (7, 'wife''s mother', null), (8, 'my boss''s wife', 'mother'), (9, 'dad''s wife', 'stepmother'),
                  (10, 'mother of my wife', 'MIL')) v(o, a, b)),
  array[true, true, true, true, true, false, false, true, false, false],
  'a leftover compound conflicts with any classed label; a mapped compound agrees with its own class');

-- ---- 11: labels that must stay unmapped (they fold, which is safe) ----
select is(
  (select array_agg(coalesce(public.relationship_class(x), '<null>') order by o)
     from unnest(array['half-sister', 'older sister', 'birth mother', 'mother figure', 'business partner',
                       'stepmother / mom', 'mamá']) with ordinality t(x, o)),
  array['<null>', '<null>', '<null>', '<null>', '<null>', '<null>', '<null>'],
  'half-siblings, qualified, figurative, business, combined and non-English labels stay unmapped');

-- ---- 12: the derived display name is fixed per class, so label variants land on one row ----
select is(
  (select array_agg(coalesce(public.relationship_display(x), '<null>') order by o)
     from unnest(array['stepmom', 'step-mother', 'my stepmother', 'father in law', 'FIL', 'Mum',
                       'my wife''s mother', 'Mother of my wife', 'my boss''s wife', 'Boss’s Wife',
                       'business contact', null]) with ordinality t(x, o)),
  array['Stepmother', 'Stepmother', 'Stepmother', 'Father-in-law', 'Father-in-law', 'Mother',
        'Mother-in-law', 'Mother-in-law', 'Boss''s wife', 'Boss''s wife', '<null>', '<null>'],
  'relationship_display maps every variant of a class to one name; a leftover compound is sentence-cased; unmapped is null');

-- ---- 13: ambiguous nicknames are unmapped (a "Bro" or "Pop" is as often a friend) ----
select is(
  (select array_agg(coalesce(public.relationship_class(x), '<null>') order by o)
     from unnest(array['bro', 'sis', 'pop', 'pops', 'pa', 'papa', 'ma', 'kid', 'nana']) with ordinality t(x, o)),
  array['<null>', '<null>', '<null>', '<null>', '<null>', '<null>', '<null>', '<null>', '<null>'],
  'ambiguous nickname keys are unmapped');

-- ---- 14: a label written from the user's side names the relationship, not a third person ----
select is(
  (select array_agg(coalesce(public.relationship_class(x), '<null>') order by o)
     from unnest(array['the user''s mother', 'User’s mom', 'mother of the speaker', 'the narrator''s stepmother',
                       'mother of the user', 'father of my user']) with ordinality t(x, o)),
  array['mother', 'mother', 'mother', 'stepmother', 'mother', 'father'],
  'user/speaker/narrator wording is stripped before classifying');

-- ---- 15: a step or in-law relationship against its generic does not conflict ----
select is(
  (select array_agg(public.relationships_conflict(a, b) order by o)
     from (values (1, 'stepmother', 'parent'), (2, 'stepdad', 'parent'), (3, 'stepparent', 'parent'),
                  (4, 'stepsister', 'sibling'), (5, 'stepbrother', 'sibling'), (6, 'stepdaughter', 'child'),
                  (7, 'stepson', 'child'), (8, 'sister-in-law', 'in-law'), (9, 'mother-in-law', 'in-law'),
                  (10, 'FIL', 'in-laws'), (11, 'brother in law', 'in law'), (12, 'the user''s mother', 'mother')) v(o, a, b)),
  array[false, false, false, false, false, false, false, false, false, false, false, false],
  'step relations fold into parent/sibling/child, and every in-law class into in-law');

-- ---- 16: the helpers resolve nothing through search_path ----
-- Evaluated under an empty search_path, asserted after it is restored (pgTAP itself needs it).
set local search_path = '';
create temp table empty_path_result as
select public.relationships_conflict('mother', 'stepmother') || '|' || public.relationship_display('stepmom')
       || '|' || public.relationship_class('mother of the user''s wife') || '|' || public.relationship_display('boss''s wife') as v;
reset search_path;
select is((select v from empty_path_result), 'true|Stepmother|mother_in_law|Boss''s wife',
  'the helpers work with an empty search_path');

-- ---- 17-18: shape: immutable, invoker, not client-callable ----
select is(
  (select array_agg(p.proname::text || ':' || p.provolatile::text || ':' || p.prosecdef::text order by p.proname)
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('relationship_class', 'relationship_display', 'relationship_normalize', 'relationships_conflict')),
  array['relationship_class:i:false', 'relationship_display:i:false', 'relationship_normalize:i:false',
        'relationships_conflict:i:false'],
  'the helpers are immutable and SECURITY INVOKER');

select is(
  (select array_agg(has_function_privilege(r, f, 'execute') order by r, f)
     from unnest(array['anon', 'authenticated']) r,
          unnest(array['public.relationship_class(text)', 'public.relationship_display(text)',
                       'public.relationship_normalize(text)', 'public.relationships_conflict(text,text)']) f),
  array[false, false, false, false, false, false, false, false],
  'no helper is executable by anon or authenticated');

select * from finish();
rollback;
