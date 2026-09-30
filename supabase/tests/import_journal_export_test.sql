-- Journal-history imports as their own provenance class (GOO-780, parent GOO-740; migration
-- 20260929000001). A journal export rides GOO-620's Day-Zero import lane unchanged: entries are
-- source = 'import', stamped trial_counted_at at admission, and never charged against the
-- five-entry trial (c_trial_limit) or held against a later take. What is new is the class:
-- entry_imports.source_kind = 'journal_export', which tells a journal's history apart, per entry,
-- from a lived take (source = 'take') and from the generic paste/Day-Zero seed ('text', 'file',
-- 'chatgpt'). Therapy transcripts (GOO-714) are not admitted by any class yet.
--
-- Called as postgres with request.jwt.claims set, as import_entries_test.sql does; the grant is
-- that file's concern.
--
-- Users: 01 jess (4 of 5 trial entries charged, imports a journal, then takes a fifth entry),
-- 02 kai (trial exhausted, expired subscription), 03 lou (a pasted-text import), 04 max (a
-- chat-export import), 05 ned (already holds a text import).
begin;
select plan(26);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
select ('a7800000-0000-0000-0000-0000000000' || lpad(n::text, 2, '0'))::uuid,
       '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       'goo780-' || n || '@test.dev', now(), now(), false
  from generate_series(1, 5) n;

insert into public.profiles (user_id, trial_entries_used, subscription_status)
values ('a7800000-0000-0000-0000-000000000001', 4, null),
       ('a7800000-0000-0000-0000-000000000002', 5, 'expired')
on conflict (user_id) do update
  set trial_entries_used  = excluded.trial_entries_used,
      subscription_status = excluded.subscription_status;

-- The worker's chargeTrialOnce (worker/src/db.ts), as import_entries_test.sql restates it.
create function pg_temp.charge_trial_once(p_entry_id uuid) returns boolean
language plpgsql as $fn$
declare
  v_owner uuid;
begin
  update public.entries
     set trial_counted_at = now()
   where id = p_entry_id and trial_counted_at is null
  returning user_id into v_owner;
  if v_owner is null then
    return false;
  end if;
  update public.profiles
     set trial_entries_used = trial_entries_used + 1, updated_at = now()
   where user_id = v_owner;
  return true;
end;
$fn$;

-- ---------------------------------------------------------------------------------------------
-- The class exists on the batch table, and nothing else was widened.
-- ---------------------------------------------------------------------------------------------
select lives_ok(
  $$ insert into public.entry_imports (user_id, source_kind, entry_count, client_key)
     values ('a7800000-0000-0000-0000-000000000005', 'journal_export', 1, 'goo780-direct') $$,
  'entry_imports accepts source_kind journal_export');
select throws_ok(
  $$ insert into public.entry_imports (user_id, source_kind, entry_count, client_key)
     values ('a7800000-0000-0000-0000-000000000005', 'diary', 1, 'goo780-bogus') $$,
  '23514', null, 'and still refuses a kind outside the known classes');
delete from public.entry_imports where client_key = 'goo780-direct';
select throws_ok(
  $$ insert into public.entries (user_id, transcript, source)
     values ('a7800000-0000-0000-0000-000000000005', 'x', 'journal_export') $$,
  '23514', null,
  'entries.source stays take or import: the class lives on the batch, and the worker lane is unchanged');

-- ---------------------------------------------------------------------------------------------
-- jess: 4 of 5 trial entries charged. A 3-entry journal export is admitted on the import lane.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a7800000-0000-0000-0000-000000000001","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('journal_export',
       '[{"text":"Day One entry: the move north and how quiet the flat felt","occurred_at":"2022-11-02T21:15:00-05:00"},
         {"text":"Morning pages again, the same worry about money circling back","occurred_at":"2023-01-09T07:30:00-05:00"},
         {"text":"An undated page I found in the export with no header on it"}]'::jsonb,
       'goo780-jess') $$,
  'jess imports three journal entries as journal_export');

select results_eq(
  $$ select source_kind, entry_count from public.entry_imports
      where user_id = 'a7800000-0000-0000-0000-000000000001' $$,
  $$ values ('journal_export'::text, 3) $$,
  'the batch records the journal_export class and the count');
select is(
  (select count(*)::int from public.entries
    where user_id = 'a7800000-0000-0000-0000-000000000001'
      and source = 'import' and import_id is not null and status = 'received'),
  3, 'every journal entry is admitted as source import, on its batch, so the worker runs the import lane');
select is(
  (select count(*)::int from public.entries
    where user_id = 'a7800000-0000-0000-0000-000000000001'
      and source = 'import' and trial_counted_at is not null),
  3, 'every journal entry is stamped trial_counted_at at admission');
select set_eq(
  $$ select occurred_at from public.entries
      where user_id = 'a7800000-0000-0000-0000-000000000001' and source = 'import' $$,
  $$ values ('2022-11-03 02:15:00+00'::timestamptz), ('2023-01-09 12:30:00+00'::timestamptz),
            (null::timestamptz) $$,
  'each journal entry keeps its written date, and the undated one stays undated');

-- Accounting: the worker's charge matches none of them, and the trial counter does not move.
select is(
  (select count(*)::int from public.entries e
    where e.user_id = 'a7800000-0000-0000-0000-000000000001' and e.source = 'import'
      and pg_temp.charge_trial_once(e.id)),
  0, 'chargeTrialOnce charges no journal entry');
select is(
  (select trial_entries_used from public.profiles where user_id = 'a7800000-0000-0000-0000-000000000001'),
  4, 'trial_entries_used is still 4 after the journal import completes');

-- And the admit gate does not hold them against a take: 4 charged + 0 takes in flight, so the
-- next take is the fifth and is admitted (c_trial_limit = 5).
select lives_ok(
  $$ select public.submit_entry('jess records her first take after importing her journal history') $$,
  'jess can still record her fifth trial take: journal entries never count toward c_trial_limit');
select is(
  (select count(*)::int from public.entries
    where user_id = 'a7800000-0000-0000-0000-000000000001' and source = 'take'),
  1, 'that take is admitted as a take');

-- One import per account covers every class: a journal export is not a second allowance.
select throws_ok(
  $$ select public.import_entries('text',
       '[{"text":"one more pasted entry after the journal came in"}]'::jsonb, 'goo780-jess-2') $$,
  'P0001', 'import_limit_reached', 'a second import of another class is refused');
select is(
  public.import_entries('journal_export', '[]'::jsonb, 'goo780-jess'),
  (select id from public.entry_imports where user_id = 'a7800000-0000-0000-0000-000000000001'),
  'a retry under the same client key returns the same journal batch');

-- A journal is single-author writing: the chat shape is refused, so no assistant text rides in.
set local "request.jwt.claims" = '{"sub":"a7800000-0000-0000-0000-000000000003","role":"authenticated"}';
select throws_ok(
  $$ select public.import_entries('journal_export',
       '[{"turns":[{"role":"user","text":"this is a chat not a journal page"}]}]'::jsonb, 'goo780-turns') $$,
  '22023', 'invalid_import_entry', 'a journal_export entry in the chat shape is refused');

-- Therapy transcripts (GOO-714) need their own consent gates; no class admits them yet.
select throws_ok(
  $$ select public.import_entries('therapy_transcript',
       '[{"text":"session notes from tuesday that I typed up later"}]'::jsonb, 'goo780-therapy') $$,
  '22023', 'invalid_import_kind', 'therapy_transcript is not an import class yet');

-- ---------------------------------------------------------------------------------------------
-- kai: trial exhausted on an expired subscription. The journal import has no trial gate.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a7800000-0000-0000-0000-000000000002","role":"authenticated"}';
select throws_ok(
  $$ select public.submit_entry('kai tries one more take with the trial spent') $$,
  'P0001', null, 'kai cannot take another entry: the trial is spent');
select lives_ok(
  $$ select public.import_entries('journal_export',
       '[{"text":"Years of journal entries start here, the first one from college","occurred_at":"2019-09-01T12:00:00Z"}]'::jsonb,
       'goo780-kai') $$,
  'but can import a journal export');
select is(
  (select trial_entries_used from public.profiles where user_id = 'a7800000-0000-0000-0000-000000000002'),
  5, 'and the journal import leaves the trial counter where it was');

-- ---------------------------------------------------------------------------------------------
-- ned: already holds a text import. The cap runs the other way too: a journal export after an
-- import of another class is refused, so no class is a second allowance.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a7800000-0000-0000-0000-000000000005","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('text',
       '[{"text":"a few paragraphs pasted in before the journal picker existed"}]'::jsonb, 'goo780-ned') $$,
  'ned imports pasted text first');
select throws_ok(
  $$ select public.import_entries('journal_export',
       '[{"text":"then tries to bring in his whole journal history as well"}]'::jsonb, 'goo780-ned-2') $$,
  'P0001', 'import_limit_reached', 'a journal export after an import of another class is refused');

-- ---------------------------------------------------------------------------------------------
-- Provenance per entry: each entry's class is one join away, and the classes are distinct.
-- ---------------------------------------------------------------------------------------------
set local "request.jwt.claims" = '{"sub":"a7800000-0000-0000-0000-000000000003","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('text',
       '[{"text":"a pasted paragraph from my notes app about last winter"}]'::jsonb, 'goo780-lou') $$,
  'lou imports pasted text (the generic Day-Zero seed)');
set local "request.jwt.claims" = '{"sub":"a7800000-0000-0000-0000-000000000004","role":"authenticated"}';
select lives_ok(
  $$ select public.import_entries('chatgpt',
       '[{"turns":[{"role":"user","text":"I keep putting off calling my dad back"},
                   {"role":"assistant","text":"That sounds like a protector part"}]}]'::jsonb, 'goo780-max') $$,
  'max imports a chat export');

reset "request.jwt.claims";
select results_eq(
  $$ select coalesce(i.source_kind, e.source), count(*)::int
       from public.entries e
       left join public.entry_imports i on i.id = e.import_id
      where e.user_id::text like 'a7800000-%'
      group by 1 order by 1 $$,
  $$ values ('chatgpt'::text, 1), ('journal_export'::text, 4), ('take'::text, 1), ('text'::text, 2) $$,
  'per entry, provenance reads take, journal_export, text or chatgpt');
select is(
  (select count(*)::int from public.entries e
     join public.entry_imports i on i.id = e.import_id
    where e.user_id::text like 'a7800000-%' and i.source_kind = 'journal_export'
      and (e.source <> 'import' or e.trial_counted_at is null)),
  0, 'every journal_export entry is an import stamped at admission');
select is(
  (select count(*)::int from public.entries e
     join public.entry_imports i on i.id = e.import_id
    where e.user_id::text like 'a7800000-%' and i.source_kind in ('text', 'file', 'chatgpt')),
  3, 'and the generic seed classes hold only the pasted and chat-export entries');

select * from finish();
rollback;
