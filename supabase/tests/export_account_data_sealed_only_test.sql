-- export_account_data() names what it cannot include (GOO-1153, decision 031). The database
-- cannot open a sealed value, so a sealed-only one (plaintext null, sealed copy set) exports as
-- null. Old app bundles call this function directly, not the vault, so the document says so: a
-- top-level `unreadable` list ({section, id, column, reason: 'sealed_only'}) and a `note` that
-- the app must be updated for the full copy. Neither key appears when nothing is sealed-only.
-- format_version is 2: a version-2 document may carry them.
--
-- The sealed bytes are only shaped like a field; the database never opens them. Synthetic names
-- only.
begin;
select plan(12);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('c1153500-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('d1153500-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('e1153500-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

-- c: an in-sync entry, a sealed-only summary, an entry with neither, a sealed-only memory summary,
-- a sealed embedding with no plaintext embedding, and a merge snapshot whose part row is
-- sealed-only in its name.
insert into public.entries (id, user_id, transcript, summary)
values ('c1153500-0000-0000-0000-000000000001', 'c1153500-0000-0000-0000-0000000000ff', 'plain words', 'plain summary'),
       ('c1153500-0000-0000-0000-000000000002', 'c1153500-0000-0000-0000-0000000000ff', 'more words', null),
       ('c1153500-0000-0000-0000-000000000003', 'c1153500-0000-0000-0000-0000000000ff', 'still words', null);
insert into public.memory (user_id, summary) values ('c1153500-0000-0000-0000-0000000000ff', null);
insert into public.parts (id, user_id, name, canonical_name)
values ('c1153500-0000-0000-0000-000000000004', 'c1153500-0000-0000-0000-0000000000ff', 'Plain Critic', 'plain critic'),
       ('c1153500-0000-0000-0000-000000000005', 'c1153500-0000-0000-0000-0000000000ff', 'Plain Exile', 'plain exile');
insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot)
values ('c1153500-0000-0000-0000-000000000006', 'c1153500-0000-0000-0000-0000000000ff',
        'c1153500-0000-0000-0000-000000000004', 'c1153500-0000-0000-0000-000000000005',
        jsonb_build_object(
          'primary', jsonb_build_object('name', 'Plain Critic', 'name_enc', '\x01', 'key_version', 1),
          'secondary', jsonb_build_object('name', null, 'name_enc', '\x02', 'key_version', 1),
          'entry_parts', jsonb_build_array(jsonb_build_object('quote', 'a quote', 'quote_enc', '\x03'),
                                           jsonb_build_object('quote', null, 'quote_enc', '\x04')),
          'relationships', '[]'::jsonb, 'visits', '[]'::jsonb));
-- d: another account's sealed-only value. e: an account with nothing sealed-only.
insert into public.entries (id, user_id, transcript, summary)
values ('d1153500-0000-0000-0000-000000000001', 'd1153500-0000-0000-0000-0000000000ff', 'other words', null),
       ('e1153500-0000-0000-0000-000000000001', 'e1153500-0000-0000-0000-0000000000ff', 'own words', 'own summary');

select set_config('app.seal_only', 'on', true);
update public.entries set key_version = 1, summary_enc = pg_temp.sealed(1), transcript_enc = pg_temp.sealed(2)
 where id = 'c1153500-0000-0000-0000-000000000001';
update public.entries set key_version = 1, summary_enc = pg_temp.sealed(3), embedding_1024_enc = pg_temp.sealed(4)
 where id = 'c1153500-0000-0000-0000-000000000002';
update public.memory set key_version = 1, summary_enc = pg_temp.sealed(5)
 where user_id = 'c1153500-0000-0000-0000-0000000000ff';
update public.entries set key_version = 1, summary_enc = pg_temp.sealed(6)
 where id = 'd1153500-0000-0000-0000-000000000001';
update public.entries set key_version = 1, summary_enc = pg_temp.sealed(7)
 where id = 'e1153500-0000-0000-0000-000000000001';
select set_config('app.seal_only', '', true);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1153500-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
create temporary table _c on commit drop as select public.export_account_data() as doc;
set local "request.jwt.claims" = '{"sub":"e1153500-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
create temporary table _e on commit drop as select public.export_account_data() as doc;
reset role;

select is(
  (select (doc ->> 'format_version')::int from _c), 2,
  'the export is format version 2');

select is(
  (select jsonb_agg(u order by u ->> 'section', u ->> 'id', u ->> 'column')
     from _c, jsonb_array_elements(doc -> 'unreadable') u),
  jsonb_build_array(
    jsonb_build_object('section', 'entries', 'id', 'c1153500-0000-0000-0000-000000000002',
                       'column', 'summary', 'reason', 'sealed_only'),
    jsonb_build_object('section', 'memory', 'id', 'c1153500-0000-0000-0000-0000000000ff',
                       'column', 'summary', 'reason', 'sealed_only'),
    jsonb_build_object('section', 'part_merge_history', 'id', 'c1153500-0000-0000-0000-000000000006',
                       'column', 'snapshot.entry_parts.1.quote', 'reason', 'sealed_only'),
    jsonb_build_object('section', 'part_merge_history', 'id', 'c1153500-0000-0000-0000-000000000006',
                       'column', 'snapshot.secondary.name', 'reason', 'sealed_only')),
  'every sealed-only value is named, by section, row, column and reason, and nothing else');

select ok(
  (select doc #> '{entries,1}' ? 'summary' and doc #>> '{entries,1,summary}' is null from _c),
  'a sealed-only value still exports as the null it is');

select ok(
  (select not exists (select 1 from jsonb_array_elements(doc -> 'unreadable') u
                       where u ->> 'id' = 'c1153500-0000-0000-0000-000000000001') from _c),
  'a value whose plaintext is kept is not named');

select ok(
  (select not exists (select 1 from jsonb_array_elements(doc -> 'unreadable') u
                       where u ->> 'id' = 'c1153500-0000-0000-0000-000000000003') from _c),
  'a value that is null in both copies is not named: nothing was kept from the export');

select ok(
  (select not exists (select 1 from jsonb_array_elements(doc -> 'unreadable') u
                       where u ->> 'column' like 'embedding%') from _c),
  'a sealed embedding is not named: the export never carries embeddings');

select ok(
  (select doc::text !~ 'd1153500' from _c),
  'nothing of another account''s sealed-only values');

select ok(
  (select doc ->> 'note' ~* 'update the app' from _c),
  'the note says the app must be updated for the full copy');

select ok(
  (select not (doc ? 'unreadable') and not (doc ? 'note') from _e),
  'with nothing sealed-only, neither key appears');

select is(
  (select (doc ->> 'format_version')::int from _e), 2,
  'and the export is still version 2');

select ok(
  (select doc::text !~ '_enc' from _c),
  'the sealed copies themselves are still never exported');

select ok(
  (select prosecdef and proconfig @> array['search_path=""'] from pg_proc
    where oid = 'public.export_account_data()'::regprocedure),
  'still security definer with an empty search_path');

select * from finish();
rollback;
