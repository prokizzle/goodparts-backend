-- GOO-607 — Visits: a check-in with one named part, or a self-finding practice (GOO-705).
--
-- ONE TABLE, TWO KINDS. A part Visit ('part') names a part, cites an unblending prompt
-- (backend/supabase/manifests/unblending-prompts.json, GOO-608), and may carry a stance label
-- and a note. A self-finding practice ('self_finding') names no part, because Self is not a part
-- (apps/goodparts/context/decisions/017-self-is-not-a-part.md). It cites a self-finding prompt
-- (apps/goodparts/src/services/selfFindingPrompts.ts) and may carry a short label. The kind
-- constraint holds that shape, so no row can make Self look like a part.
--
-- LABELS, NOT SCORES. `stance` uses entry_parts.stance's vocabulary (GOO-377). There is no
-- aggregate or score column (decision 018): the chronology of stance is the signal.
--
-- WHAT TOUCHES IT.
--   * merge_parts repoints the secondary's Visits to the survivor and records their ids;
--     undo_merge points them back. part_id cascades on delete, so without the repoint a merge
--     would delete the user's notes with the absorbed part.
--   * claim_anonymous_data folds Visits with their parts and re-owns them with the account.
--   * delete_part and delete_account: the cascades on part_id and user_id remove them, as they
--     do the rest of a part's or an account's rows.
--   * The withdrawal gate: create_visit refuses new collection once the account has withdrawn
--     it (GOO-684). list_visits is a read, and reads stay open.
--
-- WHY THE THREE FUNCTIONS ARE RESTATED IN FULL. PL/pgSQL bodies cannot be patched. Each is the
-- current effective definition copied verbatim, with only the GOO-607 lines added:
--   claim_anonymous_data  20260925000002_claim_leaves_leased_messages_to_the_worker.sql
--   merge_parts           20260920000019_part_corrections.sql
--   undo_merge            20260920000019_part_corrections.sql
-- CREATE OR REPLACE keeps their existing grants.
--
-- NO ARCHIVE REFUSAL. The HER-136 spec refuses Visits on archived parts; GoodParts parts have no
-- archive state (init_schema.sql), so there is nothing to refuse.

set lock_timeout = '5s';
set statement_timeout = '30s';

create table public.part_visits (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users(id) on delete cascade,
  kind         text not null check (kind in ('part', 'self_finding')),
  part_id      uuid references public.parts(id) on delete cascade,
  prompt_id    text not null check (prompt_id <> ''),
  stance       text check (stance in ('blended', 'critical', 'observing', 'curious', 'compassionate')),
  label        text check (char_length(label) between 1 and 80),
  note         text check (char_length(note) between 1 and 2000),
  started_at   timestamptz not null,
  completed_at timestamptz not null,
  client_key   text check (char_length(client_key) between 1 and 200),
  created_at   timestamptz not null default now(),
  constraint part_visits_kind_shape check (
    (kind = 'part' and part_id is not null and label is null)
    or (kind = 'self_finding' and part_id is null and stance is null)
  ),
  constraint part_visits_completed_after_start check (completed_at >= started_at)
);

create index part_visits_user_completed_idx on public.part_visits (user_id, completed_at desc);
create index part_visits_part_idx on public.part_visits (part_id, completed_at desc) where part_id is not null;
create unique index part_visits_client_key_idx on public.part_visits (user_id, client_key) where client_key is not null;

alter table public.part_visits enable row level security;

-- The prompts a Visit of each kind may cite. The ids are restated here because SQL cannot read
-- the manifest; backend/scripts/visit-prompt-ids.test.mjs fails if they differ from
-- unblending-prompts.json (part) or selfFindingPrompts.ts (self_finding). Change all three
-- together, in a new migration that replaces this function.
create or replace function public.visit_prompt_ids(p_kind text)
returns text[]
language sql
immutable
set search_path = public
as $$
  select case p_kind
    when 'part' then array['unblend-protector-space', 'unblend-exile-hear', 'unblend-manager-feel', 'unblend-firefighter-douse', 'unblend-unknown-name']
    when 'self_finding' then array['body-settle', 'breath-space', 'curious-witness', 'who-notices', 'gentle-distance', 'ready-enough', 'kindness']
    else array[]::text[]
  end;
$$;

create or replace function public.create_visit(
  p_kind         text,
  p_part_id      uuid,
  p_prompt_id    text,
  p_started_at   timestamptz,
  p_completed_at timestamptz,
  p_stance       text default null,
  p_label        text default null,
  p_note         text default null,
  p_client_key   text default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid   uuid := auth.uid();
  v_id    uuid;
  v_label text := nullif(btrim(p_label), '');
  v_note  text := nullif(btrim(p_note), '');
  v_key   text := nullif(btrim(p_client_key), '');
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- Serialised against claim_anonymous_data and merge_parts, which move Visits (GOO-594).
  perform public.lock_account_for_write(v_uid);
  -- New collection, so the withdrawal gate applies, as it does to every admit RPC (GOO-684).
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  -- A retry of a Visit that already landed answers with the same row.
  if v_key is not null then
    select id into v_id from public.part_visits where user_id = v_uid and client_key = v_key;
    if found then
      return v_id;
    end if;
  end if;

  if p_kind is null or p_kind not in ('part', 'self_finding') then
    raise exception 'invalid_visit_kind' using errcode = '22023';
  end if;
  if p_prompt_id is null or not (p_prompt_id = any (public.visit_prompt_ids(p_kind))) then
    raise exception 'invalid_visit_prompt' using errcode = '22023';
  end if;
  if p_started_at is null or p_completed_at is null or p_completed_at < p_started_at
     or p_completed_at > now() + interval '5 minutes' then
    raise exception 'invalid_visit_times' using errcode = '22023';
  end if;
  if p_stance is not null and p_stance not in ('blended', 'critical', 'observing', 'curious', 'compassionate') then
    raise exception 'invalid_visit_stance' using errcode = '22023';
  end if;
  if char_length(v_label) > 80 or char_length(v_note) > 2000 or char_length(v_key) > 200 then
    raise exception 'visit_field_too_long' using errcode = '22001';
  end if;

  if p_kind = 'part' then
    if v_label is not null then
      raise exception 'invalid_visit_shape' using errcode = '22023';
    end if;
    if p_part_id is null
       or not exists (select 1 from public.parts where id = p_part_id and user_id = v_uid) then
      raise exception 'part_not_found' using errcode = 'P0002';
    end if;
  elsif p_part_id is not null or p_stance is not null then
    -- A self-finding practice names no part and takes no stance: Self is not a part (017).
    raise exception 'invalid_visit_shape' using errcode = '22023';
  end if;

  insert into public.part_visits
    (user_id, kind, part_id, prompt_id, stance, label, note, started_at, completed_at, client_key)
  values
    (v_uid, p_kind, p_part_id, p_prompt_id, p_stance, v_label, v_note, p_started_at, p_completed_at, v_key)
  returning id into v_id;
  return v_id;
end;
$$;

-- The caller's Visits, newest first: one part's, or every Visit when p_part_id is null. A read,
-- so it stays open after a withdrawal of collection (GOO-669).
create or replace function public.list_visits(p_part_id uuid default null, p_limit integer default 50)
returns table (
  id uuid, kind text, part_id uuid, prompt_id text, stance text, label text, note text,
  started_at timestamptz, completed_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  return query
    select v.id, v.kind, v.part_id, v.prompt_id, v.stance, v.label, v.note, v.started_at, v.completed_at
      from public.part_visits v
     where v.user_id = v_uid
       and (p_part_id is null or v.part_id = p_part_id)
     order by v.completed_at desc, v.id
     limit least(greatest(coalesce(p_limit, 50), 1), 200);
end;
$$;

revoke all on table public.part_visits from public, anon, authenticated;
revoke all on function public.visit_prompt_ids(text) from public, anon, authenticated;
revoke all on function public.create_visit(text, uuid, text, timestamptz, timestamptz, text, text, text, text) from public, anon, authenticated;
revoke all on function public.list_visits(uuid, integer) from public, anon, authenticated;
grant execute on function public.create_visit(text, uuid, text, timestamptz, timestamptz, text, text, text, text) to authenticated;
grant execute on function public.list_visits(uuid, integer) to authenticated;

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

  -- Same confused-deputy guard set_part_overrides carries, and for the same reason: these
  -- are account-scoped writes, and a client holding a stale session would otherwise apply
  -- one to whichever account the token now resolves to. A no-op outside PostgREST and when
  -- the client sends no expectation header, so this only ever tightens (review catch on
  -- #482 -- though not, as reported, a restoration: no previous definition carried it).
  perform public.assert_expected_caller(v_uid);

  perform public.lock_account_for_write(v_uid);
  -- Writes here are the authoritative ones; opt out of parts_preserve_user_corrections
  -- (defined at the end of this migration) for the rest of this transaction.
  perform set_config('app.part_corrections', 'rpc', true);

  if p_primary_part_id = p_secondary_part_id then
    raise exception 'cannot_merge_self' using errcode = 'P0001';
  end if;

  perform 1 from public.parts
    where id in (p_primary_part_id, p_secondary_part_id) and user_id = v_uid
    order by id
    for update;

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

  v_sec_frequency   := v_secondary.frequency;
  v_sec_first_seen  := v_secondary.first_seen;
  v_sec_last_seen   := v_secondary.last_seen;
  v_sec_description := v_secondary.description;

  v_merged_name      := coalesce(nullif(btrim(left(p_name, 200)), ''), v_primary.name);
  v_merged_canonical := public.canonicalize_part_name(v_merged_name);
  if v_merged_canonical = '' then
    raise exception 'invalid_part_name' using errcode = '22023';
  end if;

  perform 1 from public.parts
    where user_id = v_uid
      and canonical_name = v_merged_canonical
      and id not in (p_primary_part_id, p_secondary_part_id);
  if found then
    raise exception 'merged_name_collision' using errcode = 'P0001';
  end if;

  -- GOO-312: capture the full pre-merge state so this merge can be undone. Taken
  -- after the collision guards (a rejected merge records nothing) and before any
  -- mutation, so it reflects both parts and every entry_parts / part_relationships
  -- row touching either.
  insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot)
  values (
    v_uid, p_primary_part_id, p_secondary_part_id,
    jsonb_build_object(
      'primary', to_jsonb(v_primary),
      'secondary', to_jsonb(v_secondary),
      'entry_parts', coalesce(
        (select jsonb_agg(to_jsonb(ep)) from public.entry_parts ep
          where ep.user_id = v_uid and ep.part_id in (p_primary_part_id, p_secondary_part_id)),
        '[]'::jsonb),
      'relationships', coalesce(
        (select jsonb_agg(to_jsonb(pr)) from public.part_relationships pr
          where pr.user_id = v_uid
            and (pr.source_part_id in (p_primary_part_id, p_secondary_part_id)
                 or pr.target_part_id in (p_primary_part_id, p_secondary_part_id))),
        '[]'::jsonb),
      -- GOO-607: the secondary's Visits, by id, so undo_merge can point them back. Ids only:
      -- a Visit is not rewritten by the merge, just repointed.
      'visits', coalesce(
        (select jsonb_agg(v.id) from public.part_visits v
          where v.user_id = v_uid and v.part_id = p_secondary_part_id),
        '[]'::jsonb)
    )
  );

  -- STEP 1 — entry_parts repoint + dedup.
  update public.entry_parts
    set part_id = p_primary_part_id, name = v_merged_name
    where part_id = p_secondary_part_id and user_id = v_uid;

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
  delete from public.part_relationships
    where user_id = v_uid
      and source_part_id = p_secondary_part_id
      and target_part_id = p_primary_part_id;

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

  update public.part_relationships
    set source_part_id = p_primary_part_id
    where user_id = v_uid and source_part_id = p_secondary_part_id;

  -- STEP 3 — part_relationships, INCOMING (secondary as target).
  delete from public.part_relationships
    where user_id = v_uid
      and source_part_id = p_primary_part_id
      and target_part_id = p_secondary_part_id;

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

  update public.part_relationships
    set target_part_id = p_primary_part_id
    where user_id = v_uid and target_part_id = p_secondary_part_id;

  -- STEP 5 — the secondary's Visits move to the survivor (GOO-607). Before STEP 6, because
  -- part_visits.part_id cascades on delete and would otherwise take the user's notes with it.
  update public.part_visits
    set part_id = p_primary_part_id
    where part_id = p_secondary_part_id and user_id = v_uid;

  -- STEP 6 — delete the absorbed secondary.
  delete from public.parts
    where id = p_secondary_part_id and user_id = v_uid;

  -- STEP 7 — write merged metadata onto the surviving primary.
  update public.parts
    -- Normalised the same way as rename_part above: canonical dedupe, and the SURVIVING
    -- name excluded so the merged row never lists its own current name as an old alias.
    -- `v_merged_name` may be either input's name or the caller's override, so the exclusion
    -- has to key off v_merged_canonical rather than off either source row.
    set name_aliases = (
          select coalesce(array_agg(a order by a), '{}')
            from (
              select distinct on (public.canonicalize_part_name(x)) x as a
                from unnest(v_primary.name_aliases || v_secondary.name_aliases
                            || array[v_primary.name, v_secondary.name]) x
               where public.canonicalize_part_name(x) <> v_merged_canonical
               order by public.canonicalize_part_name(x), x
            ) t
        ),
        role_category = case when v_primary.role_category_set_by = 'user' then v_primary.role_category
          when v_secondary.role_category_set_by = 'user' then v_secondary.role_category else v_primary.role_category end,
        role_category_set_by = case when 'user' in (v_primary.role_category_set_by, v_secondary.role_category_set_by) then 'user' else 'model' end,
        description_set_by = case when nullif(btrim(p_description), '') is not null
          or v_primary.description_set_by = 'user' or v_secondary.description_set_by = 'user' then 'user' else 'model' end,
        name           = v_merged_name,
        canonical_name = v_merged_canonical,
        description    = coalesce(nullif(btrim(left(p_description, 2000)), ''),
                                  case when v_primary.description_set_by = 'user' then v_primary.description
                                    when v_secondary.description_set_by = 'user' then v_secondary.description
                                    else coalesce(v_primary.description, v_sec_description) end),
        frequency      = coalesce(public.parts.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_seen     = least(public.parts.first_seen, v_sec_first_seen),
        last_seen      = greatest(public.parts.last_seen, v_sec_last_seen),
        updated_at     = now()
    where id = p_primary_part_id and user_id = v_uid;

  return p_primary_part_id;
end;
$$;

create or replace function public.undo_merge(p_merge_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid  uuid := auth.uid();
  v_hist public.part_merge_history;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Same confused-deputy guard set_part_overrides carries, and for the same reason: these
  -- are account-scoped writes, and a client holding a stale session would otherwise apply
  -- one to whichever account the token now resolves to. A no-op outside PostgREST and when
  -- the client sends no expectation header, so this only ever tightens (review catch on
  -- #482 -- though not, as reported, a restoration: no previous definition carried it).
  perform public.assert_expected_caller(v_uid);

  perform public.lock_account_for_write(v_uid);
  -- Writes here are the authoritative ones; opt out of parts_preserve_user_corrections
  -- (defined at the end of this migration) for the rest of this transaction.
  perform set_config('app.part_corrections', 'rpc', true);

  select * into v_hist
    from public.part_merge_history
    where id = p_merge_id and user_id = v_uid and undone_at is null
    for update;
  if not found then
    raise exception 'merge_not_found' using errcode = 'P0002';
  end if;

  -- Steps 1-4 re-materialize the pre-merge rows in a guarded subblock. A
  -- unique/foreign-key clash means the state diverged since the merge in a way we
  -- can't cleanly reverse — a new part now holds the primary's or secondary's freed
  -- canonical_name, a new relationship occupies a restored (source, target) pair, or
  -- a referenced entry was deleted. Surface that as a clean, catchable undo_conflict
  -- (the whole undo rolls back atomically) instead of a raw error.
  begin
    -- 1. Restore the survivor's overwritten fields first — this frees its pre-merge
    --    canonical_name slot before the secondary (which may reuse a canonical) is
    --    re-inserted.
    update public.parts p
      set name_aliases = coalesce(s.name_aliases, '{}'),
          role_category_set_by = coalesce(s.role_category_set_by, 'model'),
          description_set_by = coalesce(s.description_set_by, 'model'),
          name           = s.name,
          canonical_name = s.canonical_name,
          role_category  = s.role_category,
          description    = s.description,
          color          = s.color,
          frequency      = s.frequency,
          first_seen     = s.first_seen,
          last_seen      = s.last_seen,
          updated_at     = now()
      from jsonb_populate_record(null::public.parts, v_hist.snapshot->'primary') s
      where p.id = v_hist.primary_part_id and p.user_id = v_uid;
    -- The survivor must still exist — if it was deleted after the merge there's
    -- nothing coherent to restore onto. This custom raise isn't a unique/FK
    -- violation, so it propagates past the handler below.
    if not found then
      raise exception 'primary_part_missing' using errcode = 'P0002';
    end if;

    -- 2. Recreate the absorbed secondary part row.
    insert into public.parts
      select * from jsonb_populate_record(null::public.parts, jsonb_build_object('name_aliases', '[]'::jsonb, 'role_category_set_by', 'model', 'description_set_by', 'model') || (v_hist.snapshot->'secondary'));

    -- 2b. Point the secondary's Visits back at it (GOO-607). Merges recorded before Visits
    --     existed have no 'visits' key and restore nothing. A Visit deleted since is skipped.
    update public.part_visits
      set part_id = v_hist.secondary_part_id
      where user_id = v_uid
        and part_id = v_hist.primary_part_id
        and id in (select x::uuid
                     from jsonb_array_elements_text(coalesce(v_hist.snapshot->'visits', '[]'::jsonb)) x);

    -- 3. Restore entry_parts (reverses the repoint, relabel, and dedup deletes).
    delete from public.entry_parts
      where user_id = v_uid
        and id in (select id from jsonb_populate_recordset(null::public.entry_parts,
                                                           v_hist.snapshot->'entry_parts'));
    insert into public.entry_parts
      select * from jsonb_populate_recordset(null::public.entry_parts, v_hist.snapshot->'entry_parts');

    -- 4. Restore part_relationships (reverses repoints, strength folds, and the
    --    self-loop / redundant-edge deletes).
    delete from public.part_relationships
      where user_id = v_uid
        and id in (select id from jsonb_populate_recordset(null::public.part_relationships,
                                                           v_hist.snapshot->'relationships'));
    insert into public.part_relationships
      select * from jsonb_populate_recordset(null::public.part_relationships,
                                             v_hist.snapshot->'relationships');
  exception
    -- unique_violation: a new part/relationship took a slot the snapshot needs.
    -- foreign_key_violation: a referenced row (e.g. an entry) was deleted after the
    -- merge, so a snapshot entry_parts/relationship can't be re-inserted. Both mean
    -- the state diverged too far to reverse — surface a clean undo_conflict.
    when unique_violation or foreign_key_violation then
      raise exception 'undo_conflict' using errcode = 'P0001';
  end;

  update public.part_merge_history set undone_at = now() where id = p_merge_id;

  return v_hist.secondary_part_id;
end;
$$;

CREATE OR REPLACE FUNCTION public.claim_anonymous_data(p_token uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'auth', 'pgmq', 'extensions'
 SET statement_timeout TO '60s'
AS $function$
declare
  v_uid  uuid := auth.uid();
  v_anon uuid;
  v_seeded integer;
  -- Destination for the queue re-send counts. plpgsql rejects a bare SELECT and PERFORM
  -- cannot take a leading WITH, so each statement needs somewhere to put its count; the
  -- values themselves are not used.
  v_moved  integer;
  -- One merge-history row at a time while its snapshot is rewritten below. A loop rather
  -- than one set statement because the rewrite reads _part_fold per nested element, and
  -- the volume is one anonymous account's merges.
  v_hist   record;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);

  -- Lock the claim so two concurrent redemptions cannot both pass the checks.
  select anon_user_id into v_anon
    from public.account_merge_claims
   where token = p_token
     and consumed_at is null
     -- A claim whose anonymous account is already gone (erased by
     -- delete_claimed_anonymous_accounts, or deleted any other way) keeps its row since
     -- GOO-545, with anon_user_id set null. It is exactly as unredeemable as the row that
     -- used to cascade away, and has to keep answering claim_not_found rather than falling
     -- through to not_anonymous, which the client reads differently.
     and anon_user_id is not null
     and created_at > now() - public.merge_claim_ttl()
     for update;

  if not found then
    raise exception 'claim_not_found' using errcode = 'P0002';
  end if;

  if v_anon = v_uid then
    -- The linkIdentity path already handled this: same uid, nothing to move.
    raise exception 'cannot_claim_self' using errcode = 'P0001';
  end if;

  -- GOO-594: take the account lock BEFORE any re-own. A submit under the anonymous JWT either
  -- committed before this point, and is re-owned with everything else below, or it now waits for
  -- this transaction and finds the account gone.
  --
  -- BOTH accounts, not just the anonymous one (review catch on #482). The fold below now
  -- WRITES the destination's parts rows -- aliases and correction ownership -- and every
  -- other writer of those rows (rename_part, merge_parts, set_part_overrides, undo_merge,
  -- reconcile_part) serializes on lock_account_for_write(v_uid). Holding only the source
  -- lock left the merge racing them, last writer winning, which loses exactly the aliases
  -- and user-owned fields this carry exists to preserve.
  --
  -- Ordered by uuid rather than source-then-destination. Two claims running in opposite
  -- directions (A signing in to B while B signs in to A) would otherwise take the two
  -- locks in opposite orders and deadlock; a total order over the pair removes that by
  -- construction rather than by arguing the case cannot arise.
  if v_anon < v_uid then
    perform public.lock_account_for_write(v_anon);
    perform public.lock_account_for_write(v_uid);
  else
    perform public.lock_account_for_write(v_uid);
    perform public.lock_account_for_write(v_anon);
  end if;
  -- The fold below is an authoritative correction write, so it opts out of
  -- parts_preserve_user_corrections for this transaction -- without this the trigger
  -- preserves the TARGET's (empty) name_aliases and the anonymous spellings are dropped
  -- on the floor, which is the very loss this replacement exists to stop. Measured: the
  -- first version of this function left the surviving row's aliases '{}'.
  perform set_config('app.part_corrections', 'rpc', true);

  -- Re-check anonymity at REDEEM time, not just at mint. A session can link an
  -- identity between the two — that is the whole neighbouring flow — and the claim
  -- would otherwise still be live against an account that has since become somebody's
  -- permanent one, which this function ends by deleting.
  if not exists (
    select 1 from auth.users u where u.id = v_anon and u.is_anonymous
  ) then
    raise exception 'not_anonymous' using errcode = 'P0001';
  end if;

  -- ---------------------------------------------------------------------------
  -- 1. Fold parts that exist in BOTH accounts.
  --
  -- Folding must happen BEFORE the ownership rewrite below. `parts` is
  -- unique (user_id, canonical_name), so simply re-owning the anonymous rows would
  -- violate that constraint the moment two accounts share a part name — which for
  -- IFS parts ("The Critic") is the common case, not the edge one.
  --
  -- The target's part wins its identity, per the product decision: a returning user
  -- has curated and possibly renamed theirs, and the incoming detection should not
  -- overwrite that.
  -- ---------------------------------------------------------------------------
  -- Matched on the canonical name OR on either side's aliases (GOO-661). A part the
  -- user renamed before signing in canonicalizes to its NEW name, so a canonical-only
  -- join missed the target it belongs to and the re-own below kept it as a second row
  -- under the old identity -- the duplicate the alias redirect exists to prevent.
  -- `distinct on (a.id)` because a target can match by canonical and by alias at once;
  -- canonical wins, which is the same precedence reconcile_part uses.
  create temporary table _part_fold on commit drop as
    select distinct on (a.id) a.id as anon_id, t.id as target_id
      from public.parts a
      join public.parts t
        on t.user_id = v_uid
       and (t.canonical_name = a.canonical_name
            or exists (select 1 from unnest(t.name_aliases) x
                        where public.canonicalize_part_name(x) = a.canonical_name)
            or exists (select 1 from unnest(a.name_aliases) x
                        where public.canonicalize_part_name(x) = t.canonical_name))
     where a.user_id = v_anon
     order by a.id, (t.canonical_name = a.canonical_name) desc, t.created_at, t.id;

  update public.entry_parts ep
     set part_id = f.target_id
    from _part_fold f
   where ep.part_id = f.anon_id;

  -- GOO-607: a Visit on a folded part follows it to the target, like entry_parts above.
  -- part_visits.part_id cascades on delete, so it has to move before the folded parts are
  -- deleted below or the user's Visits, notes included, would go with them.
  update public.part_visits v
     set part_id = f.target_id
    from _part_fold f
   where v.part_id = f.anon_id;

  -- Drop any relationship whose BOTH endpoints fold onto the same target first.
  -- part_relationships carries CHECK (source_part_id <> target_part_id), which is not
  -- deferrable, so a row that folds into a self-reference does not become a bad row to
  -- clean up afterwards — it aborts the whole merge.
  --
  -- This cannot happen today: `parts` is unique (user_id, canonical_name), so two of
  -- the anonymous account's parts can never share a canonical_name and therefore can
  -- never fold onto the same target row. The guard is here so that correctness is
  -- local to this function rather than resting on a constraint in another table.
  delete from public.part_relationships pr
   using _part_fold fs, _part_fold ft
   where pr.user_id = v_anon
     and pr.source_part_id = fs.anon_id
     and pr.target_part_id = ft.anon_id
     and fs.target_id = ft.target_id;

  -- Two of the ANONYMOUS account's own relationships can now land on the same pair.
  -- Alias matching made the fold N:1 -- several anonymous parts may map to one target --
  -- and the canonical-only join it replaced could not, because `parts` is unique
  -- (user_id, canonical_name). So A->B and A'->B, with A and A' both folding onto T,
  -- both become T->B and trip UNIQUE (user_id, source_part_id, target_part_id) DURING
  -- the repoint below, aborting the whole claim (review catch on #482). Anonymous rows
  -- that duplicate one of the TARGET's relationships are handled further down, after the
  -- re-own; this is the collision among the incoming rows themselves.
  --
  -- Keep the oldest of each colliding group, matching the entry_parts dedupe below.
  delete from public.part_relationships
   where id in (
     select id from (
       select pr.id,
              row_number() over (
                partition by coalesce(fs.target_id, pr.source_part_id),
                             coalesce(ft.target_id, pr.target_part_id)
                order by pr.created_at, pr.id) as rn
         from public.part_relationships pr
         left join _part_fold fs on fs.anon_id = pr.source_part_id
         left join _part_fold ft on ft.anon_id = pr.target_part_id
        where pr.user_id = v_anon
     ) d where d.rn > 1
   );

  -- ONE statement, not two. Re-pointing the ends separately leaves an intermediate row
  -- that the CHECK above evaluates immediately, so the safe form never lets that state
  -- exist rather than relying on it being unreachable.
  update public.part_relationships pr
     set source_part_id = coalesce(fs.target_id, pr.source_part_id),
         target_part_id = coalesce(ft.target_id, pr.target_part_id)
    from public.part_relationships base
    left join _part_fold fs on fs.anon_id = base.source_part_id
    left join _part_fold ft on ft.anon_id = base.target_part_id
   where base.id = pr.id
     and pr.user_id = v_anon
     and (fs.anon_id is not null or ft.anon_id is not null);

  -- part_merge_history holds PLAIN uuids, not FKs — deliberately, so that deleting a
  -- merged-away part cannot cascade the history undo depends on. That also means the
  -- fold below would leave primary_part_id pointing at a row that no longer exists,
  -- and an undo of that merge would fail.
  --
  -- Re-point rather than delete. The folded part IS the target's row now, which is
  -- exactly what the rest of this function asserts, so an undo restores the secondary
  -- alongside the surviving part. Dropping the rows instead would silently take away
  -- undo for merges the user performed before signing in.
  update public.part_merge_history h
     set primary_part_id = f.target_id
    from _part_fold f
   where h.user_id = v_anon
     and h.primary_part_id = f.anon_id;

  -- The snapshot is a whole-row capture, so it carries user_id INSIDE the jsonb —
  -- undo_merge re-inserts those rows verbatim via jsonb_populate_record. Left alone,
  -- an undo after this merge would try to insert parts/entry_parts/part_relationships
  -- owned by a uid that no longer exists and fail on the auth.users FK.
  --
  -- Two things are rewritten here, and BOTH are review catches on #482.
  --
  -- The ids. A folded anonymous part is deleted above, but the snapshot's nested
  -- entry_parts and relationships still name it. undo_merge re-inserts those rows
  -- verbatim, so the undo would fail on a part id that no longer exists -- the top-level
  -- primary_part_id repoint just above is not enough, because it does not reach inside
  -- the jsonb. Every part reference in the snapshot now goes through the same fold.
  --
  -- The method. This used to be `replace(snapshot::text, v_anon::text, v_uid::text)`,
  -- justified by the snapshot nesting record SETS as well as single records. That is a
  -- real difficulty, but a text substitution does not know the difference between an
  -- ownership field and a part description or an entry_parts quote -- a user who pasted
  -- their own uid into a note would have had that note silently rewritten, and the undo
  -- would restore the corrupted text. The structured rewrite below names the fields it
  -- changes; a key added later is left alone, which is the safe direction. Anything that
  -- needs rewriting in a future key has to be added here on purpose.
  for v_hist in
    select id, snapshot from public.part_merge_history where user_id = v_anon
  loop
    update public.part_merge_history
       set snapshot = jsonb_build_object(
             'primary', case when v_hist.snapshot ? 'primary' then
                 (v_hist.snapshot->'primary')
                 || jsonb_build_object('user_id', to_jsonb(v_uid))
                 || (select jsonb_build_object('id', to_jsonb(coalesce(f.target_id, pid)))
                       from (select nullif(v_hist.snapshot->'primary'->>'id','')::uuid as pid) k
                       left join _part_fold f on f.anon_id = k.pid)
               else '{}'::jsonb end,
             'secondary', case when v_hist.snapshot ? 'secondary' then
                 (v_hist.snapshot->'secondary')
                 || jsonb_build_object('user_id', to_jsonb(v_uid))
               else '{}'::jsonb end,
             -- The secondary is the row undo RE-CREATES, so its id is deliberately left
             -- alone: it names a part that no longer exists on either account, which is
             -- the point of restoring it.
             'entry_parts', coalesce((
               select jsonb_agg(
                        e
                        || jsonb_build_object('user_id', to_jsonb(v_uid))
                        || jsonb_build_object('part_id',
                             case when nullif(e->>'part_id','') is null then 'null'::jsonb
                                  else to_jsonb(coalesce(
                                    (select f.target_id from _part_fold f
                                      where f.anon_id = (e->>'part_id')::uuid),
                                    (e->>'part_id')::uuid)) end))
                 from jsonb_array_elements(coalesce(v_hist.snapshot->'entry_parts','[]'::jsonb)) e
             ), '[]'::jsonb),
             'relationships', coalesce((
               select jsonb_agg(
                        r
                        || jsonb_build_object('user_id', to_jsonb(v_uid))
                        || jsonb_build_object('source_part_id', to_jsonb(coalesce(
                             (select f.target_id from _part_fold f
                               where f.anon_id = (r->>'source_part_id')::uuid),
                             (r->>'source_part_id')::uuid)))
                        || jsonb_build_object('target_part_id', to_jsonb(coalesce(
                             (select f.target_id from _part_fold f
                               where f.anon_id = (r->>'target_part_id')::uuid),
                             (r->>'target_part_id')::uuid))))
                 from jsonb_array_elements(coalesce(v_hist.snapshot->'relationships','[]'::jsonb)) r
             ), '[]'::jsonb))
     where id = v_hist.id;
  end loop;

  -- Corrections made before signing in are the user's, and the anonymous row is about to
  -- disappear (review catch on #482). The target keeps its identity, as the product
  -- decision above says, but its identity is not the same thing as its correction
  -- metadata: the replaced spellings have to survive so later entries still redirect,
  -- and a field the user OWNED anonymously must not be demoted to a model guess just
  -- because the target's copy of that field was never touched.
  --
  -- Normalised the same way as rename_part: canonical dedupe, the surviving canonical
  -- excluded, deterministic order.
  -- Aggregated per TARGET, not joined row-by-row. The fold is N:1 under alias matching,
  -- and `UPDATE ... FROM` with several matching source rows applies exactly one of them,
  -- chosen arbitrarily -- so the other anonymous parts' aliases and ownership would be
  -- dropped, silently and unpredictably (review catch on #482). The canonical-only join
  -- this replaced was 1:1, which is why the shape was safe before.
  --
  -- `bool_or` over the group for ownership: ONE user-owned source is enough to make the
  -- surviving field user-owned. Where two anonymous rows both own the same field, the
  -- oldest wins, by the same created_at/id order the fold itself uses -- an arbitrary but
  -- stable choice, and the alternative (merging two user verdicts) has no right answer.
  update public.parts t
     set name_aliases = agg.aliases,
         role_category = case
           when t.role_category_set_by = 'user' then t.role_category
           when agg.role_owned then agg.role_category
           else t.role_category end,
         role_category_set_by = case
           when t.role_category_set_by = 'user' or agg.role_owned then 'user'
           else t.role_category_set_by end,
         description = case
           when t.description_set_by = 'user' then t.description
           when agg.description_owned then agg.description
           else coalesce(t.description, agg.description) end,
         description_set_by = case
           when t.description_set_by = 'user' or agg.description_owned then 'user'
           else t.description_set_by end,
         updated_at = now()
    from (
      select f.target_id,
             (select coalesce(array_agg(x order by x), '{}')
                from (
                  select distinct on (public.canonicalize_part_name(y)) y as x
                    from unnest(
                           (select p0.name_aliases from public.parts p0 where p0.id = f.target_id)
                           || coalesce((select array_agg(z)
                                          from public.parts a2
                                          join _part_fold f2 on f2.anon_id = a2.id
                                          cross join lateral unnest(a2.name_aliases || array[a2.name]) z
                                         where f2.target_id = f.target_id), '{}')
                         ) y
                   where public.canonicalize_part_name(y)
                         <> (select p1.canonical_name from public.parts p1 where p1.id = f.target_id)
                   order by public.canonicalize_part_name(y), y
                ) d
             ) as aliases,
             bool_or(a.role_category_set_by = 'user') as role_owned,
             bool_or(a.description_set_by = 'user') as description_owned,
             (array_agg(a.role_category order by (a.role_category_set_by = 'user') desc,
                                                 a.created_at, a.id))[1] as role_category,
             (array_agg(a.description order by (a.description_set_by = 'user') desc,
                                               a.created_at, a.id))[1] as description
        from _part_fold f
        join public.parts a on a.id = f.anon_id
       group by f.target_id
    ) agg
   where t.id = agg.target_id;

  -- A folded part is now represented by the target's row.
  -- entries.subject_id names a part for a reflection on one (subject_kind 'part'). It is
  -- deliberately not a foreign key (GOO-375), so nothing repoints it the way entry_parts is
  -- repointed above, and a folded subject would go on naming the row deleted below
  -- (GOO-546). Only the anonymous account's entries can name an anonymous part.
  update public.entries e
     set subject_id = f.target_id
    from _part_fold f
   where e.user_id = v_anon
     and e.subject_kind = 'part'
     and e.subject_id = f.anon_id;

  delete from public.parts
   where id in (select anon_id from _part_fold);

  -- ---------------------------------------------------------------------------
  -- 2. Fold persons — same reasoning, but against the kind-scoped key
  --    (user_id, canonical_name, kind): only a same-kind namesake folds.
  --    A cross-kind pair coexists legally after the re-own below (GOO-460).
  -- ---------------------------------------------------------------------------
  create temporary table _person_fold on commit drop as
    select a.id as anon_id, t.id as target_id
      from public.persons a
      join public.persons t
        on t.user_id = v_uid
       and t.canonical_name = a.canonical_name
       and t.kind = a.kind
     where a.user_id = v_anon;

  update public.entry_persons ep
     set person_id = f.target_id
    from _person_fold f
   where ep.person_id = f.anon_id;

  -- Same as the part fold above, for a reflection on a mention (subject_kind 'mention').
  update public.entries e
     set subject_id = f.target_id
    from _person_fold f
   where e.user_id = v_anon
     and e.subject_kind = 'mention'
     and e.subject_id = f.anon_id;

  delete from public.persons
   where id in (select anon_id from _person_fold);

  -- Repointing can leave the same part/person attached to one entry twice. Neither
  -- table constrains that pair, so nothing would have raised — it would just show
  -- the user a duplicate. Keep the lowest id of each group.
  -- row_number, not min(id): uuid has no min() aggregate in Postgres (it orders
  -- fine, but there is no aggregate for it), so the obvious "keep the smallest id"
  -- form fails at runtime with 42883.
  delete from public.entry_parts
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, part_id order by created_at, id) as rn
         from public.entry_parts
        where user_id in (v_uid, v_anon)
     ) d where d.rn > 1
   );

  delete from public.entry_persons
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, person_id order by created_at, id) as rn
         from public.entry_persons
        where user_id in (v_uid, v_anon)
     ) d where d.rn > 1
   );

  -- part_relationships is unique (user_id, source, target), so a relationship the
  -- target already has must be dropped before the rewrite rather than after.
  delete from public.part_relationships a
   where a.user_id = v_anon
     and exists (
       select 1 from public.part_relationships t
        where t.user_id = v_uid
          and t.source_part_id = a.source_part_id
          and t.target_part_id = a.target_part_id
     );

  -- ---------------------------------------------------------------------------
  -- 3. Re-own everything that is merely scoped by user_id.
  -- ---------------------------------------------------------------------------
  update public.entries              set user_id = v_uid where user_id = v_anon;
  update public.entry_parts          set user_id = v_uid where user_id = v_anon;
  update public.entry_persons        set user_id = v_uid where user_id = v_anon;
  update public.insight_entries      set user_id = v_uid where user_id = v_anon;
  update public.insights             set user_id = v_uid where user_id = v_anon;
  update public.llm_calls            set user_id = v_uid where user_id = v_anon;
  update public.meditation_sessions  set user_id = v_uid where user_id = v_anon;
  update public.part_merge_history   set user_id = v_uid where user_id = v_anon;
  update public.part_relationships   set user_id = v_uid where user_id = v_anon;
  update public.part_visits          set user_id = v_uid where user_id = v_anon;
  update public.parts                set user_id = v_uid where user_id = v_anon;
  -- The device tokens (GOO-546). Both are keyed on the token alone, so re-owning cannot
  -- collide. Left behind, the delete at the end cascades them away: push recovers on the
  -- next foreground registration, but a Lock Screen Live Activity already running loses the
  -- only token the worker updates it through, and nothing re-mints one mid-activity.
  update public.push_tokens          set user_id = v_uid where user_id = v_anon;
  update public.live_activity_tokens set user_id = v_uid where user_id = v_anon;
  update public.persons              set user_id = v_uid where user_id = v_anon;
  update public.pipeline_jobs        set user_id = v_uid where user_id = v_anon;
  update public.prompts              set user_id = v_uid where user_id = v_anon;
  update public.rc_webhook_events    set user_id = v_uid where user_id = v_anon;
  update public.reflections          set user_id = v_uid where user_id = v_anon;
  -- parts_knowledge_base allows a NULL user_id for the shared corpus; only the
  -- anonymous account's own rows move.
  update public.parts_knowledge_base set user_id = v_uid where user_id = v_anon;

  -- ---------------------------------------------------------------------------
  -- 4. One-row-per-user tables: the EXISTING account wins, EXCEPT the counters.
  --
  -- forecasts, memory and profiles are derived from entries and will regenerate, so
  -- the target's rows stand and the anonymous ones are dropped.
  --
  -- rate_limits is different, and dropping its rows was a quota bypass (GOO-659).
  -- The old reasoning here -- that inheriting the anonymous counter would hand the
  -- user a fresh quota -- had it backwards for a counter: both uids are the same
  -- human on the same day, so DELETING the anonymous row is what granted the fresh
  -- allowance. Spend five re-runs anonymously, claim, and every one was forgiven
  -- while the target's own counter stood.
  --
  -- Taking the account lock does not fix this and must not be read as fixing it: the
  -- lock only ORDERS a retry against a claim, and a retry that commits FIRST still
  -- had its consumption erased. The state has to be carried, not merely sequenced.
  -- The counts are summed for the same day_key, which is the honest answer to "how
  -- many did this person use today". A stale day_key on either side contributes
  -- nothing -- it belongs to a day that has already rolled over.
  -- ---------------------------------------------------------------------------
  delete from public.forecasts   where user_id = v_anon;
  delete from public.memory      where user_id = v_anon;

  -- profiles: the target's row still wins for everything that describes the ACCOUNT
  -- (display name, subscription, notification settings). trial_entries_used is not that
  -- kind of field — it is a counter, and the same argument as rate_limits applies: both
  -- uids are one human, so discarding the anonymous count forgives every trial entry they
  -- wrote before signing in. Worse, those entries carry trial_counted_at, so they are
  -- marked charged while nobody was ever charged for them, and no later pass can find
  -- them. Carried across before the row goes.
  -- Upsert rather than update: a destination that has never submitted has no profiles row
  -- yet, and a plain UPDATE would match nothing and drop the count silently — the same
  -- failure in a quieter form.
  insert into public.profiles (user_id, trial_entries_used)
  select v_uid, a.trial_entries_used
    from public.profiles a
   where a.user_id = v_anon
  on conflict (user_id) do update
    set trial_entries_used = public.profiles.trial_entries_used + excluded.trial_entries_used,
        updated_at = now();

  delete from public.profiles    where user_id = v_anon;

  insert into public.rate_limits (user_id, bucket, count, day_key, updated_at)
  select v_uid, a.bucket,
         case when a.day_key = current_date then a.count else 0 end,
         current_date, now()
    from public.rate_limits a
   where a.user_id = v_anon
  on conflict (user_id, bucket) do update
    set count = case when public.rate_limits.day_key = current_date
                     then public.rate_limits.count + excluded.count
                     else excluded.count end,
        day_key = current_date,
        updated_at = now();

  delete from public.rate_limits where user_id = v_anon;

  -- Queued pipeline messages still name the anonymous uid, and this transaction is about
  -- to delete it. The entry rows moved in step 3; their queued work has to move with them.
  --
  -- The worker no longer BILLS the payload uid -- processEntry resolves the owner from the
  -- entry row before building the stage context and re-reads it before the post-completion
  -- effects -- so this rewrite is no longer what keeps trial accounting and cost telemetry
  -- honest. It still matters for the consumers that have no entry row to fall back on:
  --
  --   * grouping. worker.ts groups a batch by the CURRENT owner, but falls back to the
  --     payload uid when that lookup fails, and a stale payload then lets a re-owned
  --     message run alongside the destination's own work on the shared per-user rows.
  --   * the poison guard, which compares the payload uid against the current owner to tell
  --     a re-owned entry from a genuinely stuck one.
  --   * q_seed_prompts, which is account-scoped and carries no entry_id at all, so nothing
  --     downstream can re-derive its owner. That one needs a replacement message rather
  --     than a rewrite -- see below.
  --
  -- A message pgmq.read has already LEASED is left alone (GOO-748). The worker holding it
  -- resolves the current owner from the entry row and hands the message over itself, in one
  -- transaction that archives its msg_id and sends the replacement (db.ts handOffMessage).
  -- This used to say the sweep "cannot reach" a leased message, but a DELETE ignores the
  -- visibility timeout, so it did: it deleted the leased row and re-sent it at the OLD
  -- generation. The worker's handoff then found its msg_id gone and reported retry on a
  -- message that no longer existed, and the replacement was refused by claimJob because the
  -- in-flight run had already advanced the generation, so nothing drove the entry until a
  -- recovery sweep. `vt <= clock_timestamp()` is exactly "not currently leased". A leased
  -- message whose worker dies becomes visible again later, still naming the anonymous uid,
  -- and the same handoff takes it then.
  --
  -- Every predicate below normalizes the payload first, because not all of these rows hold
  -- a jsonb OBJECT. The worker's enqueue sent `$1::jsonb` with a bound string, which makes
  -- the driver store a jsonb *string* -- a quoted document -- and `message->>'user_id'` on
  -- one of those returns NULL. So a plain predicate matched nothing for exactly the
  -- messages the worker enqueued, which is most of q_post_enrichment. db.ts now casts via
  -- text so new rows are objects, but rows already queued when this deploys are not, and
  -- they are precisely the ones a claim needs to carry. Normalizing here covers both, and
  -- writes the result back as an object so each row is fixed as it is claimed.
  -- DELETE AND RE-SEND, never an in-place rewrite. An UPDATE preserves read_ct, and a
  -- message that has accumulated deliveries near the ceiling then arrives carrying the
  -- DESTINATION uid: the worker's re-own check sees the payload and the entry row agree,
  -- takes the ordinary path, and the max-attempts guard fails and archives perfectly
  -- healthy claimed work. The re-own handoff cannot save it, because from the worker's
  -- side nothing was re-owned. A fresh message starts at read_ct 0, which is the same
  -- reason the handoff sends one rather than rewriting the leased row.
  with taken as (
    delete from pgmq.q_entry_pipeline
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
       and vt <= clock_timestamp()
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('entry_pipeline', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;

  with taken as (
    delete from pgmq.q_post_enrichment
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
       and vt <= clock_timestamp()
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('post_enrichment', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;

  with taken as (
    delete from pgmq.q_transcription
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
       and vt <= clock_timestamp()
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('transcription', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;
  -- seed_prompts needs a REPLACEMENT message, not a rewrite in place, and it is the one queue
  -- whose LEASED messages are still taken (GOO-748 kept this on purpose): the seed drain has
  -- no owner check and no handoff, so leaving a leased seed to its worker would seed the dead
  -- uid and never the destination.
  --
  -- The entry queues above are re-sent for the read_ct reason; this one has a second,
  -- independent reason. A seed message has no entry_id and nothing to re-read:
  -- drainSeedPrompts calls
  -- processSeed(m.userId, ...) straight from the payload it parsed at lease time, then
  -- archives unconditionally. Rewriting the row under a leased message therefore changes
  -- nothing the worker will look at, and that archive deletes the rewritten row -- so the
  -- prompts are generated under the dead uid and the destination never gets any.
  --
  -- Deleting and re-sending gives the destination a message with a NEW msg_id, which that
  -- archive cannot reach. It is also correct when nothing is leased: the original row is
  -- gone either way, so exactly one message survives and nobody is seeded twice. Every
  -- other field is carried over, since the payload holds the onboarding answers.
  -- Counted into a variable purely to give the statement a destination: plpgsql rejects a
  -- bare SELECT, and PERFORM cannot take a leading WITH. The count itself is not used.
  with taken as (
    delete from pgmq.q_seed_prompts
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('seed_prompts', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_seeded from resent;


  -- ---------------------------------------------------------------------------
  -- 5. Consume the claim, then remove the now-empty anonymous account.
  --
  -- Since GOO-545 the claim row SURVIVES a successful merge. anon_user_id is ON DELETE
  -- SET NULL, so deleting the anonymous user below leaves the row with consumed_at set
  -- and no anonymous uid. Before, the cascade removed it, and zero rows could mean either
  -- "never minted" or "always succeeded": there was no way to tell whether the merge path
  -- had ever run. A consumed row is now that record.
  --
  -- consumed_at is also still the guard: it makes the claim dead the moment this
  -- transaction commits, and it is what the double-redeem test observes.
  -- ---------------------------------------------------------------------------
  update public.account_merge_claims
     set consumed_at = now()
   where token = p_token;

  delete from auth.users where id = v_anon;
end;
$function$;

reset lock_timeout;
reset statement_timeout;
