-- GOO-1040 ninth review (PR1 second pass, L5): a settled prompt a live entry answered.
--
-- On the delete itself the scrub neutralizes the account's settled enrich and gap_fill prompts
-- (suggest-prompts wrote them from summaries the entry may have fed), and the settled rename and
-- disambiguate prompts that name a part it scrubbed or are keyed to it. A prompt another entry
-- answered is that entry's context: analyze and reanalyze read its text through entries.prompt_id
-- (loadPromptContext), so clearing it told the model "This question was cleared" about an entry
-- the user kept. Now a prompt a live entry points at keeps its text and payload; one keyed to the
-- deleted entry still loses that key. The re-read inside the delete spares the same prompts, and
-- verify_entry_deleted still answers 'deleted'.
-- Tenth pass: a live rename or disambiguate prompt keeps only its text (and the sealed copy of it);
-- its reason and suggestedName are model text that X's own detect run may have written, and
-- analyze reads only text, target_kind and target_id (loadPromptContext). And the prompt X itself
-- points at through entries.prompt_id is not "another entry's": it is cleared like any other.
-- All names and text are synthetic.
begin;
select plan(16);
-- begin_entry_delete holds no client grant until PR3 (decision 032, rollout); delete_entry_test.sql
-- pins that. This file drives begin as the app will, so it grants it here; the grant rolls back.
grant execute on function public.begin_entry_delete(uuid) to authenticated;

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('0a104b00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo1040r8-wren@test.dev', now(), now(), false);
insert into public.profiles (user_id, subscription_status, trial_entries_used)
values ('0a104b00-0000-0000-0000-0000000000a1', 'active', 5);

-- X (e01) is deleted. Y (e02), Z (e03), V (e04) and W (e05) stay, each answering one prompt.
insert into public.entries (id, user_id, transcript, status, source, trial_counted_at, created_at)
values ('0a104b00-0000-0000-0000-000000000e01', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic take x',
        'enriched', 'take', now(), now() - interval '5 days'),
       ('0a104b00-0000-0000-0000-000000000e02', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic take y',
        'enriched', 'take', now(), now() - interval '4 days'),
       ('0a104b00-0000-0000-0000-000000000e03', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic take z',
        'enriched', 'take', now(), now() - interval '3 days'),
       ('0a104b00-0000-0000-0000-000000000e04', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic take v',
        'enriched', 'take', now(), now() - interval '2 days'),
       ('0a104b00-0000-0000-0000-000000000e05', '0a104b00-0000-0000-0000-0000000000a1', 'synthetic take w',
        'enriched', 'take', now(), now() - interval '1 day');
insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
select id, user_id, 'enriched', 'done', 1 from public.entries
 where user_id = '0a104b00-0000-0000-0000-0000000000a1';

-- The Drafter (b1) is X's and Y's; the delete scrubs it and it stays.
insert into public.parts (id, user_id, name, canonical_name, role_category, description, description_set_by, summary)
values ('0a104b00-0000-0000-0000-0000000000b1', '0a104b00-0000-0000-0000-0000000000a1', 'The Drafter', 'the drafter',
        'MANAGER', 'drafter text', 'model', 'drafter summary from x and y'),
       ('0a104b00-0000-0000-0000-0000000000b2', '0a104b00-0000-0000-0000-0000000000a1', 'The Porter', 'the porter',
        'PROTECTOR', null, 'model', 'porter summary from w');
insert into public.entry_parts (entry_id, user_id, part_id, name, quote)
values ('0a104b00-0000-0000-0000-000000000e01', '0a104b00-0000-0000-0000-0000000000a1',
        '0a104b00-0000-0000-0000-0000000000b1', 'The Drafter', 'a drafter quote from x'),
       ('0a104b00-0000-0000-0000-000000000e02', '0a104b00-0000-0000-0000-0000000000a1',
        '0a104b00-0000-0000-0000-0000000000b1', 'The Drafter', 'a drafter quote from y');

-- q1 enrich, answered by Y.  q2 gap_fill on the Drafter, answered by Z.  q3 enrich, dismissed,
-- answered by nobody (the control).  r1 rename of the Drafter, answered by V (an older bundle
-- offered rename prompts for recording; submit_entry takes any open prompt of the caller's).
-- r2 rename of the Porter keyed to X, answered by W.  r3 rename of the Drafter, answered by
-- nobody (the control). r4 rename of the Drafter, answered by X itself (entries.prompt_id).
insert into public.prompts (id, user_id, type, text, target_kind, target_id, payload, status, priority, answered_entry_id)
values
  ('0a104b00-0000-0000-0000-0000000000c1', '0a104b00-0000-0000-0000-0000000000a1', 'enrich',
   'What made the quiet morning feel different?', null, null, '{"source":"model"}', 'answered', 3,
   '0a104b00-0000-0000-0000-000000000e02'),
  ('0a104b00-0000-0000-0000-0000000000c2', '0a104b00-0000-0000-0000-0000000000a1', 'gap_fill',
   'When does the Drafter step in?', 'part', '0a104b00-0000-0000-0000-0000000000b1', '{"source":"model"}',
   'answered', 3, '0a104b00-0000-0000-0000-000000000e03'),
  ('0a104b00-0000-0000-0000-0000000000c3', '0a104b00-0000-0000-0000-0000000000a1', 'enrich',
   'How did the long walk land?', null, null, '{"source":"model"}', 'dismissed', 3, null),
  ('0a104b00-0000-0000-0000-0000000000d1', '0a104b00-0000-0000-0000-0000000000a1', 'rename',
   'Your part "The Drafter" could use a clearer name. Does "The Editor" fit?', 'part',
   '0a104b00-0000-0000-0000-0000000000b1', '{"suggestedName":"The Editor","reason":"it rewrites"}',
   'answered', 4, '0a104b00-0000-0000-0000-000000000e04'),
  ('0a104b00-0000-0000-0000-0000000000d2', '0a104b00-0000-0000-0000-0000000000a1', 'rename',
   'Your part "The Porter" could use a clearer name. Does "The Carrier" fit?', 'part',
   '0a104b00-0000-0000-0000-0000000000b2',
   '{"suggestedName":"The Carrier","reason":"it carries","entryId":"0a104b00-0000-0000-0000-000000000e01"}',
   'answered', 4, '0a104b00-0000-0000-0000-000000000e05'),
  ('0a104b00-0000-0000-0000-0000000000d3', '0a104b00-0000-0000-0000-0000000000a1', 'rename',
   'Your part "The Drafter" could use a clearer name. Does "The Scribe" fit?', 'part',
   '0a104b00-0000-0000-0000-0000000000b1', '{"suggestedName":"The Scribe","reason":"it writes"}',
   'dismissed', 4, null),
  ('0a104b00-0000-0000-0000-0000000000d4', '0a104b00-0000-0000-0000-0000000000a1', 'rename',
   'Your part "The Drafter" could use a clearer name. Does "The Copyist" fit?', 'part',
   '0a104b00-0000-0000-0000-0000000000b1', '{"suggestedName":"The Copyist","reason":"it copies"}',
   'answered', 4, '0a104b00-0000-0000-0000-000000000e01');
update public.entries e
   set prompt_id = v.prompt_id
  from (values ('0a104b00-0000-0000-0000-000000000e01'::uuid, '0a104b00-0000-0000-0000-0000000000d4'::uuid),
               ('0a104b00-0000-0000-0000-000000000e02', '0a104b00-0000-0000-0000-0000000000c1'),
               ('0a104b00-0000-0000-0000-000000000e03', '0a104b00-0000-0000-0000-0000000000c2'),
               ('0a104b00-0000-0000-0000-000000000e04', '0a104b00-0000-0000-0000-0000000000d1'),
               ('0a104b00-0000-0000-0000-000000000e05', '0a104b00-0000-0000-0000-0000000000d2')) v(entry_id, prompt_id)
 where e.id = v.entry_id;

set local storage.allow_delete_query = 'true';
create temporary table _ans (step text primary key, r jsonb) on commit drop;
grant all on _ans to authenticated;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0a104b00-0000-0000-0000-0000000000a1","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"0a104b00-0000-0000-0000-0000000000a1"}';
insert into _ans values ('x_begin', public.begin_entry_delete('0a104b00-0000-0000-0000-000000000e01'));
insert into _ans values ('x_deleted', public.delete_entry('0a104b00-0000-0000-0000-000000000e01'));
insert into _ans values ('x_verify', public.verify_entry_deleted('0a104b00-0000-0000-0000-000000000e01'));
reset role;

select is((select r ->> 'outcome' from _ans where step = 'x_deleted'), 'deleted', 'X deletes');
select is((select r ->> 'outcome' from _ans where step = 'x_verify'), 'deleted',
  'verify_entry_deleted still answers deleted');

-- Enrich and gap_fill.
select is((select text || '|' || coalesce(payload::text, '<null>') from public.prompts
            where id = '0a104b00-0000-0000-0000-0000000000c1'),
  'What made the quiet morning feel different?|{"source": "model"}',
  'the enrich prompt live Y answered keeps its text and payload');
select is((select text || '|' || coalesce(payload::text, '<null>') from public.prompts
            where id = '0a104b00-0000-0000-0000-0000000000c2'),
  'When does the Drafter step in?|{"source": "model"}',
  'the gap_fill prompt live Z answered keeps its text and payload');
select is((select text || '|' || coalesce(payload::text, '<null>') from public.prompts
            where id = '0a104b00-0000-0000-0000-0000000000c3'),
  private.entry_delete_cleared_prompt_text() || '|<null>',
  'a settled enrich prompt no live entry answered is still neutralized');

-- Rename and disambiguate.
select is((select text || '|' || payload::text from public.prompts
            where id = '0a104b00-0000-0000-0000-0000000000d1'),
  'Your part "The Drafter" could use a clearer name. Does "The Editor" fit?|{}',
  'the rename prompt on a scrubbed part that live V answered keeps its text, not its reason or suggestedName');
select is((select text || '|' || payload::text from public.prompts
            where id = '0a104b00-0000-0000-0000-0000000000d2'),
  'Your part "The Porter" could use a clearer name. Does "The Carrier" fit?|{}',
  'the rename prompt keyed to X that live W answered keeps its text, not the reason X''s detect run wrote');
select ok((select not (payload ? 'entryId') from public.prompts where id = '0a104b00-0000-0000-0000-0000000000d2'),
  'and loses its key to X');
select is((select text || '|' || (payload ?| array['reason', 'suggestedName'])::text from public.prompts
            where id = '0a104b00-0000-0000-0000-0000000000d3'),
  private.entry_delete_cleared_prompt_text() || '|false',
  'a settled rename prompt on a scrubbed part that no live entry answered is still cleared');
select is((select text || '|' || (payload ?| array['reason', 'suggestedName'])::text from public.prompts
            where id = '0a104b00-0000-0000-0000-0000000000d4'),
  private.entry_delete_cleared_prompt_text() || '|false',
  'the settled rename prompt X itself answered is cleared: X is not another entry');
select is((select string_agg(prompt_id::text, ',' order by id) from public.entries
            where user_id = '0a104b00-0000-0000-0000-0000000000a1'),
  '0a104b00-0000-0000-0000-0000000000c1,0a104b00-0000-0000-0000-0000000000c2,'
  || '0a104b00-0000-0000-0000-0000000000d1,0a104b00-0000-0000-0000-0000000000d2',
  'the live entries still point at their prompts');

-- The re-read inside the delete (scrubbed parts given) spares the same prompts: q1, q2, d1 and d2
-- hold text and are not residue; put text back on the controls and each one is.
select ok(not (private.entry_delete_residue('0a104b00-0000-0000-0000-0000000000a1', '0a104b00-0000-0000-0000-000000000e01',
              null, array['0a104b00-0000-0000-0000-0000000000b1']::uuid[], '{}', '{}') ? 'prompts'),
  'the re-read counts no prompt a live entry answered');
-- A live answer's reason is residue all the same: it keeps only its text.
update public.prompts set payload = '{"reason":"it rewrites"}' where id = '0a104b00-0000-0000-0000-0000000000d1';
select is(private.entry_delete_residue('0a104b00-0000-0000-0000-0000000000a1', '0a104b00-0000-0000-0000-000000000e01',
            null, array['0a104b00-0000-0000-0000-0000000000b1']::uuid[], '{}', '{}') -> 'prompts',
  '1'::jsonb, 'the re-read counts the reason left on a rename prompt a live entry answered');
update public.prompts set payload = '{}' where id = '0a104b00-0000-0000-0000-0000000000d1';
update public.prompts set text = 'How did the long walk land?' where id = '0a104b00-0000-0000-0000-0000000000c3';
select is(private.entry_delete_residue('0a104b00-0000-0000-0000-0000000000a1', '0a104b00-0000-0000-0000-000000000e01',
            null, array['0a104b00-0000-0000-0000-0000000000b1']::uuid[], '{}', '{}') -> 'prompts',
  '1'::jsonb, 'the re-read still counts a settled enrich prompt no live entry answered');
update public.prompts set payload = '{"reason":"it writes"}' where id = '0a104b00-0000-0000-0000-0000000000d3';
select is(private.entry_delete_residue('0a104b00-0000-0000-0000-0000000000a1', '0a104b00-0000-0000-0000-000000000e01',
            null, array['0a104b00-0000-0000-0000-0000000000b1']::uuid[], '{}', '{}') -> 'prompts',
  '2'::jsonb, 'and a settled rename prompt on a scrubbed part no live entry answered');
-- Unlinked, Y's prompt is residue again: the exemption follows entries.prompt_id.
update public.entries set prompt_id = null where id = '0a104b00-0000-0000-0000-000000000e02';
select is(private.entry_delete_residue('0a104b00-0000-0000-0000-0000000000a1', '0a104b00-0000-0000-0000-000000000e01',
            null, array['0a104b00-0000-0000-0000-0000000000b1']::uuid[], '{}', '{}') -> 'prompts',
  '3'::jsonb, 'a prompt no entry points at any more is residue again');

select * from finish();
rollback;
