-- GOO-1027: decision 031 step 6, seal-only writes (…_seal_only_writes.sql).
--
-- The worker's sealer (backend/worker/src/sealing/sealer.ts) rewrites only sealed columns, and
-- marks its transaction with app.seal_only = 'on'. Under that mark the seal guard:
--   1. keeps updated_at as it was, so sealing an old row does not look like an edit to the
--      readers of updated_at (prompt follow-up cadence, stranded-completion detection, the app);
--   2. refuses a write that changes anything but sealed values, blind indexes, key_version and
--      updated_at, and refuses an INSERT, so the mark cannot hide a plaintext edit;
--   3. still applies rules A to D.
-- Without the mark nothing changes: updated_at moves as before.
-- Synthetic names and ids only (GOO-943).
begin;
select plan(16);

create function pg_temp.blob(p_version int, p_body int default 4)
returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(p_version), 4, '0') || repeat('ab', 12 + p_body + 16), 'hex')
$$;

create function pg_temp.bidx(p_seed int) returns bytea language sql immutable as $$
  select decode(lpad(to_hex(p_seed), 32, '0'), 'hex')
$$;

create function pg_temp.seal_only(p_on boolean) returns void language sql as $$
  select set_config('app.seal_only', case when p_on then 'on' else '' end, true)
$$;

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous) values
  ('c1027000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);

insert into public.entries (id, user_id, transcript, status) values
  ('c1027000-0000-0000-0000-000000000e01', 'c1027000-0000-0000-0000-0000000000a1', 'a synthetic take', 'enriched');
insert into public.prompts (id, user_id, text, type) values
  ('c1027000-0000-0000-0000-000000000f01', 'c1027000-0000-0000-0000-0000000000a1', 'a synthetic question', 'reflect');
insert into public.parts (id, user_id, name, canonical_name, description, description_set_by) values
  ('c1027000-0000-0000-0000-0000000000c1', 'c1027000-0000-0000-0000-0000000000a1', 'Synthetic Planner',
   'synthetic_planner', 'keeps lists', 'model');
insert into public.insights (id, user_id, title, body, type) values
  ('c1027000-0000-0000-0000-000000000d01', 'c1027000-0000-0000-0000-0000000000a1', 'a synthetic title', 'a synthetic body', 'pattern');

-- Plant an old updated_at, past the trigger that always writes now().
alter table public.entries disable trigger entries_updated_at;
alter table public.prompts disable trigger prompts_set_updated_at;
alter table public.parts disable trigger parts_updated_at;
update public.entries set updated_at = '2026-01-01T00:00:00Z' where id = 'c1027000-0000-0000-0000-000000000e01';
update public.prompts set updated_at = '2026-01-01T00:00:00Z' where id = 'c1027000-0000-0000-0000-000000000f01';
update public.parts set updated_at = '2026-01-01T00:00:00Z' where id = 'c1027000-0000-0000-0000-0000000000c1';
alter table public.entries enable trigger entries_updated_at;
alter table public.prompts enable trigger prompts_set_updated_at;
alter table public.parts enable trigger parts_updated_at;

-- ---- 1. updated_at is kept ----------------------------------------------------------------------

select pg_temp.seal_only(true);

select lives_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(1), key_version = 1
      where id = 'c1027000-0000-0000-0000-000000000e01' $$,
  'entries: a seal-only write is accepted');
select is(
  (select updated_at from public.entries where id = 'c1027000-0000-0000-0000-000000000e01'),
  '2026-01-01T00:00:00Z'::timestamptz, 'entries: a seal-only write keeps updated_at');

select lives_ok(
  $$ update public.prompts set text_enc = pg_temp.blob(1), key_version = 1
      where id = 'c1027000-0000-0000-0000-000000000f01' $$,
  'prompts: a seal-only write is accepted');
select is(
  (select updated_at from public.prompts where id = 'c1027000-0000-0000-0000-000000000f01'),
  '2026-01-01T00:00:00Z'::timestamptz, 'prompts: a seal-only write keeps updated_at');

-- The sealer's parts writes run under the corrections bypass, as the expand migration requires.
select set_config('app.part_corrections', 'rpc', true);
select lives_ok(
  $$ update public.parts
        set name_enc = pg_temp.blob(1), description_enc = pg_temp.blob(1), name_bidx = pg_temp.bidx(1),
            alias_bidx = array[pg_temp.bidx(2)], name_aliases_enc = pg_temp.blob(1), key_version = 1
      where id = 'c1027000-0000-0000-0000-0000000000c1' $$,
  'parts: a seal-only write with blind indexes is accepted under the corrections bypass');
select is(
  (select updated_at from public.parts where id = 'c1027000-0000-0000-0000-0000000000c1'),
  '2026-01-01T00:00:00Z'::timestamptz, 'parts: a seal-only write keeps updated_at');
select set_config('app.part_corrections', '', true);

select lives_ok(
  $$ update public.insights set title_enc = pg_temp.blob(1), body_enc = pg_temp.blob(1), key_version = 1
      where id = 'c1027000-0000-0000-0000-000000000d01' $$,
  'insights (no updated_at): a seal-only write is accepted');

-- ---- 2. Only sealed values may change -----------------------------------------------------------

select throws_ok(
  $$ update public.entries set transcript = 'an edited synthetic take', transcript_enc = pg_temp.blob(1)
      where id = 'c1027000-0000-0000-0000-000000000e01' $$,
  'P0001', 'seal_only_write_changed_plaintext', 'a seal-only write that edits plaintext raises');
select throws_ok(
  $$ update public.entries set status = 'failed' where id = 'c1027000-0000-0000-0000-000000000e01' $$,
  'P0001', 'seal_only_write_changed_plaintext', 'a seal-only write that changes a status raises');
select throws_ok(
  $$ update public.prompts set user_id = 'c1027000-0000-0000-0000-0000000000a1'::uuid, priority = 9
      where id = 'c1027000-0000-0000-0000-000000000f01' $$,
  'P0001', 'seal_only_write_changed_plaintext', 'a seal-only write that changes any other column raises');
select throws_ok(
  $$ insert into public.insights (user_id, title, body, type)
     values ('c1027000-0000-0000-0000-0000000000a1', 'another synthetic title', 'b', 'pattern') $$,
  'P0001', 'seal_only_write_inserts', 'an INSERT under the seal-only mark raises');

-- ---- 3. The guard's rules still hold ------------------------------------------------------------

select throws_ok(
  $$ update public.entries set summary_enc = pg_temp.blob(2), key_version = 2
      where id = 'c1027000-0000-0000-0000-000000000e01' $$,
  'P0001', 'seal_guard_partial_reseal', 'rule C still applies under the seal-only mark');
select throws_ok(
  $$ update public.entries set transcript_enc = pg_temp.blob(2) where id = 'c1027000-0000-0000-0000-000000000e01' $$,
  '23514', null, 'the sealed CHECKs still apply under the seal-only mark');

-- ---- 4. Without the mark, nothing changes -------------------------------------------------------

select pg_temp.seal_only(false);

select lives_ok(
  $$ update public.entries set transcript = 'an edited synthetic take' where id = 'c1027000-0000-0000-0000-000000000e01' $$,
  'without the mark a plaintext edit is accepted');
select isnt(
  (select updated_at from public.entries where id = 'c1027000-0000-0000-0000-000000000e01'),
  '2026-01-01T00:00:00Z'::timestamptz, 'without the mark updated_at moves');
select is(
  (select transcript_enc from public.entries where id = 'c1027000-0000-0000-0000-000000000e01'),
  null, 'without the mark rule A still nulls the stale sealed value');

select * from finish();
rollback;
