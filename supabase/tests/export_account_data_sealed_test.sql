-- export_account_data_sealed() (GOO-1153, decision 031): the caller's export with each sealed
-- value's `<col>_enc` sibling and the row's key_version kept, for the vault to open under the
-- caller's key. A sealed-only value (plaintext null, sealed copy set) would otherwise export as
-- null. Everything else is export_account_data()'s: the same sections, the same refusals, the
-- embeddings, blind indexes and the device token still dropped.
--
-- The sealed bytes are only shaped like a field (format byte 1, the key version, 31 bytes); the
-- database never opens them. Synthetic names only.
begin;
select plan(15);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('c1153000-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('d1153000-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true);

-- A field-shaped value under key version 1, distinct per tag.
create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 2, '0') || repeat('ab', 27), 'hex')
$$;

insert into public.profiles (user_id, display_name, fcm_token)
values ('c1153000-0000-0000-0000-0000000000ff', 'Quillon profile', 'quillon-device-token');
insert into public.entries (id, user_id, transcript, summary)
values ('c1153000-0000-0000-0000-000000000001', 'c1153000-0000-0000-0000-0000000000ff', 'plain words', 'plain summary'),
       ('c1153000-0000-0000-0000-000000000002', 'c1153000-0000-0000-0000-0000000000ff', 'more words', null);
insert into public.parts (id, user_id, name, canonical_name, embedding_1024_hash)
values ('c1153000-0000-0000-0000-000000000003', 'c1153000-0000-0000-0000-0000000000ff', 'Plain Critic', 'plain critic', 'h1'),
       ('c1153000-0000-0000-0000-000000000004', 'c1153000-0000-0000-0000-0000000000ff', 'Plain Exile', 'plain exile', null);
insert into public.part_merge_history (id, user_id, primary_part_id, secondary_part_id, snapshot)
values ('c1153000-0000-0000-0000-000000000005', 'c1153000-0000-0000-0000-0000000000ff',
        'c1153000-0000-0000-0000-000000000003', 'c1153000-0000-0000-0000-000000000004',
        jsonb_build_object(
          'primary', jsonb_build_object('name', 'Plain Critic', 'name_enc', '\x01', 'key_version', 1,
                                        'name_bidx', '\x02', 'embedding_1024', '[0.1]'),
          'secondary', jsonb_build_object('name', 'Plain Exile'),
          'entry_parts', jsonb_build_array(jsonb_build_object('name', 'Plain Critic', 'quote_enc', '\x03')),
          'relationships', '[]'::jsonb, 'visits', '[]'::jsonb));
-- Another account's row: never in the caller's export.
insert into public.entries (id, user_id, transcript)
values ('d1153000-0000-0000-0000-000000000001', 'd1153000-0000-0000-0000-0000000000ff', 'other words');

-- The sealer's writes: sealed copies beside the plaintext, and one sealed-only summary.
select set_config('app.seal_only', 'on', true);
update public.entries set key_version = 1, summary_enc = pg_temp.sealed(1), transcript_enc = pg_temp.sealed(2)
 where id = 'c1153000-0000-0000-0000-000000000001';
update public.entries set key_version = 1, summary_enc = pg_temp.sealed(3)
 where id = 'c1153000-0000-0000-0000-000000000002';
update public.parts set key_version = 1, name_enc = pg_temp.sealed(4)
 where id = 'c1153000-0000-0000-0000-000000000003';
select set_config('app.seal_only', '', true);

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"c1153000-0000-0000-0000-0000000000ff","role":"authenticated","is_anonymous":true}';
create temporary table _sealed on commit drop as select public.export_account_data_sealed() as doc;
create temporary table _plain on commit drop as select public.export_account_data() as doc;
reset role;

-- Every `_enc` and key_version key, removed at any depth: what the vault strips once it has opened.
create function pg_temp.strip(v jsonb) returns jsonb language sql immutable as $$
  select case jsonb_typeof(v)
    when 'object' then coalesce((
      select jsonb_object_agg(k, pg_temp.strip(x))
        from jsonb_each(v) e(k, x)
       where k !~ '_enc$' and k <> 'key_version'), '{}'::jsonb)
    when 'array' then coalesce((
      select jsonb_agg(pg_temp.strip(x) order by i) from jsonb_array_elements(v) with ordinality a(x, i)), '[]'::jsonb)
    else v end
$$;

select is(
  (select doc #>> '{entries,0,summary_enc}' from _sealed),
  '\x' || encode(pg_temp.sealed(1), 'hex'),
  'a sealed sibling is exported as the bytea text the vault opens');

select is(
  (select (doc #>> '{entries,0,key_version}')::int from _sealed), 1,
  'the row''s key_version is exported beside it');

select is(
  (select doc #>> '{entries,1,summary_enc}' from _sealed),
  '\x' || encode(pg_temp.sealed(3), 'hex'),
  'a sealed-only value exports its sealed copy');

select ok(
  (select doc #> '{entries,1}' ? 'summary' and doc #>> '{entries,1,summary}' is null from _sealed),
  'its plaintext column exports as the null it is');

select is(
  (select doc #>> '{parts,0,name_enc}' from _sealed),
  '\x' || encode(pg_temp.sealed(4), 'hex'),
  'a part''s sealed name too');

select ok(
  (select not (doc #> '{parts,0}' ? 'name_bidx') and not (doc #> '{parts,0}' ? 'embedding_1024_hash')
          and not (doc #> '{parts,0}' ? 'embedding_1024_enc') from _sealed),
  'blind indexes, embedding hashes and sealed embeddings are still dropped');

select ok(
  (select not (doc -> 'profile' ? 'fcm_token') from _sealed),
  'the device token is still dropped');

select is(
  (select doc #> '{part_merge_history,0,snapshot,primary}' from _sealed),
  '{"name": "Plain Critic", "name_enc": "\\x01", "key_version": 1}'::jsonb,
  'a merge snapshot keeps its rows'' sealed siblings and key_version, and drops the rest as before');

select is(
  (select pg_temp.strip(doc - 'exported_at') from _sealed),
  (select doc - 'exported_at' - 'unreadable' - 'note' from _plain),
  'with the sealed siblings and key_version stripped, it is export_account_data() exactly, but for the list of what that cannot open');

select is(
  (select doc -> 'unreadable' from _plain),
  jsonb_build_array(jsonb_build_object('section', 'entries', 'id', 'c1153000-0000-0000-0000-000000000002',
                                       'column', 'summary', 'reason', 'sealed_only'),
                    jsonb_build_object('section', 'part_merge_history', 'id', 'c1153000-0000-0000-0000-000000000005',
                                       'column', 'snapshot.entry_parts.0.quote', 'reason', 'sealed_only')),
  'export_account_data() names the sealed-only values it cannot open: the summary, and the snapshot row''s quote');

select ok(
  (select not (doc ? 'unreadable') and not (doc ? 'note') and (doc ->> 'format_version')::int = 2 from _sealed),
  'the sealed document is format version 2 and names nothing: the vault opens it and names what does not open');

select ok(
  (select doc::text !~ 'd1153000' from _sealed),
  'nothing of another account');

set local role authenticated;
set local "request.jwt.claims" = '{"role":"authenticated"}';
select throws_ok(
  $$ select public.export_account_data_sealed() $$,
  '28000', 'not_authenticated',
  'no session, no export');
reset role;

select ok(
  has_function_privilege('authenticated', 'public.export_account_data_sealed()', 'execute')
    and not has_function_privilege('anon', 'public.export_account_data_sealed()', 'execute'),
  'authenticated callers only');

select ok(
  (select prosecdef and proconfig @> array['search_path=""'] from pg_proc
    where oid = 'public.export_account_data_sealed()'::regprocedure),
  'security definer with an empty search_path, as export_account_data()');

select * from finish();
rollback;
