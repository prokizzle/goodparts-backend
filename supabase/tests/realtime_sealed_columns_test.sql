-- goodparts-i7d: Realtime postgres_changes must not deliver a sealed plaintext column once M1
-- (GOO-1036) revokes them, and it never needs one: since GOO-1034 the app treats an entries or
-- prompts notice as a ping and refetches through the vault.
--
-- Why grants, not the publication. realtime.list_changes passes wal2json only the TABLE names of
-- supabase_realtime, never its column lists, so wal2json emits every column of the row, and a
-- publication column list changes nothing on the websocket. (prompts has REPLICA IDENTITY FULL,
-- so Postgres would refuse one anyway.) What does filter is realtime.apply_rls: it keeps a column
-- only when has_column_privilege(<the subscriber's role>, table, column, 'SELECT') is true. That
-- role is the JWT's, `authenticated`, the same one PostgREST uses. So M1's column revoke is also
-- the Realtime fix, and this file proves it under simulated M1 grants.
--
-- What this file holds it to, for public.entries and public.prompts:
--   1. Every listed sealed column exists, so a rename cannot leave the list silently stale.
--   2. With the whole table granted, the subscriber gets the plaintext: the synthetic record and
--      the subscription work, so the next check is not passing vacuously.
--   3. With the sealed plaintext columns revoked and every other column granted (M1's shape),
--      the subscriber still gets its notice, with id, and no sealed plaintext column.
--   4. The same holds for old_record. prompts is REPLICA IDENTITY FULL, so its UPDATE carries the
--      whole old row as identity, and apply_rls builds old_record from it under the same column
--      check. The file covers UPDATE only: the app subscribes to UPDATEs, and apply_rls cuts a
--      DELETE's old_record to the primary key whenever RLS is on.
-- The sealed lists below must equal SEALED_TABLES.entries/.prompts in
-- backend/worker/src/sealing/columns.ts; backend/worker/src/__tests__/sealing/
-- realtime-sealed-columns-pin.test.ts reads this block and fails on any difference.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(13);

create temp table sealed (tbl text, col text) on commit drop;
-- BEGIN sealed columns
insert into sealed values
  ('entries', 'transcript'),
  ('entries', 'cleaned_transcript'),
  ('entries', 'summary'),
  ('entries', 'title'),
  ('entries', 'reflection'),
  ('entries', 'themes'),
  ('entries', 'mood_primary'),
  ('entries', 'mood_score'),
  ('entries', 'letter_addressee_name'),
  ('entries', 'embedding_1024'),
  ('prompts', 'text'),
  ('prompts', 'payload');
-- END sealed columns

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('1d7a0000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit-i7d-a1@test.dev', now(), now());

insert into public.entries (id, user_id, transcript, cleaned_transcript, summary, title, reflection, status)
values ('1d7a0000-0000-0000-0000-0000000000e1', '1d7a0000-0000-0000-0000-0000000000a1',
        'synthetic words', 'synthetic words, cleaned', 'synthetic summary', 'synthetic title',
        'synthetic reflection', 'enriched');

insert into public.prompts (id, user_id, type, text, payload)
values ('1d7a0000-0000-0000-0000-0000000000f1', '1d7a0000-0000-0000-0000-0000000000a1',
        (enum_range(null::public.prompt_type))[1], 'synthetic question', '{"synthetic": true}');

-- The subscriptions the app opens: one entry by id (journalRealtime's subscribeEntry), and every
-- prompt the user can see (subscribePrompts).
insert into realtime.subscription (subscription_id, entity, filters, claims)
values
  ('1d7a0000-0000-0000-0000-0000000005e1', 'public.entries',
   array[('id', 'eq', '1d7a0000-0000-0000-0000-0000000000e1', false)::realtime.user_defined_filter],
   jsonb_build_object('role', 'authenticated', 'sub', '1d7a0000-0000-0000-0000-0000000000a1')),
  ('1d7a0000-0000-0000-0000-0000000005f1', 'public.prompts', '{}',
   jsonb_build_object('role', 'authenticated', 'sub', '1d7a0000-0000-0000-0000-0000000000a1'));

-- An UPDATE as wal2json (format-version 2) reports it: every column of the row, each value in its
-- Postgres text form (arrays, vectors and json included), which apply_rls casts back by type oid.
-- A REPLICA IDENTITY FULL table (prompts) also sends the whole old row as identity; the synthetic
-- old row is the current one, which is enough to see which columns old_record keeps.
create function pg_temp.wal_for(p_table regclass, p_id uuid) returns jsonb language plpgsql as $$
declare
  cols jsonb := '[]';
  a record;
  v text;
begin
  for a in
    select attname, atttypid from pg_attribute
     where attrelid = p_table and attnum > 0 and not attisdropped order by attnum
  loop
    execute format('select %I::text from %s where id = $1', a.attname, p_table) into v using p_id;
    cols := cols || jsonb_build_object('name', a.attname, 'type', format_type(a.atttypid, null),
                                       'typeoid', a.atttypid, 'value', to_jsonb(v));
  end loop;
  return jsonb_build_object(
    'action', 'U', 'schema', 'public', 'table', (select relname from pg_class where oid = p_table),
    'columns', cols,
    'pk', jsonb_build_array(jsonb_build_object('name', 'id', 'type', 'uuid', 'typeoid', 'uuid'::regtype::oid)),
    'identity', case when (select relreplident from pg_class where oid = p_table) = 'f'
                     then cols else '[]'::jsonb end,
    'timestamp', now()::text);
end $$;

-- The columns apply_rls would send that subscription, or null when it sends it nothing.
create function pg_temp.delivered(p_table regclass, p_id uuid, p_sub uuid) returns text[] language sql as $$
  select (select array_agg(k order by k) from jsonb_object_keys(r.wal -> 'record') k)
    from realtime.apply_rls(pg_temp.wal_for(p_table, p_id)) r
   where p_sub = any (r.subscription_ids) and r.errors = '{}'
$$;

-- The columns of the old_record apply_rls would send that subscription, or null when it sends none.
create function pg_temp.delivered_old(p_table regclass, p_id uuid, p_sub uuid) returns text[] language sql as $$
  select (select array_agg(k order by k) from jsonb_object_keys(r.wal -> 'old_record') k)
    from realtime.apply_rls(pg_temp.wal_for(p_table, p_id)) r
   where p_sub = any (r.subscription_ids) and r.errors = '{}'
     and jsonb_typeof(r.wal -> 'old_record') = 'object'
$$;

-- M1's grant shape on one table: nothing for anon, and every column but the sealed plaintext ones
-- for authenticated.
create function pg_temp.simulate_m1(p_table text) returns void language plpgsql as $$
begin
  execute format('revoke select on public.%I from anon, authenticated', p_table);
  execute format('grant select (%s) on public.%I to authenticated',
    (select string_agg(quote_ident(attname), ', ' order by attnum)
       from pg_attribute
      where attrelid = format('public.%I', p_table)::regclass and attnum > 0 and not attisdropped
        and attname not in (select col from sealed where tbl = p_table)),
    p_table);
end $$;

-- ---- 1. The list is real ----------------------------------------------------------------------------

select is(
  (select array_agg(s.tbl || '.' || s.col order by s.tbl, s.col) from sealed s
    where not exists (select 1 from pg_attribute a
                       where a.attrelid = format('public.%I', s.tbl)::regclass
                         and a.attname = s.col and not a.attisdropped)),
  null,
  'every listed sealed column exists on its table'
);

-- ---- 2. With the whole table granted, the plaintext reaches the subscriber ----------------------------

grant select on public.entries, public.prompts to authenticated;

select ok(
  pg_temp.delivered('public.entries', '1d7a0000-0000-0000-0000-0000000000e1', '1d7a0000-0000-0000-0000-0000000005e1')
    @> array['id', 'title', 'transcript'],
  'whole-table grant: the entry notice carries its plaintext (the record and subscription work)'
);

select ok(
  pg_temp.delivered('public.prompts', '1d7a0000-0000-0000-0000-0000000000f1', '1d7a0000-0000-0000-0000-0000000005f1')
    @> array['id', 'payload', 'text'],
  'whole-table grant: the prompt notice carries its plaintext'
);

select ok(
  pg_temp.delivered_old('public.prompts', '1d7a0000-0000-0000-0000-0000000000f1', '1d7a0000-0000-0000-0000-0000000005f1')
    @> array['id', 'payload', 'text'],
  'whole-table grant: the prompt notice''s old_record (REPLICA IDENTITY FULL) carries its plaintext'
);

-- ---- 3. Under M1's grants, the notice still arrives and carries no sealed plaintext -------------------

select pg_temp.simulate_m1('entries');
select pg_temp.simulate_m1('prompts');

select isnt(
  pg_temp.delivered('public.entries', '1d7a0000-0000-0000-0000-0000000000e1', '1d7a0000-0000-0000-0000-0000000005e1'),
  null,
  'M1 grants: the entry notice still reaches its subscriber'
);

select ok(
  pg_temp.delivered('public.entries', '1d7a0000-0000-0000-0000-0000000000e1', '1d7a0000-0000-0000-0000-0000000005e1')
    @> array['id', 'status', 'user_id'],
  'M1 grants: the entry notice carries id, status and user_id, enough for the ping'
);

select is(
  (select array_agg(c order by c)
     from unnest(pg_temp.delivered('public.entries', '1d7a0000-0000-0000-0000-0000000000e1',
                                   '1d7a0000-0000-0000-0000-0000000005e1')) c
    where c in (select col from sealed where tbl = 'entries')),
  null,
  'M1 grants: the entry notice carries no sealed plaintext column'
);

select isnt(
  pg_temp.delivered('public.prompts', '1d7a0000-0000-0000-0000-0000000000f1', '1d7a0000-0000-0000-0000-0000000005f1'),
  null,
  'M1 grants: the prompt notice still reaches its subscriber'
);

select ok(
  pg_temp.delivered('public.prompts', '1d7a0000-0000-0000-0000-0000000000f1', '1d7a0000-0000-0000-0000-0000000005f1')
    @> array['id', 'user_id'],
  'M1 grants: the prompt notice carries id and user_id'
);

select is(
  (select array_agg(c order by c)
     from unnest(pg_temp.delivered('public.prompts', '1d7a0000-0000-0000-0000-0000000000f1',
                                   '1d7a0000-0000-0000-0000-0000000005f1')) c
    where c in (select col from sealed where tbl = 'prompts')),
  null,
  'M1 grants: the prompt notice carries no sealed plaintext column'
);

select ok(
  pg_temp.delivered_old('public.prompts', '1d7a0000-0000-0000-0000-0000000000f1', '1d7a0000-0000-0000-0000-0000000005f1')
    @> array['id', 'user_id'],
  'M1 grants: the prompt notice''s old_record still carries id and user_id'
);

select is(
  (select array_agg(c order by c)
     from unnest(pg_temp.delivered_old('public.prompts', '1d7a0000-0000-0000-0000-0000000000f1',
                                       '1d7a0000-0000-0000-0000-0000000005f1')) c
    where c in (select col from sealed where tbl = 'prompts')),
  null,
  'M1 grants: the prompt notice''s old_record carries no sealed plaintext column'
);

-- Another user's subscription gets nothing either way (RLS), so the check above is per owner.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('1d7a0000-0000-0000-0000-0000000000a2', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'kit-i7d-a2@test.dev', now(), now());
insert into realtime.subscription (subscription_id, entity, filters, claims)
values ('1d7a0000-0000-0000-0000-0000000005e2', 'public.entries', '{}',
        jsonb_build_object('role', 'authenticated', 'sub', '1d7a0000-0000-0000-0000-0000000000a2'));

select is(
  pg_temp.delivered('public.entries', '1d7a0000-0000-0000-0000-0000000000e1', '1d7a0000-0000-0000-0000-0000000005e2'),
  null,
  'another user''s subscription is sent nothing'
);

select * from finish();
rollback;
