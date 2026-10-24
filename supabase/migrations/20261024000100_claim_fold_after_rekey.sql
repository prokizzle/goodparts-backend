-- GOO-1132 — decision 031 step 14b: the claim's folds can run after the rekey, from a worker map.
--
-- WHY
--   Blind indexes are keyed per user, so no SQL statement can match a claimed anonymous account's
--   parts and persons against the claimer's once step 15 drops the plaintext names. Nick decided
--   (2026-10-18) that the worker builds the three matches after the claim, with both accounts'
--   keyrings, by today's rules, and applies them through the map-driven folds of
--   20261018000300_claim_folds_through_a_map. This migration gives the worker what it applies
--   through, and lets the claim stop folding. It stays inert until a switch turns it on.
--
-- WHAT THIS DOES
--   1. kill_switches row goodparts/claim_fold_after_rekey, seeded OFF. It is read only here
--      (private.claim_fold_after_rekey_on), and a missing row reads as off: unlike
--      private.feature_enabled, losing the row must fall back to today's SQL fold.
--      ON ONLY WITH STEP 15 (GOO-1036), in the rollout that drops parts_user_id_canonical_name_key
--      and persons_user_id_canonical_name_kind_key. While those keys hold, a claim that skips the
--      fold fails on 23505 at the re-own whenever both accounts have the same part, or the same
--      person of the same kind.
--   2. private.claim_folds_pending: one row per claim the switch let through unfolded. It is the
--      provenance list: the source's part and person ids, taken before the re-own. It is not
--      private.claim_sealed_reowns, for two reasons. That list holds only rows that already had a
--      sealed value, so a part the sealer had not reached would never fold. And the reseal deletes
--      each listing as it writes the row, so provenance there would not outlive a partial rekey.
--      The worker folds BEFORE it reseals (fold, reseal rows, reseal snapshots): the folded
--      sources are deleted rather than resealed, and duplicates go as early as possible.
--   3. private.claim_fold_parts_sealed(p_dest, p_map, p_carries): the live claim_fold_parts body,
--      spliced, for a fold whose sources the claim already re-owned to p_dest:
--        * p_source is p_dest throughout. Every row is the destination's after the re-own, so each
--          "the source's rows" filter now reads "the destination's", and the provenance check in
--          (4) says which of them came from the source;
--        * the carry onto each target (aliases, description, triggers, beliefs) is no longer
--          computed from plaintext: the worker opens the inputs, merges them by the same rules,
--          seals the result under the target's key version and sends it in p_carries. SQL writes
--          the plaintext it is sent (dual shape, as the GOO-1145 sealed RPCs do) and the sealed
--          forms in the same statement, under app.sealed_write, so the seal guard keeps them. The
--          ownership flags, dates and role still come from SQL, which reads no plaintext for them;
--        * an edge whose two ends fold onto one part is deleted whichever end was the source's: after
--          the re-own an edge can join a claimed part to its own fold target directly;
--        * a collision keeps the oldest edge, as before. All rows are the destination's now, so this
--          is also the survivor move_part_relationship_evidence_before_delete and the verdict
--          trigger pick: one rule, or the triggers would write to a row the same DELETE removes
--          (27000 triggered_data_change_violation);
--        * the snapshot rewrite skips a history row that names no folded part, so the destination's
--          own snapshots are not rewritten. The claim already moved the claimed snapshots' owner
--          (private.claim_snapshot_reown, below), folded part or not.
--      The plaintext claim_fold_parts is untouched: with the switch off, nothing changes.
--   4. private.claim_fold_after_rekey(...): the worker's one call. In one transaction it takes the
--      destination's write lock, checks the delete gate and the pending row, checks the whole read
--      set (every part, person and open suggestion, by xmin) against what the worker read (40001
--      claim_fold_stale on any change, addition or removal), checks each map
--      against the provenance list (claim_fold_map_invalid), then applies the part fold, the person
--      fold (the existing claim_fold_persons, which carries no sealed column) and the suggestion
--      refill (the existing claim_refill_suggestions, which already checks only the destination),
--      and deletes the pending row.
--   5. claim_anonymous_data, with the switch on, records the pending row and skips its three
--      folds; with it off, it runs them exactly as before. An anchored splice of the live body.
--   6. delete_app_data_goodparts deletes the destination's pending rows. An anchored splice.
--   7. A claim_rekey stays outstanding while its fold is pending, so the source's key outlives it.
--      Restated from the live trigger function.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   The switch is off, so the claim folds in SQL as before and writes no pending row; no new
--   function is reachable from any API role. The deployed worker never reads the new table.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The switch ----------------------------------------------------------------------------------
alter table public.kill_switches drop constraint if exists kill_switches_key_check;
alter table public.kill_switches add constraint kill_switches_key_check
  check (key in ('paywall', 'recording', 'cloud_voice', 'vault_reads', 'vault_writes',
                 'collection_grant_gate', 'claim_fold_after_rekey')) not valid;
-- A handful of rows: validating here holds the table for no time anyone can measure.
-- squawk-ignore constraint-missing-not-valid
alter table public.kill_switches validate constraint kill_switches_key_check;

insert into public.kill_switches (app, key, enabled, reason)
values ('goodparts', 'claim_fold_after_rekey', false,
        'GOO-1132: on makes a claim skip its SQL folds and the worker fold after the rekey. '
        'On only with step 15 (GOO-1036), after it drops parts_user_id_canonical_name_key and '
        'persons_user_id_canonical_name_kind_key; before that a claim of a shared part fails with 23505.')
on conflict (app, key) do nothing;

-- A missing row is off: today's SQL fold is the safe fallback.
create or replace function private.claim_fold_after_rekey_on()
returns boolean
language sql
stable
set search_path = ''
as $$
  select coalesce((select k.enabled from public.kill_switches k
                    where k.app = 'goodparts' and k.key = 'claim_fold_after_rekey'), false);
$$;

-- 2. The provenance list ---------------------------------------------------------------------------
create table if not exists private.claim_folds_pending (
  source_id uuid primary key,
  destination_id uuid not null references auth.users (id) on delete cascade,
  part_ids uuid[] not null,
  person_ids uuid[] not null,
  created_at timestamptz not null default now()
);
create index if not exists claim_folds_pending_destination_idx on private.claim_folds_pending (destination_id);

alter table private.claim_folds_pending enable row level security;
revoke all on table private.claim_folds_pending from public, anon, authenticated, service_role;

comment on table private.claim_folds_pending is
  'GOO-1132: claims whose part and person folds wait for the worker (claim_fold_after_rekey on). '
  'The source''s part and person ids as the claim found them, before the re-own. Written by '
  'claim_anonymous_data, deleted by private.claim_fold_after_rekey. Ids only. Deleted by '
  'delete_app_data_goodparts and with the destination account. No client role.';

-- 3. The sealed part fold --------------------------------------------------------------------------
-- Replaces p_anchor, which must occur exactly once, with p_with.
create function pg_temp.goo1132_swap(p_def text, p_anchor text, p_with text)
returns text
language plpgsql
as $$
begin
  if (length(p_def) - length(replace(p_def, p_anchor, ''))) / length(p_anchor) <> 1 then
    raise exception 'GOO-1132: claim_fold_parts does not hold this anchor exactly once: %', left(p_anchor, 80);
  end if;
  return replace(p_def, p_anchor, p_with);
end;
$$;

do $$
declare
  v_def text := pg_get_functiondef('private.claim_fold_parts(uuid, uuid, jsonb)'::regprocedure);
begin
  v_def := pg_temp.goo1132_swap(v_def,
    'FUNCTION private.claim_fold_parts(p_source uuid, p_dest uuid, p_map jsonb)',
    'FUNCTION private.claim_fold_parts_sealed(p_dest uuid, p_map jsonb, p_carries jsonb)');

  v_def := pg_temp.goo1132_swap(v_def,
    E'declare\n',
    E'declare\n'
    || E'  -- GOO-1132: the claim re-owned the sources before this runs, so every row is p_dest''s.\n'
    || E'  -- The body''s "the source''s rows" filters read the destination''s; the caller checked which\n'
    || E'  -- of them came from the source (private.claim_fold_after_rekey).\n'
    || E'  p_source constant uuid := p_dest;\n');

  -- The carries, parsed and checked before any write.
  v_def := pg_temp.goo1132_swap(v_def,
    E'  perform private.claim_assert_fold_map(p_map, ''public.parts'', p_source, p_dest, false);\n',
    E'  perform private.claim_assert_fold_map(p_map, ''public.parts'', p_source, p_dest, false);\n'
    || E'  perform private.claim_assert_part_carries(p_dest, p_map, p_carries);\n');

  -- An edge whose two ends fold onto one part goes, whichever end was the source's. After the re-own
  -- an edge can join a claimed part to its own fold target directly (the destination's pipeline ran
  -- in between): only one end is in the map, and the self-relationship CHECK would roll the fold back.
  v_def := pg_temp.goo1132_swap(v_def,
    E'  delete from public.part_relationships pr\n'
    || E'   using _part_fold fs, _part_fold ft\n'
    || E'   where pr.user_id = p_source\n'
    || E'     and pr.source_part_id = fs.anon_id\n'
    || E'     and pr.target_part_id = ft.anon_id\n'
    || E'     and fs.target_id = ft.target_id;\n',
    E'  delete from public.part_relationships pr\n'
    || E'   where pr.user_id = p_source\n'
    || E'     and exists (select 1 from _part_fold f where f.anon_id in (pr.source_part_id, pr.target_part_id))\n'
    || E'     and coalesce((select f.target_id from _part_fold f where f.anon_id = pr.source_part_id), pr.source_part_id)\n'
    || E'       = coalesce((select f.target_id from _part_fold f where f.anon_id = pr.target_part_id), pr.target_part_id);\n');

  -- Only a snapshot that names a folded part is rewritten.
  v_def := pg_temp.goo1132_swap(v_def,
    E'    select id, snapshot from public.part_merge_history where user_id = p_source\n',
    E'    select id, snapshot from public.part_merge_history where user_id = p_source\n'
    || E'       and exists (select 1 from _part_fold f where strpos(snapshot::text, f.anon_id::text) > 0)\n');

  -- The carry: sealed forms and their plaintext from the worker, the rest from SQL as before.
  v_def := pg_temp.goo1132_swap(v_def,
    substr(v_def,
           position(E'  update public.parts t\n     set name_aliases = agg.aliases,' in v_def),
           position(E'   where t.id = agg.target_id;\n' in v_def)
             + length(E'   where t.id = agg.target_id;\n')
             - position(E'  update public.parts t\n     set name_aliases = agg.aliases,' in v_def)),
    E'  -- GOO-1132: the worker opened every input, merged it by the rules of claim_fold_parts and\n'
    || E'  -- sealed the result under the target''s key version (claim_assert_part_carries checked it).\n'
    || E'  -- Plaintext is written where the worker sent it, until step 15 drops it; a value it sent\n'
    || E'  -- sealed-only stays so. app.sealed_write keeps the sealed forms beside it (seal guard rule A).\n'
    || E'  perform set_config(''app.sealed_write'', ''on'', true);\n'
    || E'  update public.parts t\n'
    || E'     set name_aliases = c.name_aliases,\n'
    || E'         name_aliases_enc = c.name_aliases_enc,\n'
    || E'         alias_bidx = c.alias_bidx,\n'
    || E'         description = c.description,\n'
    || E'         description_enc = c.description_enc,\n'
    || E'         triggers = c.triggers,\n'
    || E'         triggers_enc = c.triggers_enc,\n'
    || E'         beliefs = c.beliefs,\n'
    || E'         beliefs_enc = c.beliefs_enc,\n'
    || E'         key_version = c.key_version,\n'
    || E'         role_category = case\n'
    || E'           when t.role_category_set_by = ''user'' then t.role_category\n'
    || E'           when agg.role_owned then agg.role_category\n'
    || E'           else t.role_category end,\n'
    || E'         role_category_set_by = case\n'
    || E'           when t.role_category_set_by = ''user'' or agg.role_owned then ''user''\n'
    || E'           else t.role_category_set_by end,\n'
    || E'         -- Whether the target had a description: its plaintext, or a sealed-only copy.\n'
    || E'         description_model_written_at = case when t.description is null and t.description_enc is null\n'
    || E'                                             then agg.description_model_written_at\n'
    || E'                                             else t.description_model_written_at end,\n'
    || E'         description_set_by = case\n'
    || E'           when t.description_set_by = ''user'' or agg.description_owned then ''user''\n'
    || E'           else t.description_set_by end,\n'
    || E'         first_seen = least(t.first_seen, agg.first_seen),\n'
    || E'         last_seen = greatest(t.last_seen, agg.last_seen),\n'
    || E'         updated_at = now()\n'
    || E'    from (\n'
    || E'      select f.target_id,\n'
    || E'             bool_or(a.role_category_set_by = ''user'') as role_owned,\n'
    || E'             bool_or(a.description_set_by = ''user'') as description_owned,\n'
    || E'             min(a.first_seen) as first_seen,\n'
    || E'             max(a.last_seen) as last_seen,\n'
    || E'             (array_agg(a.role_category order by (a.role_category_set_by = ''user'') desc,\n'
    || E'                                                 a.created_at, a.id))[1] as role_category,\n'
    || E'             (array_agg(a.description_model_written_at order by (a.description_set_by = ''user'') desc,\n'
    || E'                                               a.created_at, a.id))[1] as description_model_written_at\n'
    || E'        from _part_fold f\n'
    || E'        join public.parts a on a.id = f.anon_id\n'
    || E'       group by f.target_id\n'
    || E'    ) agg\n'
    || E'    join pg_temp._part_carry c on c.target_id = agg.target_id\n'
    || E'   where t.id = agg.target_id;\n'
    || E'  perform set_config(''app.sealed_write'', '''', true);\n');

  execute v_def;
end
$$;

drop function pg_temp.goo1132_swap(text, text, text);

-- The worker's carry for each target of a sealed part fold, parsed into pg_temp._part_carry. One
-- carry per distinct target and none for anything else. A sealed form is complete or refused
-- (22023 sealed_form_incomplete): a key version; the aliases' plaintext, ciphertext and index;
-- and for description, triggers and beliefs a ciphertext wherever there is a plaintext (a null
-- plaintext beside a ciphertext is sealed-only, which the carry keeps). The version must be the
-- target's, or the target must have none (40001 stale_key_version): seal guard rule C refuses a
-- version change that keeps any old sealed value, and the carry rewrites only these columns.
create or replace function private.claim_assert_part_carries(p_dest uuid, p_map jsonb, p_carries jsonb)
returns void
language plpgsql
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
declare
  v_bad boolean;
begin
  if jsonb_typeof(p_carries) is distinct from 'array'
     or exists (select 1 from jsonb_array_elements(p_carries) c
                 where jsonb_typeof(c) is distinct from 'object' or c->>'target_id' is null) then
    raise exception 'claim_fold_map_invalid'
      using errcode = 'P0001', detail = 'the carries are not an array of {target_id, ...}';
  end if;

  create temporary table _part_carry on commit drop as
    select (c->>'target_id')::uuid as target_id,
           (c->>'key_version')::integer as key_version,
           case when jsonb_typeof(c->'name_aliases') = 'array'
                then array(select x from jsonb_array_elements_text(c->'name_aliases') with ordinality as u(x, n) order by n)
           end as name_aliases,
           decode(c->>'name_aliases_enc', 'hex') as name_aliases_enc,
           case when jsonb_typeof(c->'alias_bidx') = 'array'
                then array(select decode(x, 'hex') from jsonb_array_elements_text(c->'alias_bidx') with ordinality as u(x, n) order by n)
           end as alias_bidx,
           c->>'description' as description,
           decode(c->>'description_enc', 'hex') as description_enc,
           case when jsonb_typeof(c->'triggers') = 'array'
                then array(select x from jsonb_array_elements_text(c->'triggers') with ordinality as u(x, n) order by n)
           end as triggers,
           decode(c->>'triggers_enc', 'hex') as triggers_enc,
           case when jsonb_typeof(c->'beliefs') = 'array'
                then array(select x from jsonb_array_elements_text(c->'beliefs') with ordinality as u(x, n) order by n)
           end as beliefs,
           decode(c->>'beliefs_enc', 'hex') as beliefs_enc
      from jsonb_array_elements(p_carries) c;

  select (select count(*) <> count(distinct target_id) from _part_carry)
      or exists (select 1 from jsonb_array_elements(p_map) e
                  where not exists (select 1 from _part_carry c where c.target_id = (e->>'target_id')::uuid))
      or exists (select 1 from _part_carry c
                  where not exists (select 1 from jsonb_array_elements(p_map) e
                                     where (e->>'target_id')::uuid = c.target_id))
    into v_bad;
  if v_bad then
    raise exception 'claim_fold_map_invalid'
      using errcode = 'P0001', detail = 'the carries do not name each target of the part map once';
  end if;

  perform private.sealed_form(c.key_version,
            c.name_aliases is not null and c.name_aliases_enc is not null and c.alias_bidx is not null
            and (c.description is null or c.description_enc is not null)
            and (c.triggers is null or c.triggers_enc is not null)
            and (c.beliefs is null or c.beliefs_enc is not null),
            true)
     from _part_carry c;

  if exists (select 1 from _part_carry c join public.parts t on t.id = c.target_id
              where t.user_id = p_dest and t.key_version is not null and t.key_version <> c.key_version) then
    raise exception 'stale_key_version' using errcode = '40001',
      detail = 'a fold target is under another key version than its carry';
  end if;
end;
$$;

-- 4. The worker's call -----------------------------------------------------------------------------
-- p_versions is {"parts": {id: xmin}, "persons": {id: xmin}, "suggestions": {id: xmin}}: every
-- destination part, person and open "new part" suggestion the worker read, as it read them. Returns 'folded', 'not_pending' (nothing to do: already folded, or never
-- pending) or 'delete_begun' (an entry delete is under way: try again next pass).
create or replace function private.claim_fold_after_rekey(
  p_source uuid, p_dest uuid, p_versions jsonb,
  p_part_map jsonb, p_part_carries jsonb, p_person_map jsonb, p_refill_map jsonb)
returns text
language plpgsql
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
declare
  v_pending private.claim_folds_pending;
  v_bad boolean;
begin
  perform public.lock_account_for_write(p_dest);
  if exists (select 1 from public.entries where user_id = p_dest and deleting_at is not null) then
    return 'delete_begun';
  end if;
  select * into v_pending from private.claim_folds_pending
   where source_id = p_source and destination_id = p_dest
     for update;
  if not found then
    return 'not_pending';
  end if;

  -- The whole read set, as the worker read it: every part, person and open "new part" suggestion
  -- of the destination's, by id and xmin. Not only the mapped rows: a part that matched nothing,
  -- or one only the refill reads, can be renamed into a match meanwhile, and a row added or deleted
  -- changes what the maps should hold. Any difference means the maps are stale: the worker re-reads
  -- and retries next pass. Checked under the account lock taken above, so it holds to the apply.
  if jsonb_typeof(p_versions -> 'parts') is distinct from 'object'
     or jsonb_typeof(p_versions -> 'persons') is distinct from 'object'
     or jsonb_typeof(p_versions -> 'suggestions') is distinct from 'object' then
    raise exception 'claim_fold_map_invalid'
      using errcode = 'P0001', detail = 'the read set is not {parts, persons, suggestions} of {id: xmin}';
  end if;
  select (select coalesce(jsonb_object_agg(p.id, p.xmin::text), '{}'::jsonb)
            from public.parts p where p.user_id = p_dest) is distinct from (p_versions -> 'parts')
      or (select coalesce(jsonb_object_agg(p.id, p.xmin::text), '{}'::jsonb)
            from public.persons p where p.user_id = p_dest) is distinct from (p_versions -> 'persons')
      or (select coalesce(jsonb_object_agg(s.id, s.xmin::text), '{}'::jsonb)
            from public.part_suggestions s
           where s.user_id = p_dest and s.status = 'open' and s.existing_part_id is null)
         is distinct from (p_versions -> 'suggestions')
    into v_bad;
  if v_bad then
    raise exception 'claim_fold_stale' using errcode = '40001',
      detail = 'a part, person or open suggestion changed, appeared or went since the worker read it';
  end if;

  -- Sources came from the source account; targets did not.
  if exists (select 1 from jsonb_array_elements(p_part_map) e
              where not (e->>'source_id')::uuid = any(v_pending.part_ids)
                 or (e->>'target_id')::uuid = any(v_pending.part_ids))
     or exists (select 1 from jsonb_array_elements(p_person_map) e
                 where not (e->>'source_id')::uuid = any(v_pending.person_ids)
                    or (e->>'target_id')::uuid = any(v_pending.person_ids)) then
    raise exception 'claim_fold_map_invalid'
      using errcode = 'P0001', detail = 'a map folds a row that did not come from the claimed source, or into one that did';
  end if;

  -- As the claim does around its own folds.
  perform set_config('app.part_corrections', 'rpc', true);
  perform private.claim_fold_parts_sealed(p_dest, p_part_map, p_part_carries);
  perform private.claim_fold_persons(p_dest, p_dest, p_person_map);
  perform private.claim_refill_suggestions(p_dest, p_refill_map);
  perform set_config('app.part_corrections', '', true);

  delete from private.claim_folds_pending where source_id = p_source;
  return 'folded';
end;
$$;

revoke all on function private.claim_fold_after_rekey_on() from public, anon, authenticated, service_role;
revoke all on function private.claim_fold_parts_sealed(uuid, jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function private.claim_assert_part_carries(uuid, jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function private.claim_fold_after_rekey(uuid, uuid, jsonb, jsonb, jsonb, jsonb, jsonb)
  from public, anon, authenticated, service_role;

-- The claimed account's merge snapshots name their owner inside the jsonb: undo_merge re-inserts
-- those rows verbatim, so a snapshot still naming the source fails on the auth.users FK once the
-- claim deletes it. claim_fold_parts rewrites that with the ids; when the claim leaves the fold to
-- the worker it rewrites only the owner, here, for every one of the source's snapshots. Part ids are
-- unchanged (nothing folded yet; the worker's fold maps them later). The same named fields as
-- claim_fold_parts, and a key that is not there is not added.
create or replace function private.claim_snapshot_reown(p_source uuid, p_dest uuid)
returns void
language sql
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
  update public.part_merge_history h
     set snapshot = h.snapshot
       || case when h.snapshot ? 'primary' then jsonb_build_object('primary',
            (h.snapshot->'primary') || jsonb_build_object('user_id', to_jsonb(p_dest))) else '{}'::jsonb end
       || case when h.snapshot ? 'secondary' then jsonb_build_object('secondary',
            (h.snapshot->'secondary') || jsonb_build_object('user_id', to_jsonb(p_dest))) else '{}'::jsonb end
       || case when jsonb_typeof(h.snapshot->'entry_parts') = 'array' then jsonb_build_object('entry_parts',
            coalesce((select jsonb_agg(e || jsonb_build_object('user_id', to_jsonb(p_dest)) order by n)
                        from jsonb_array_elements(h.snapshot->'entry_parts') with ordinality as x(e, n)), '[]'::jsonb))
          else '{}'::jsonb end
       || case when jsonb_typeof(h.snapshot->'relationships') = 'array' then jsonb_build_object('relationships',
            coalesce((select jsonb_agg(r || jsonb_build_object('user_id', to_jsonb(p_dest)) order by n)
                        from jsonb_array_elements(h.snapshot->'relationships') with ordinality as x(r, n)), '[]'::jsonb))
          else '{}'::jsonb end
   where h.user_id = p_source;
$$;
revoke all on function private.claim_snapshot_reown(uuid, uuid) from public, anon, authenticated, service_role;

-- 5. The claim skips its folds when the switch is on -------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_parts constant text :=
    E'  perform private.claim_fold_parts(v_anon, v_uid, private.claim_part_fold_map(v_anon, v_uid));\n';
  v_persons constant text :=
    E'  perform private.claim_fold_persons(v_anon, v_uid, private.claim_person_fold_map(v_anon, v_uid));\n';
  v_refill constant text :=
    E'  perform private.claim_refill_suggestions(v_uid, private.claim_suggestion_refill_map(v_uid));\n';
  v_decl constant text := E'  v_uid  uuid := auth.uid();\n';
begin
  if position('private.claim_folds_pending' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_parts, ''))) / length(v_parts) <> 1
     or (length(v_def) - length(replace(v_def, v_persons, ''))) / length(v_persons) <> 1
     or (length(v_def) - length(replace(v_def, v_refill, ''))) / length(v_refill) <> 1 then
    raise exception 'claim_anonymous_data: a fold call is not there exactly once';
  end if;
  if (length(v_def) - length(replace(v_def, v_decl, ''))) / length(v_decl) <> 1 then
    raise exception 'claim_anonymous_data: the v_uid declaration is not there exactly once';
  end if;
  -- The switch is read once, as the claim starts: under READ COMMITTED a second read could see a
  -- toggle committed in between and split one claim across both paths (folds skipped, refill run).
  v_def := replace(v_def, v_decl, v_decl
    || E'  v_fold_after_rekey constant boolean := private.claim_fold_after_rekey_on();  -- GOO-1132\n');
  v_def := replace(v_def, v_parts,
       E'  -- GOO-1132: with claim_fold_after_rekey on (step 15), the worker folds after the rekey, from\n'
    || E'  -- both accounts'' opened names. The claim records which parts and persons were the source''s.\n'
    || E'  if v_fold_after_rekey then\n'
    || E'    insert into private.claim_folds_pending (source_id, destination_id, part_ids, person_ids)\n'
    || E'    values (v_anon, v_uid,\n'
    || E'            array(select p.id from public.parts p where p.user_id = v_anon order by p.id),\n'
    || E'            array(select p.id from public.persons p where p.user_id = v_anon order by p.id))\n'
    || E'    on conflict (source_id) do nothing;\n'
    || E'    perform private.claim_snapshot_reown(v_anon, v_uid);\n'
    || E'  else\n'
    || '  ' || v_parts);
  v_def := replace(v_def, v_persons, '  ' || v_persons || E'  end if;\n');
  v_def := replace(v_def, v_refill,
       E'  if not v_fold_after_rekey then\n'
    || '  ' || v_refill
    || E'  end if;\n');
  execute v_def;
end
$$;

-- 6. delete_app_data_goodparts deletes the destination's pending folds -------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure);
  v_anchor constant text := E'  delete from private.claim_sealed_reowns where destination_id = p_uid;\n';
  v_splice constant text := v_anchor
    || E'  -- GOO-1132: claims whose folds wait for the worker.\n'
    || E'  delete from private.claim_folds_pending where destination_id = p_uid;\n';
begin
  if position('delete from private.claim_folds_pending where destination_id = p_uid' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'delete_app_data_goodparts: the claim_sealed_reowns delete anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 7. A claim_rekey waits for its fold ----------------------------------------------------------------
create or replace function private.claim_rekey_waits_for_listed_rows()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  if new.artifact_kind = 'claim_rekey' and old.erased_at is null and new.erased_at is not null
     and (exists (select 1 from private.claim_sealed_reowns r where r.source_id::text = new.artifact_ref)
          -- GOO-1132: an event whose old name the source's key sealed, not yet applied.
          or exists (select 1 from private.name_events e where e.key_user_id::text = new.artifact_ref)
          -- GOO-1132: a fold the worker has not applied; it opens the source's names.
          or exists (select 1 from private.claim_folds_pending f where f.source_id::text = new.artifact_ref)) then
    -- Still sealed under the source's key: its key must outlive the reseal, the rename drain and
    -- the fold. Not an error, and not charged: the drain simply runs the rekey again next pass. An
    -- operator giving up on a row deletes its listing first, accepting that its sealed-only values
    -- are lost.
    raise warning 'claim_rekey kept outstanding: its source still has rows listed, name events or a fold pending';
    new.erased_at := null;
    new.settled_as := old.settled_as;
  end if;
  return new;
end;
$function$;
revoke all on function private.claim_rekey_waits_for_listed_rows() from public, anon, authenticated, service_role;

comment on function private.claim_rekey_waits_for_listed_rows() is
  'GOO-1154, GOO-1132: keeps a claim_rekey row outstanding (erased_at null, uncharged) while '
  'private.claim_sealed_reowns still lists rows under its source, private.name_events still holds an '
  'event keyed to it, or private.claim_folds_pending still holds its fold, so the source''s '
  'content_key is not shredded under them.';

reset statement_timeout;
reset lock_timeout;
