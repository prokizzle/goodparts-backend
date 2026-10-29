-- GOO-1031, decision 031 step 10: prompts.source holds the producer's tag that payload->>'source'
-- carries today, so the duplicate stages and reconcile_person_sealed can dedupe on a plaintext
-- column once the payload is sealed and dropped (step 15).
--
--   * an insert fills it from a JSON object payload's known 'source' tag; an explicit value wins;
--   * an unknown tag, a non-string tag, no tag, a null payload: null, and the trigger never raises
--     (a non-object payload reaches the trigger, then the object CHECK rejects the row);
--   * an update refills it only from a new payload that carries a known tag: a payload nulled or
--     rewritten without the tag (step 15, scrub_entry_artifacts) keeps the source;
--   * a write of source alone keeps updated_at, so the migration's backfill is no edit; a re-run
--     touches no row;
--   * the CHECK allows the three known tags only;
--   * the fill trigger runs after prompts_set_updated_at and before the seal guard.
-- Synthetic ids and text only (GOO-943).
begin;
select plan(19);

insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous) values
  ('c1031200-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', now(), now(), true);

-- Inserts one prompt with the given payload (and source); returns its id.
create function pg_temp.prompt(p_payload jsonb, p_source text default null,
                               p_updated_at timestamptz default now()) returns uuid
language sql volatile as $$
  insert into public.prompts (user_id, type, text, payload, source, updated_at)
  values ('c1031200-0000-0000-0000-0000000000a1', 'rename', 'a synthetic prompt', p_payload, p_source, p_updated_at)
  returning id
$$;
create function pg_temp.src(p uuid) returns text language sql volatile as $$
  select coalesce(source, '<null>') from public.prompts where id = p
$$;

-- ---- Insert ----------------------------------------------------------------------------------

select is(
  array[pg_temp.src(pg_temp.prompt('{"source": "relationship_guard", "reason": "r"}')),
        pg_temp.src(pg_temp.prompt('{"source": "analyze_user_label"}')),
        pg_temp.src(pg_temp.prompt('{"source": "quote_back", "source_entry_id": "x"}'))],
  array['relationship_guard', 'analyze_user_label', 'quote_back'],
  'an insert fills source from each known payload tag');
select is(
  array[pg_temp.src(pg_temp.prompt('{"source": "nope"}')),
        pg_temp.src(pg_temp.prompt('{"source": 5}')),
        pg_temp.src(pg_temp.prompt('{"source": null}')),
        pg_temp.src(pg_temp.prompt('{"suggestedName": "Sam"}')),
        pg_temp.src(pg_temp.prompt(null))],
  array['<null>', '<null>', '<null>', '<null>', '<null>'],
  'an unknown, non-string or missing tag, or no payload, gives null without raising');
select throws_ok(
  $$ select pg_temp.prompt('["relationship_guard"]') $$, '23514', null,
  'a non-object payload passes the trigger and is rejected by the object CHECK, not by the trigger');
select is(pg_temp.src(pg_temp.prompt('{"suggestedName": "Sam"}', 'relationship_guard')), 'relationship_guard',
  'an explicit source is kept when the payload carries none');
select is(pg_temp.src(pg_temp.prompt('{"source": "quote_back"}', 'relationship_guard')), 'relationship_guard',
  'an explicit source wins over the payload tag');
select throws_ok(
  $$ select pg_temp.prompt('{}', 'invented_tag') $$, '23514', null,
  'the CHECK rejects a tag that no producer writes');

-- ---- Update ----------------------------------------------------------------------------------

create temp table u as select pg_temp.prompt('{"reason": "r"}') as id;
update public.prompts set payload = '{"source": "relationship_guard", "reason": "r"}' where id = (select id from u);
select is(pg_temp.src((select id from u)), 'relationship_guard', 'a new payload carrying a known tag fills source');
update public.prompts set payload = null where id = (select id from u);
select is(pg_temp.src((select id from u)), 'relationship_guard', 'a payload nulled (step 15) keeps the source');
update public.prompts set payload = '{"reason": "rewritten"}' where id = (select id from u);
select is(pg_temp.src((select id from u)), 'relationship_guard', 'a payload rewritten without the tag keeps the source');
update public.prompts set payload = '{"source": "quote_back"}' where id = (select id from u);
select is(pg_temp.src((select id from u)), 'quote_back', 'a new payload with another known tag replaces it');
update public.prompts set status = 'dismissed' where id = (select id from u);
select is(pg_temp.src((select id from u)), 'quote_back', 'an update that leaves the payload alone leaves the source');

-- ---- updated_at ------------------------------------------------------------------------------

-- A row as the migration finds it: tagged payload, no source, an old updated_at.
create temp table b as
select pg_temp.prompt('{"source": "relationship_guard"}', p_updated_at => '2026-01-01T00:00:00Z') as id;
update public.prompts set source = null where id = (select id from b);
select is((select updated_at from public.prompts where id = (select id from b)), '2026-01-01T00:00:00Z'::timestamptz,
  'a write of source alone keeps updated_at');
select is(pg_temp.src((select id from b)), '<null>', 'and an explicit null is written as such');

-- The migration's backfill statement, restated: tagged rows without a source.
create function pg_temp.backfill() returns int language plpgsql as $$
declare v_n int;
begin
  update public.prompts p set source = p.payload ->> 'source'
   where p.source is null and jsonb_typeof(p.payload) = 'object'
     and p.payload ->> 'source' in ('relationship_guard', 'analyze_user_label', 'quote_back');
  get diagnostics v_n = row_count;
  return v_n;
end $$;
select is(pg_temp.backfill(), 1, 'the backfill fills the one untagged row');
select is(
  (select source || '|' || updated_at::text from public.prompts where id = (select id from b)),
  'relationship_guard|' || '2026-01-01T00:00:00Z'::timestamptz::text,
  'the backfill keeps updated_at: it is no edit (and no app reorders the prompt)');
select is(pg_temp.backfill(), 0, 'a re-run of the backfill touches no row');
update public.prompts set status = 'dismissed' where id = (select id from b);
select isnt((select updated_at from public.prompts where id = (select id from b)), '2026-01-01T00:00:00Z'::timestamptz,
  'any other write still moves updated_at');

-- ---- Shape -----------------------------------------------------------------------------------

select is(
  (select array_agg(tgname::text order by tgname) from pg_trigger
    where tgrelid = 'public.prompts'::regclass and not tgisinternal
      and (tgtype & 2) = 2),  -- BEFORE
  -- GOO-1036: zy_prompts_source_entry_fill, the entry link's fill, sorts beside it, by the same rule.
  -- zzz_key_version_floor (GOO-1136) only raises, after the guard.
  array['prompts_set_updated_at', 'zy_prompts_source_entry_fill', 'zy_prompts_source_fill', 'zz_seal_guard',
        'zzz_key_version_floor'],
  'the fill triggers sort after prompts_set_updated_at and before the seal guard');
select ok(
  has_column_privilege('authenticated', 'public.prompts', 'source', 'select')
  and not has_column_privilege('authenticated', 'public.prompts', 'source', 'update'),
  'the app may read source, as it reads the row, and not write it');

select * from finish();
rollback;
