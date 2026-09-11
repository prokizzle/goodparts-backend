-- User-facing part management RPCs: rename, delete, and merge parts.
--
-- These are the client-callable, owner-scoped counterparts to the worker's
-- automatic part maintenance. Each is SECURITY DEFINER (so it can run the
-- multi-table merge relationally in one implicit transaction) but hard-gated on
-- auth.uid() and owner-scoped on EVERY statement (user_id = v_uid), so a caller
-- can never touch another user's parts, edges, or detections.
--
--   rename_part  — rename a part; recomputes canonical_name exactly like the
--                  worker. If the new canonical collides with a DIFFERENT owned
--                  part it does NOT mutate and instead SIGNALS a merge (returns
--                  collision = true + the other part's id) rather than letting
--                  the UNIQUE(user_id, canonical_name) index raise 23505.
--   delete_part  — delete a part; relies on the schema FK actions (entry_parts
--                  ON DELETE SET NULL keeps detection history, part_relationships
--                  ON DELETE CASCADE drops its edges).
--   merge_parts  — fold a secondary part into a primary survivor (ports the
--                  Firestore performMerge steps to relational SQL): repoint
--                  detections + dedup, fold/repoint relationship edges (dropping
--                  self-loops, collapsing UNIQUE collisions with greatest
--                  strength), sum frequency, widen first/last_seen, delete the
--                  secondary, then write the merged metadata onto the primary.
--
-- This migration is function-only (CREATE OR REPLACE FUNCTION + REVOKE/GRANT; no
-- ALTER TABLE / CREATE INDEX), so it takes no heavy locks. squawk 2.57.0 still
-- raises require-timeout-settings on the CREATE statements, and the
-- migration-lint CI (added after submit_entry/reanalyze_entry, which predate it
-- and were grandfathered in) fails on that warning — so we bound the migration
-- transaction like the seed_prompts migration does. SET LOCAL scopes both
-- bounds to this migration's transaction (assume_in_transaction) so they revert
-- at COMMIT and never leak onto the pooled connection.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- ---------------------------------------------------------------------------
-- canonicalize_part_name — the SQL port of worker/src/util.ts
-- (stripRoleSuffix + canonicalize). IMMUTABLE + owner-only: it is called ONLY
-- by the SECURITY DEFINER RPCs below (so it runs as owner and needs no grant to
-- authenticated), and it recomputes canonical_name IDENTICALLY to analyze.ts /
-- map-relationships.ts so a rename lands on the same canonical the worker would.
-- ---------------------------------------------------------------------------
create or replace function public.canonicalize_part_name(p_name text)
returns text
language plpgsql
immutable
set search_path = public, pgmq, extensions
as $$
declare
  v        text := coalesce(p_name, '');
  v_before text;
  i        integer;
begin
  -- stripRoleSuffix: iteratively strip a trailing/inner "(ROLE)" with its
  -- surrounding whitespace, case-insensitively, re-scanning after each removal
  -- so adjacent suffixes like "Name (EXILE)(MANAGER)" collapse (bounded to 10
  -- iterations to mirror the TS `for (i < 10)` loop). The single alternation
  -- with the global flag reproduces the TS per-role inner loop.
  for i in 1..10 loop
    v_before := v;
    v := regexp_replace(
           v,
           '\s*\((PROTECTOR|EXILE|FIREFIGHTER|MANAGER|SELF|UNKNOWN)\)\s*',
           '', 'gi');
    exit when v = v_before;
  end loop;
  v := btrim(v);                             -- matches TS `.trim()`

  -- canonicalize (order matters — lowercase BEFORE the a-z0-9 class strip):
  v := lower(v);
  v := regexp_replace(v, '[^a-z0-9]+', '_', 'g');  -- non-alphanumeric runs -> '_'
  v := regexp_replace(v, '^_+|_+$', '', 'g');      -- trim leading/trailing '_'
  return v;                                        -- '' = non-canonicalizable
end;
$$;

-- Owner-only helper: never exposed to clients (only the SECURITY DEFINER RPCs
-- call it, as owner). NOT granted to authenticated.
revoke all on function public.canonicalize_part_name(text) from public, anon;

-- ---------------------------------------------------------------------------
-- rename_part — rename a part, recomputing canonical_name. On a canonical
-- collision with a different owned part it SIGNALS a merge (never a 23505).
-- Returns exactly one row.
-- ---------------------------------------------------------------------------
create or replace function public.rename_part(p_part_id uuid, p_name text)
returns table (id uuid, canonical_name text, collision boolean, collision_part_id uuid)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid       uuid := auth.uid();
  v_name      text;
  v_canonical text;
  v_other_id  uuid;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Bound the input before the 10-pass canonicalize (client names are short;
  -- 200 chars is generous) so a hostile multi-MB string can't burn CPU.
  v_name := btrim(left(coalesce(p_name, ''), 200));
  if v_name = '' then
    raise exception 'empty_part_name' using errcode = '22023';
  end if;

  v_canonical := public.canonicalize_part_name(v_name);
  if v_canonical = '' then
    -- Non-canonicalizable (e.g. all punctuation / bare role suffix), mirrors the
    -- worker's `if (!cn) continue`.
    raise exception 'invalid_part_name' using errcode = '22023';
  end if;

  -- Load the target part (owner-scoped).
  perform 1 from public.parts p where p.id = p_part_id and p.user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;

  -- Collision case (load-bearing): a DIFFERENT owned part already holds this
  -- canonical. Do NOT mutate and do NOT let the UNIQUE(user_id, canonical_name)
  -- index raise — return collision = true + that part's id so the client can
  -- offer to merge into it.
  select p.id into v_other_id
    from public.parts p
    where p.user_id = v_uid
      and p.canonical_name = v_canonical
      and p.id <> p_part_id
    limit 1;

  if v_other_id is not null then
    return query select p_part_id, v_canonical, true, v_other_id;
    return;
  end if;

  -- No collision (the only same-canonical row is this part itself, e.g. a
  -- case-only or role-suffix-only edit): perform the rename.
  update public.parts
    set name = v_name, canonical_name = v_canonical, updated_at = now()
    where public.parts.id = p_part_id and public.parts.user_id = v_uid;
  -- The part may have been deleted concurrently between the existence check and
  -- here — a 0-row UPDATE must not report a successful rename.
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;

  return query select p_part_id, v_canonical, false, null::uuid;
end;
$$;

revoke all     on function public.rename_part(uuid, text) from public, anon;
grant  execute on function public.rename_part(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- delete_part — delete an owned part. Schema FK actions do the cleanup:
-- entry_parts.part_id is ON DELETE SET NULL (detection history survives with
-- its denormalized name/role_category), part_relationships source/target are
-- both ON DELETE CASCADE (every edge touching the part is removed).
-- ---------------------------------------------------------------------------
create or replace function public.delete_part(p_part_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  delete from public.parts
    where id = p_part_id and user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;
end;
$$;

revoke all     on function public.delete_part(uuid) from public, anon;
grant  execute on function public.delete_part(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- merge_parts — fold p_secondary_part_id into the surviving p_primary_part_id.
-- Relational port of the Firestore performMerge. All statements owner-scoped.
-- Folds MUST precede the secondary delete (part_relationships FKs are ON DELETE
-- CASCADE, so deleting the secondary first would drop the very edges being
-- merged); the primary's new canonical is written only AFTER the secondary row
-- is gone so the two can't transiently collide on UNIQUE(user_id, canonical_name).
--
-- NOTE (relational divergence from Firestore): the Supabase parts table has no
-- emotions/behaviors/strategies/sensations/sentiment/intensity/quote columns
-- (those live per-instance on entry_parts), so the Firestore "Step 1 metadata
-- array/sentiment/intensity/quote merge" DOES NOT apply — the merge only touches
-- name/canonical_name/description/role_category/frequency/first_seen/last_seen.
-- Returns the surviving primary part id.
-- ---------------------------------------------------------------------------
create or replace function public.merge_parts(
  p_primary_part_id   uuid,
  p_secondary_part_id uuid,
  p_name              text default null,
  p_description       text default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid              uuid := auth.uid();
  v_primary          public.parts;
  v_secondary        public.parts;
  v_merged_name      text;
  v_merged_canonical text;
  v_sec_frequency    integer;
  v_sec_first_seen   timestamptz;
  v_sec_last_seen    timestamptz;
  v_sec_description  text;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  if p_primary_part_id = p_secondary_part_id then
    raise exception 'cannot_merge_self' using errcode = 'P0001';
  end if;

  -- Lock BOTH rows up front, owner-scoped, in a deterministic (id) order: the
  -- worker concurrently upserts parts (frequency/last_seen), so serializing the
  -- merge against those writes avoids lost updates; the id ordering keeps two
  -- racing merges of the same pair from deadlocking.
  perform 1 from public.parts
    where id in (p_primary_part_id, p_secondary_part_id) and user_id = v_uid
    order by id
    for update;

  -- Load BOTH rows (now locked & current), owner-scoped; either missing -> raise.
  select * into v_primary
    from public.parts
    where id = p_primary_part_id and user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;

  select * into v_secondary
    from public.parts
    where id = p_secondary_part_id and user_id = v_uid;
  if not found then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;

  -- Capture the secondary's frequency / first_seen / last_seen / description
  -- BEFORE it is deleted; these feed the primary's merged metadata.
  v_sec_frequency   := v_secondary.frequency;
  v_sec_first_seen  := v_secondary.first_seen;
  v_sec_last_seen   := v_secondary.last_seen;
  v_sec_description := v_secondary.description;

  v_merged_name      := coalesce(nullif(btrim(left(p_name, 200)), ''), v_primary.name);
  v_merged_canonical := public.canonicalize_part_name(v_merged_name);
  if v_merged_canonical = '' then
    raise exception 'invalid_part_name' using errcode = '22023';
  end if;

  -- Guard the merged name against a THIRD owned part (not the two being merged):
  -- writing that canonical onto the primary in STEP 7 would otherwise raise 23505
  -- on UNIQUE(user_id, canonical_name). Checked BEFORE any mutation, so a
  -- collision leaves the whole merge a clean no-op (client re-prompts with
  -- another name / merges into that third part instead).
  perform 1 from public.parts
    where user_id = v_uid
      and canonical_name = v_merged_canonical
      and id not in (p_primary_part_id, p_secondary_part_id);
  if found then
    raise exception 'merged_name_collision' using errcode = 'P0001';
  end if;

  -- STEP 1 — entry_parts repoint + dedup.
  -- Repoint the secondary's detections onto the primary and relabel them
  -- (mirrors Firestore batch.update({ partId, name })).
  update public.entry_parts
    set part_id = p_primary_part_id, name = v_merged_name
    where part_id = p_secondary_part_id and user_id = v_uid;

  -- Dedup: an entry that already held a primary detection now has two rows for
  -- the same (entry_id, primary). Keep the earliest (min created_at, then min
  -- id) survivor per (entry_id, part_id); delete the rest. (No UNIQUE on
  -- entry_parts today, so the repoint can't raise — this future-proofs and
  -- avoids the same part appearing twice in one entry.)
  delete from public.entry_parts ep
    where ep.user_id = v_uid
      and ep.part_id = p_primary_part_id
      and exists (
        select 1 from public.entry_parts keep
        where keep.user_id  = v_uid
          and keep.part_id  = p_primary_part_id
          and keep.entry_id = ep.entry_id
          and (keep.created_at, keep.id) < (ep.created_at, ep.id)
      );

  -- STEP 2 — part_relationships, OUTGOING (secondary as source).
  -- (a) self-loop: secondary->primary would become primary->primary -> delete.
  delete from public.part_relationships
    where user_id = v_uid
      and source_part_id = p_secondary_part_id
      and target_part_id = p_primary_part_id;

  -- (b) UNIQUE(user_id, source, target) collision: primary already has
  --     primary->target -> fold into it with the greater strength, then delete
  --     the redundant secondary edge.
  update public.part_relationships pr
    set strength = greatest(pr.strength, sec.strength)
    from public.part_relationships sec
    where pr.user_id        = v_uid
      and pr.source_part_id = p_primary_part_id
      and sec.user_id        = v_uid
      and sec.source_part_id = p_secondary_part_id
      and sec.target_part_id = pr.target_part_id;

  delete from public.part_relationships
    where user_id = v_uid
      and source_part_id = p_secondary_part_id
      and target_part_id in (
        select target_part_id from public.part_relationships
        where user_id = v_uid and source_part_id = p_primary_part_id
      );

  -- (c) plain repoint of the remaining secondary-source edges (deletes + folds
  --     above ran first, so neither the CHECK nor the UNIQUE index is tripped).
  update public.part_relationships
    set source_part_id = p_primary_part_id
    where user_id = v_uid and source_part_id = p_secondary_part_id;

  -- STEP 3 — part_relationships, INCOMING (secondary as target).
  -- (a) self-loop: primary->secondary would become primary->primary -> delete.
  delete from public.part_relationships
    where user_id = v_uid
      and source_part_id = p_primary_part_id
      and target_part_id = p_secondary_part_id;

  -- (b) UNIQUE collision: source already has source->primary -> fold with the
  --     greater strength, then delete the redundant secondary-target edge.
  update public.part_relationships pr
    set strength = greatest(pr.strength, sec.strength)
    from public.part_relationships sec
    where pr.user_id        = v_uid
      and pr.target_part_id = p_primary_part_id
      and sec.user_id        = v_uid
      and sec.target_part_id = p_secondary_part_id
      and sec.source_part_id = pr.source_part_id;

  delete from public.part_relationships
    where user_id = v_uid
      and target_part_id = p_secondary_part_id
      and source_part_id in (
        select source_part_id from public.part_relationships
        where user_id = v_uid and target_part_id = p_primary_part_id
      );

  -- (c) plain repoint of the remaining secondary-target edges.
  update public.part_relationships
    set target_part_id = p_primary_part_id
    where user_id = v_uid and target_part_id = p_secondary_part_id;

  -- STEP 6 — delete the absorbed secondary. All its edges are already folded/
  -- repointed and its detections already moved, so the FK CASCADE / SET NULL
  -- remove nothing further. Deleted BEFORE the primary's canonical is rewritten
  -- so the merged canonical can't transiently collide with the still-present
  -- secondary on UNIQUE(user_id, canonical_name).
  delete from public.parts
    where id = p_secondary_part_id and user_id = v_uid;

  -- STEP 7 — write merged metadata onto the surviving primary.
  -- STEP 4 (frequency sum) + STEP 5 (least/greatest first/last_seen, which skip
  -- NULLs in Postgres) are folded into this UPDATE. role_category is kept from
  -- the primary; there are no array/sentiment/intensity/quote columns to merge.
  update public.parts
    -- Reference the row's LIVE (locked) columns, not the v_primary snapshot, so
    -- frequency/first_seen/last_seen fold onto the current values. LEAST/GREATEST
    -- IGNORE nulls in Postgres (result is null only if ALL args are null), so a
    -- null first_seen/last_seen on either side keeps the other's value.
    set name           = v_merged_name,
        canonical_name = v_merged_canonical,
        description    = coalesce(nullif(btrim(left(p_description, 2000)), ''),
                                  public.parts.description, v_sec_description),
        frequency      = coalesce(public.parts.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_seen     = least(public.parts.first_seen, v_sec_first_seen),
        last_seen      = greatest(public.parts.last_seen, v_sec_last_seen),
        updated_at     = now()
    where id = p_primary_part_id and user_id = v_uid;

  return p_primary_part_id;
end;
$$;

revoke all     on function public.merge_parts(uuid, uuid, text, text) from public, anon;
grant  execute on function public.merge_parts(uuid, uuid, text, text) to authenticated;
