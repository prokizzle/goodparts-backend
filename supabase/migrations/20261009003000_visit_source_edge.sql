-- GOO-1045 — A Visit records the system edge it was opened from, and a both-sides note is a Visit
-- of its own kind (decision 033).
--
-- THE COLUMN. part_visits.source_edge_id is the id of the part_relationships row the Visit was
-- opened from, as it was when the Visit was saved: for a supportive edge its row, for a polarized
-- pair the representative row system_edges() returned. Nullable, no default, no backfill: every
-- Visit saved before this, and every Visit not opened from an edge, has none.
--
-- NO FOREIGN KEY, ON PURPOSE. An edge row is deleted and re-created more often than it is really
-- gone: undo_merge deletes every snapshot edge and re-inserts it under the same id, merge_parts and
-- claim_anonymous_data delete duplicate and self-loop edges, delete_part cascades its edges, and
-- single-entry delete (GOO-1040) removes an edge no evidence supports any more. ON DELETE SET NULL
-- would lose the link on an undo whose edge comes back, and CASCADE would delete a person's note.
-- So no edge lifecycle deletes a Visit, and no function that moves edges needs rewriting here.
-- A delete that leaves the pair on another row carries the Visit to that row (the triggers at the
-- end). The rule for readers: join part_relationships on (id, user_id) and treat no row as "that
-- edge is gone". For a part Visit the edge must also still touch part_id, since a merge's undo can
-- re-point an edge a newer Visit was saved on. For a both-sides note, the pair is the row's two
-- parts, unordered: either direction of that pair is the same pair.
--
-- WHAT IS STORED. create_visit takes p_edge_id as a new last argument, default null.
--   * 'part': the edge is kept only when it is the caller's row and touches p_part_id. Anything else
--     (another account's id, a missing row, an edge on other parts) is stored as null, never
--     refused: an edge can vanish while the Visit is open, and the person's note must not be lost
--     for it. A refusal would also tell the caller whether some other account's id exists.
--   * 'self_finding': no edge. An id sent with one is ignored.
--   * 'both_sides' (new): a note on a polarized pair. It names no part, because it is about two
--     parts at once, and takes no stance or label. Its edge is required, and must be the caller's
--     polarized row (only a polarized pair has two sides): unlike a part Visit it has nothing else
--     to stand on, so a missing, foreign or non-polarized edge refuses with edge_not_found (P0002).
--     A dedupe carries it only to a polarized survivor; a part Visit follows the pair on any row. The note is optional and is sealed like any Visit note
--     (note_enc, 20261008000700). It cites the one prompt 'both-sides-note'.
-- The withdrawal gate, the client-key replay and every other check apply to all three kinds.
--
-- CREATE_VISIT IS DROPPED AND RE-CREATED, not overloaded: two overloads make a named PostgREST call
-- that omits p_edge_id ambiguous (20260926000011, list_visits, did the same). Old bundles send 8 or
-- 9 named arguments and keep working through the default. The body is the effective definition on
-- main (20260925000003 with the guards 20261002000016 and 20261008000130 injected), with only the
-- GOO-1045 lines added, so both guard declarations are restated here first, in their order.
--
-- NOT IN THIS MIGRATION. list_visits is unchanged: it still refuses p_kind 'both_sides' and returns
-- no edge column. A part's list never carries a both-sides note (its part_id is null), and
-- self-finding lists ask for their kind. The read side is GOO-955's.
--
-- APPLIED STATEMENT BY STATEMENT, not in one transaction (the CLI does not wrap migrations), so each
-- step can be re-run: if exists / if not exists throughout. Between the DROP and the CREATE of
-- create_visit a Visit save fails and the client retries it under its key, as in 20260926000011.
-- part_visits is small and written only by create_visit, so the constraints validate and the
-- index builds in place.

set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.part_visits add column if not exists source_edge_id uuid;

comment on column public.part_visits.source_edge_id is
  'GOO-1045: the part_relationships id this Visit was opened from, as it was when saved. No foreign '
  'key: join part_relationships on (id, user_id); no row means the edge is gone (decision 033).';

alter table public.part_visits drop constraint if exists part_visits_kind_check;
alter table public.part_visits
  add constraint part_visits_kind_check check (kind in ('part', 'self_finding', 'both_sides')) not valid;
-- squawk-ignore constraint-missing-not-valid
alter table public.part_visits validate constraint part_visits_kind_check;

alter table public.part_visits drop constraint if exists part_visits_kind_shape;
alter table public.part_visits
  add constraint part_visits_kind_shape check (
    (kind = 'part' and part_id is not null and label is null)
    or (kind = 'self_finding' and part_id is null and stance is null and source_edge_id is null)
    or (kind = 'both_sides' and part_id is null and stance is null and label is null and source_edge_id is not null)
  ) not valid;
-- squawk-ignore constraint-missing-not-valid
alter table public.part_visits validate constraint part_visits_kind_shape;

-- squawk-ignore require-concurrent-index-creation
create index if not exists part_visits_source_edge_idx on public.part_visits (user_id, source_edge_id)
  where source_edge_id is not null;

-- The prompts a Visit of each kind may cite; backend/scripts/visit-prompt-ids.test.mjs holds each
-- list to its source. 'both_sides' cites one fixed prompt: the both-sides screen's closing note.
create or replace function public.visit_prompt_ids(p_kind text)
returns text[]
language sql
immutable
set search_path = public
as $$
  select case p_kind
    when 'part' then array['unblend-protector-space', 'unblend-exile-hear', 'unblend-manager-feel', 'unblend-firefighter-douse', 'unblend-unknown-name']
    when 'self_finding' then array['body-settle', 'breath-space', 'curious-witness', 'who-notices', 'gentle-distance', 'ready-enough', 'kindness']
    when 'both_sides' then array['both-sides-note']
    else array[]::text[]
  end;
$$;

drop function if exists public.create_visit(text, uuid, text, timestamp with time zone, timestamp with time zone, text, text, text, text);

create or replace function public.create_visit(
  p_kind         text,
  p_part_id      uuid,
  p_prompt_id    text,
  p_started_at   timestamptz,
  p_completed_at timestamptz,
  p_stance       text default null,
  p_label        text default null,
  p_note         text default null,
  p_client_key   text default null,
  p_edge_id      uuid default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid   uuid := auth.uid();
  v_id    uuid;
  v_label text := nullif(btrim(p_label), '');
  v_note  text := nullif(btrim(p_note), '');
  v_key   text := nullif(btrim(p_client_key), '');
  v_edge  uuid;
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

  if p_kind is null or p_kind not in ('part', 'self_finding', 'both_sides') then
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
    -- GOO-1045: the edge it was opened from, when it is still the caller's and touches this part.
    -- Otherwise null, never a refusal (see the header).
    select r.id into v_edge from public.part_relationships r
     where r.id = p_edge_id and r.user_id = v_uid
       and p_part_id in (r.source_part_id, r.target_part_id);
  elsif p_kind = 'both_sides' then
    -- GOO-1045: a note on a polarized pair names its edge and no single part.
    if p_part_id is not null or p_stance is not null or v_label is not null or p_edge_id is null then
      raise exception 'invalid_visit_shape' using errcode = '22023';
    end if;
    -- Only a polarized pair has two sides (Copilot on #966): any other edge is not one.
    select r.id into v_edge from public.part_relationships r
     where r.id = p_edge_id and r.user_id = v_uid and r.type = 'polarized';
    if v_edge is null then
      raise exception 'edge_not_found' using errcode = 'P0002';
    end if;
  elsif p_part_id is not null or p_stance is not null then
    -- A self-finding practice names no part and takes no stance: Self is not a part (017).
    raise exception 'invalid_visit_shape' using errcode = '22023';
  end if;

  insert into public.part_visits
    (user_id, kind, part_id, prompt_id, stance, label, note, started_at, completed_at, client_key, source_edge_id)
  values
    (v_uid, p_kind, p_part_id, p_prompt_id, p_stance, v_label, v_note, p_started_at, p_completed_at, v_key, v_edge)
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.create_visit(text, uuid, text, timestamptz, timestamptz, text, text, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.create_visit(text, uuid, text, timestamptz, timestamptz, text, text, text, text, uuid)
  to authenticated;

-- A VISIT FOLLOWS ITS EDGE THROUGH A DEDUPE. merge_parts and claim_anonymous_data delete an edge
-- that duplicates one the survivor already has, and single-entry delete (GOO-1040) deletes one
-- direction of a pair while the other may remain. Evidence and verdicts move to the surviving row
-- on those deletes (20261007000070, 20261006000002); without the same, a both-sides note, which
-- has no part to fall back on, would point at nothing while its pair is still shown. So before an
-- edge row is deleted, Visits on it move to the surviving row on the same pair: mapped through the
-- claim's fold or the merge's snapshot exactly as the evidence trigger maps them, either
-- direction, the same direction first. No survivor (the pair is gone, or the edge was a self-loop
-- after the mapping) leaves the id as it was, which reads as gone.
--
-- undo_merge deletes every snapshot edge and re-inserts it under the same id, and marks the merge
-- undone only afterwards, so a delete cannot tell an undo from a merge. Each move is logged in a
-- transaction-local table instead, and when an edge id comes back by insert, its Visits move back
-- to it. A merge or claim never re-inserts the id it deleted, so its moves stand.
create or replace function public.carry_visit_edge_before_delete()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_source uuid := old.source_part_id;
  v_target uuid := old.target_part_id;
  v_owner uuid;
  v_survivor uuid;
  v_polarized uuid;
  v_any uuid;
  v_kind text;
begin
  if not exists (select 1 from public.part_visits where source_edge_id = old.id) then return old; end if;

  if to_regclass('pg_temp._part_fold') is not null then
    execute 'select target_id from pg_temp._part_fold where anon_id = $1' into v_source using v_source;
    execute 'select target_id from pg_temp._part_fold where anon_id = $1' into v_target using v_target;
    v_source := coalesce(v_source, old.source_part_id);
    v_target := coalesce(v_target, old.target_part_id);
  else
    select case when v_source = h.secondary_part_id then h.primary_part_id else v_source end,
           case when v_target = h.secondary_part_id then h.primary_part_id else v_target end
      into v_source, v_target
      from public.part_merge_history h
     where h.user_id = old.user_id
       and h.undone_at is null
       and h.snapshot->'relationships' @> jsonb_build_array(jsonb_build_object('id', old.id))
     order by h.created_at desc limit 1;
    v_source := coalesce(v_source, old.source_part_id);
    v_target := coalesce(v_target, old.target_part_id);
  end if;

  if v_source = v_target then return old; end if;
  select p.user_id into v_owner from public.parts p where p.id = v_source;
  if v_owner is null then return old; end if;

  -- Two survivors: any row on the pair for a part Visit, and a polarized one for a both-sides note,
  -- which only a polarized pair can carry (Copilot on #966).
  foreach v_kind in array array['any', 'polarized'] loop
    if to_regclass('pg_temp._part_fold') is not null then
      execute 'select r.id from public.part_relationships r
        left join pg_temp._part_fold fs on fs.anon_id = r.source_part_id
        left join pg_temp._part_fold ft on ft.anon_id = r.target_part_id
        where r.id <> $1 and r.user_id in ($2, $3)
          and ($6 = ''any'' or r.type = $6)
          and least(coalesce(fs.target_id, r.source_part_id), coalesce(ft.target_id, r.target_part_id)) = least($4, $5)
          and greatest(coalesce(fs.target_id, r.source_part_id), coalesce(ft.target_id, r.target_part_id)) = greatest($4, $5)
        order by (coalesce(fs.target_id, r.source_part_id) = $4) desc, (r.user_id = $3) desc, r.created_at, r.id
        limit 1'
        into v_survivor using old.id, old.user_id, v_owner, v_source, v_target, v_kind;
    else
      select r.id into v_survivor from public.part_relationships r
       where r.id <> old.id and r.user_id = v_owner
         and (v_kind = 'any' or r.type = v_kind)
         and least(r.source_part_id, r.target_part_id) = least(v_source, v_target)
         and greatest(r.source_part_id, r.target_part_id) = greatest(v_source, v_target)
       order by (r.source_part_id = v_source) desc, r.created_at, r.id
       limit 1;
    end if;
    if v_kind = 'polarized' then v_polarized := v_survivor; v_survivor := v_any; else v_any := v_survivor; end if;
  end loop;
  if v_survivor is null and v_polarized is null then return old; end if;

  create temp table if not exists _visit_edge_moves (visit_id uuid, from_edge uuid, to_edge uuid) on commit drop;
  insert into pg_temp._visit_edge_moves (visit_id, from_edge, to_edge)
    select v.id, old.id, case when v.kind = 'both_sides' then v_polarized else v_survivor end
      from public.part_visits v
     where v.source_edge_id = old.id
       and (case when v.kind = 'both_sides' then v_polarized else v_survivor end) is not null;
  update public.part_visits v
     set source_edge_id = case when v.kind = 'both_sides' then v_polarized else v_survivor end
   where v.source_edge_id = old.id
     and (case when v.kind = 'both_sides' then v_polarized else v_survivor end) is not null;
  return old;
end;
$$;

create or replace function public.restore_visit_edge_after_insert()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if to_regclass('pg_temp._visit_edge_moves') is null then return new; end if;
  update public.part_visits v set source_edge_id = new.id
    from pg_temp._visit_edge_moves m
   where m.from_edge = new.id and v.id = m.visit_id and v.source_edge_id = m.to_edge;
  delete from pg_temp._visit_edge_moves where from_edge = new.id;
  return new;
end;
$$;

revoke all on function public.carry_visit_edge_before_delete() from public, anon, authenticated, service_role;
revoke all on function public.restore_visit_edge_after_insert() from public, anon, authenticated, service_role;

drop trigger if exists part_relationships_carry_visit_edge_before_delete on public.part_relationships;
create trigger part_relationships_carry_visit_edge_before_delete
  before delete on public.part_relationships
  for each row execute function public.carry_visit_edge_before_delete();

drop trigger if exists part_relationships_restore_visit_edge_after_insert on public.part_relationships;
create trigger part_relationships_restore_visit_edge_after_insert
  after insert on public.part_relationships
  for each row execute function public.restore_visit_edge_after_insert();

reset statement_timeout;
reset lock_timeout;
