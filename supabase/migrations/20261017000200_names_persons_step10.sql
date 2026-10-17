-- GOO-1031 (2/4) — decision 031 step 10, persons: prompts.source, blind-index person fences, and
-- reconcile_person_sealed, the write of the worker's apply mode (GOO-1126, GOO-1129).
--
-- WHY
--   reconcile_person decides in SQL over the plaintext roster: canonical names, aliases, the
--   relationship guard's labels (GOO-938, GOO-1063). Once those columns are sealed and dropped
--   (step 15, GOO-1036) SQL can no longer decide. The worker therefore takes the decision over to
--   the roster it opens under the account lock (names/reconcile-person), first in SHADOW beside
--   reconcile_person, then in APPLY (PERSON_RECONCILE_MODE=apply), where it sends its decision here.
--   reconcile_person_sealed re-locks every row it acts on, rejects a decision the stored rows no
--   longer support, and writes it, plaintext from plaintext inputs and stored rows only.
--
--   Two things the apply mode needs from the schema:
--   * prompts.source: the producer's tag ('relationship_guard', 'analyze_user_label',
--     'quote_back'), today only inside payload, which step 15 seals. The guard prompt's dedupe and
--     the worker's duplicate stages read the column instead.
--   * blind-index person fences: the worker matches a mention by blind index, so delete_person also
--     fences the person's name_bidx and alias_bidx (16 bytes, with their key version) beside the
--     sha256 digests reconcile_person checks.
--
-- BOTH SHAPES, UNTIL STEP 15
--   * reconcile_person, its helpers and its payload->>'source' dedupe are untouched. The deployed
--     worker keeps calling it; the new worker defaults to shadow, where it still does every write.
--   * prompts.source is filled by a trigger from payload->>'source' on every insert, from any
--     producer, old or new; a write may also set it explicitly. An update refills it only from a new
--     payload carrying a known tag: a payload nulled (step 15) or scrubbed keeps its source. The
--     backfill below writes source alone, which the trigger treats as no edit: updated_at is kept.
--     (No GUC is honoured on the updated_at path: set_updated_at reads none, and app.seal_only
--     refuses a plaintext column, so the rule lives in the fill trigger, which runs after
--     prompts_set_updated_at and before zz_seal_guard.)
--   * delete_person still writes every sha256 fence, and adds a bidx fence only for a person that
--     has blind indexes.
--   * reconcile_person_sealed writes the sealed half only under the row's own key version (as
--     reconcile_part_v2 does); a mismatch writes plaintext only, the seal guard drops what it made
--     stale, and the sealer reseals the row. Its split names ("Kim (coworker)", "Stepmother") and
--     its prompt text are built here from the stored plaintext name and the model's relationship,
--     never from a value the worker opened (GOO-1120).
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Additive. reconcile_person and every RPC signature the app calls are unchanged; the new column
--   is nullable and read by no shipped bundle; reconcile_person_sealed is service_role only. The
--   backfill touches only prompts whose payload carries a known tag (production is a solo beta, so
--   one statement within the timeout); prompts is in supabase_realtime, so each touched row emits
--   one UPDATE event with an unchanged updated_at, and a re-run touches none.
--
-- delete_person is spliced from pg_get_functiondef (live definition), not from an older migration's
-- text. reconcile_person_sealed restates the decision rules of reconcile_person's live body
-- (pg_get_functiondef). Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. prompts.source ---------------------------------------------------------------------------------

alter table public.prompts add column if not exists source text;

-- Each CHECK below is added NOT VALID, then validated: migrations run statement by statement, so the
-- VALIDATE is its own transaction and takes SHARE UPDATE EXCLUSIVE, which blocks no read or write.

alter table public.prompts drop constraint if exists prompts_source_known;
alter table public.prompts
  add constraint prompts_source_known
  check (source in ('relationship_guard', 'analyze_user_label', 'quote_back'))
  not valid;
alter table public.prompts
  -- squawk-ignore constraint-missing-not-valid
  validate constraint prompts_source_known;

comment on column public.prompts.source is
  'The producer''s tag (relationship_guard, analyze_user_label, quote_back), or null. Filled from '
  'payload->>''source'' by zy_prompts_source_fill until step 15 seals the payload; the guard prompt '
  'dedupe and the duplicate stages read it (GOO-1031).';

create or replace function private.prompts_source_fill()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  -- A known tag from an object payload; anything else (no payload, a non-object, no key, a
  -- non-string or unknown value) is null, and nothing here raises.
  v_tag constant text := case
    when jsonb_typeof(new.payload) = 'object'
         and new.payload ->> 'source' in ('relationship_guard', 'analyze_user_label', 'quote_back')
      then new.payload ->> 'source' end;
begin
  if tg_op = 'INSERT' then
    new.source := coalesce(new.source, v_tag);
    return new;
  end if;
  -- An explicit write of source wins; otherwise only a new payload carrying a tag refills it.
  if new.source is not distinct from old.source and v_tag is not null
     and new.payload is distinct from old.payload then
    new.source := v_tag;
  end if;
  -- A write of source alone is no edit: keep updated_at (prompts_set_updated_at ran first).
  if new.source is distinct from old.source
     and (to_jsonb(new) - array['source', 'updated_at']) = (to_jsonb(old) - array['source', 'updated_at']) then
    new.updated_at := old.updated_at;
  end if;
  return new;
end;
$$;

revoke all on function private.prompts_source_fill() from public, anon, authenticated, service_role;

-- zy_: BEFORE triggers fire by name, so it runs after prompts_set_updated_at and before zz_seal_guard.
drop trigger if exists zy_prompts_source_fill on public.prompts;
create trigger zy_prompts_source_fill
  before insert or update on public.prompts
  for each row
  execute function private.prompts_source_fill();

-- The backfill: tagged prompts without a source. Writes source alone, so updated_at is kept.
update public.prompts p
   set source = p.payload ->> 'source'
 where p.source is null
   and jsonb_typeof(p.payload) = 'object'
   and p.payload ->> 'source' in ('relationship_guard', 'analyze_user_label', 'quote_back');

-- 2. Blind-index person fences ----------------------------------------------------------------------

alter table public.person_delete_fences add column if not exists key_version integer;

alter table public.person_delete_fences drop constraint if exists person_delete_fences_key_version_range;
alter table public.person_delete_fences
  add constraint person_delete_fences_key_version_range check (key_version between 1 and 65535) not valid;
alter table public.person_delete_fences
  -- squawk-ignore constraint-missing-not-valid
  validate constraint person_delete_fences_key_version_range;

-- A sha256 digest (32 bytes, no key version) or a blind index (16 bytes, with its key version).
-- Added before the 32-byte-only CHECK is dropped, so the table is never unchecked.
alter table public.person_delete_fences drop constraint if exists person_delete_fences_name_key_shape;
alter table public.person_delete_fences
  add constraint person_delete_fences_name_key_shape check (
    (octet_length(name_key) = 32 and key_version is null)
    or (octet_length(name_key) = 16 and key_version is not null))
  not valid;
alter table public.person_delete_fences
  -- squawk-ignore constraint-missing-not-valid
  validate constraint person_delete_fences_name_key_shape;
alter table public.person_delete_fences drop constraint if exists person_delete_fences_name_key_check;

comment on column public.person_delete_fences.key_version is
  'The key version of a blind-index fence (16-byte name_key); null for a sha256 digest (GOO-1031).';

-- delete_person writes the bidx fences too. An anchored splice of the live body: raises unless the
-- anchor occurs exactly once; a re-run finds the splice there and does nothing. CREATE OR REPLACE
-- keeps the owner and the grants.
do $$
declare
  v_def text := pg_get_functiondef('public.delete_person(uuid)'::regprocedure);
  -- Before the mentions are deleted: the fence reads them.
  v_anchor constant text := E'  delete from public.entry_persons where user_id = v_uid and person_id = p_person_id;\n';
  v_splice constant text :=
       E'  -- GOO-1031: the same fence under each blind index the person carries (name_bidx, alias_bidx),\n'
    || E'  -- with its key version, for the worker''s apply mode, which matches names by blind index.\n'
    || E'  -- Only a sealed person has them.\n'
    || E'  insert into public.person_delete_fences (user_id, entry_id, name_key, kind, deleted_at, reason, key_version)\n'
    || E'  select v_uid, e.id, k.bidx, v_person.kind, clock_timestamp(), e.reason, v_person.key_version\n'
    || E'    from (select v_person.name_bidx as bidx\n'
    || E'          union\n'
    || E'          select b from unnest(v_person.alias_bidx) b) k\n'
    || E'   cross join (select distinct on (x.id) x.id, x.reason\n'
    || E'                 from (select ep.entry_id as id, ''linked'' as reason from public.entry_persons ep\n'
    || E'                        where ep.user_id = v_uid and ep.person_id = p_person_id\n'
    || E'                       union all\n'
    || E'                       select en.id, ''in_flight'' from public.entries en\n'
    || E'                        where en.user_id = v_uid and en.status = any (private.person_fence_in_flight())) x\n'
    || E'                order by x.id, (x.reason = ''linked'') desc) e\n'
    || E'   where k.bidx is not null and v_person.key_version is not null\n'
    || E'  on conflict (user_id, entry_id, name_key) do update\n'
    || E'     set kind = excluded.kind, deleted_at = excluded.deleted_at, key_version = excluded.key_version,\n'
    || E'         reason = case when public.person_delete_fences.reason = ''linked'' then ''linked''\n'
    || E'                       else excluded.reason end;\n'
    || E'\n'
    || v_anchor;
begin
  if position('GOO-1031: the same fence under each blind index' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'delete_person: the entry_persons delete anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 3. reconcile_person_sealed ------------------------------------------------------------------------

-- Whether a person answers to a canonical name: outright or through an alias, by plaintext or by
-- blind index (any of p_bidxs), as reconcile_part_v2 matches. Until step 15 both arms exist.
create or replace function private.person_answers_to(p_person public.persons, p_cn text, p_bidxs bytea[])
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_person.canonical_name = p_cn, false)
      or coalesce(p_person.name_bidx = any(p_bidxs), false)
      or coalesce(p_person.alias_bidx && p_bidxs, false)
      or exists (select 1 from unnest(p_person.name_aliases) a where public.canonicalize_part_name(a) = p_cn)
$$;

revoke all on function private.person_answers_to(public.persons, text, bytea[]) from public, anon, authenticated, service_role;


-- Arguments: reconcile_person's ten (in a different order, entry second, as in reconcile_part_v2);
-- then the worker's decision (p_target_id .. p_class_hit); then the blind indexes, under every live
-- key version, of the mention's canonical name and of the name it resolved to (the alias holder's,
-- or the split row's); then the sealed half, under p_key_version. The worker's contract:
-- names/reconcile-person/apply.ts.
create or replace function public.reconcile_person_sealed(
  p_user_id uuid,
  p_entry_id uuid,
  p_name text,
  p_kind public.mention_kind,
  p_relationship text,
  p_valence numeric,
  p_kind_confidence numeric,
  p_relationship_confidence numeric,
  p_context text,
  p_triggered_parts text[],
  p_target_id uuid,
  p_target_updated_at timestamptz,
  p_hold_rel boolean,
  p_guard_from_id uuid,
  p_guard_from_updated_at timestamptz,
  p_derived text,
  p_class_hit boolean,
  p_name_bidxs bytea[],
  p_resolved_bidxs bytea[],
  p_key_version integer,
  p_name_enc bytea,
  p_name_bidx bytea,
  p_relationship_enc bytea,
  p_entry_name_enc bytea,
  p_context_enc bytea,
  p_triggered_parts_enc bytea
)
returns table(
  status text,
  person_id uuid,
  entry_person_id uuid,
  prompt_id uuid,
  created boolean,
  old_kind public.mention_kind,
  new_kind public.mention_kind,
  retyped boolean,
  key_version integer,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path to 'public', 'pgmq', 'extensions'
as $function$
declare
  c_retype_min constant numeric := 0.7;
  c_situation_retype_min constant numeric := 0.85;  -- GOO-461
  c_guard_source constant text := 'relationship_guard';
  v_mention_cn text := public.canonicalize_part_name(p_name);
  v_rel   text    := nullif(trim(coalesce(p_relationship, '')), '');
  v_val   numeric := case when p_valence is null then null else least(1, greatest(-1, p_valence)) end;
  v_kconf numeric := least(1, greatest(0, coalesce(p_kind_confidence, 0)));
  v_rconf numeric := least(1, greatest(0, coalesce(p_relationship_confidence, 0)));
  v_retype_min numeric := case when p_kind = 'situation' then c_situation_retype_min else c_retype_min end;
  v_scoped boolean := v_kconf >= c_retype_min;
  v_mention_is_rel boolean := public.relationship_class(p_name) is not null;  -- GOO-1063
  v_bidxs bytea[] := coalesce(p_name_bidxs, '{}'::bytea[]);
  v_resolved_bidxs bytea[] := coalesce(p_resolved_bidxs, '{}'::bytea[]);
  v_hold boolean := coalesce(p_hold_rel, false);
  v_class_hit boolean := coalesce(p_class_hit, false);
  v_split boolean := p_guard_from_id is not null;
  v_seen timestamptz;  -- GOO-620: the entry's effective date
  v_target public.persons;
  v_from public.persons;
  v_person public.persons;
  v_name text := p_name;
  v_cn text;
  v_new_rel text;
  v_new_kind public.mention_kind;
  v_rel_sealed boolean;
begin
  perform public.lock_account_for_write(p_user_id);
  created := false;
  retyped := false;

  if coalesce(v_mention_cn, '') = '' then
    status := 'empty_name';
    return next;
    return;
  end if;
  select coalesce(e.occurred_at, e.created_at) into v_seen
    from public.entries e where e.id = p_entry_id and e.user_id = p_user_id;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  -- GOO-1041: the fence on the name as detected, by digest and by blind index.
  if exists (select 1 from public.person_delete_fences f
              where f.user_id = p_user_id and f.entry_id = p_entry_id
                and (f.name_key = private.person_fence_key(p_user_id, v_mention_cn) or f.name_key = any(v_bidxs))) then
    status := 'fenced';
    return next;
    return;
  end if;

  -- A decision no reconcile_person outcome has is a caller bug, not a stale roster.
  if (p_target_id is null and (v_hold or v_class_hit))
     or (p_target_id is not null and p_target_updated_at is null)
     or (v_split and (p_guard_from_updated_at is null or v_hold
                      or p_derived is null or p_derived not in ('display', 'qualified_target', 'qualified_mention')))
     or (not v_split and (p_derived is not null or v_class_hit)) then
    raise exception 'reconcile_person_sealed: malformed decision' using errcode = '22023';
  end if;

  -- Re-lock what the decision acts on, in reconcile_person's order, and check nothing moved since
  -- the worker read it (updated_at as it read it).
  if v_split then
    select p.* into v_from from public.persons p
     where p.id = p_guard_from_id and p.user_id = p_user_id for update;
    if not found or v_from.updated_at is distinct from p_guard_from_updated_at then
      status := 'stale_cas';
      return next;
      return;
    end if;
  end if;
  if p_target_id is not null then
    select p.* into v_target from public.persons p
     where p.id = p_target_id and p.user_id = p_user_id for update;
    if not found or v_target.updated_at is distinct from p_target_updated_at then
      status := 'stale_cas';
      return next;
      return;
    end if;
  end if;

  -- Probe consistency: the stored rows must allow the decision. v_cn is the name it resolves to.
  if v_split then
    -- The guard's preconditions, on the candidate the mention reached (outright or by alias).
    if not (p_kind = 'person' and v_from.kind = 'person' and v_rel is not null and v_rconf >= c_retype_min
            and private.person_answers_to(v_from, v_mention_cn, v_bidxs))
       -- The split row's name: a relationship word takes its display name; a named mention is
       -- qualified, by the candidate's name, or by the mention's when it came through an alias.
       or p_derived is distinct from (case
            when v_mention_is_rel then 'display'
            when v_from.canonical_name = v_mention_cn or v_from.name_bidx = any(v_bidxs) then 'qualified_target'
            else 'qualified_mention' end) then
      status := 'stale_probe';
      return next;
      return;
    end if;
    if p_derived = 'qualified_target' and v_from.name is null then
      status := 'name_unavailable';  -- step 15: no stored name to build the split row's name from
      return next;
      return;
    end if;
    v_name := case p_derived
      when 'display' then public.relationship_display(v_rel)
      when 'qualified_target' then public.relationship_qualified(v_from.name, v_rel)
      else public.relationship_qualified(p_name, v_rel) end;
    v_cn := public.canonicalize_part_name(v_name);
    if v_cn = '' or v_cn = v_from.canonical_name
       or exists (select 1 from unnest(v_from.name_aliases) a where public.canonicalize_part_name(a) = v_cn)
       or (p_target_id is not null
           and (v_target.kind <> 'person' or v_target.id = v_from.id
                or not (case when v_class_hit
                          then v_mention_is_rel
                               and (public.relationship_class(v_target.relationship) = public.relationship_class(v_rel)
                                    or (v_target.relationship is null
                                        and public.relationship_class(v_target.name) = public.relationship_class(v_rel)))
                          else private.person_answers_to(v_target, v_cn, v_resolved_bidxs) end)))
       or (p_target_id is null
           and exists (select 1 from public.persons p
                        where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_from.id
                          and private.person_answers_to(p, v_cn, v_resolved_bidxs))) then
      status := 'stale_probe';
      return next;
      return;
    end if;
  elsif p_target_id is not null then
    v_cn := v_target.canonical_name;
    -- The target answers to the mention; through an alias only within the kind when confident;
    -- and it is not a confident person detection's other-kind row (row 3c: a new subject).
    if not private.person_answers_to(v_target, v_mention_cn, v_bidxs)
       or (v_scoped and v_target.kind <> p_kind
           and not (v_target.canonical_name = v_mention_cn or v_target.name_bidx = any(v_bidxs)))
       or (v_target.kind <> p_kind and p_kind = 'person' and v_scoped) then
      status := 'stale_probe';
      return next;
      return;
    end if;
  else
    v_cn := v_mention_cn;
    -- reconcile_person creates only when no row answers to the mention, or for row 3c.
    if exists (
         select 1 from public.persons p
          where p.user_id = p_user_id
            and ((p.canonical_name = v_mention_cn or p.name_bidx = any(v_bidxs))
                 and (p.kind = p_kind or not (p_kind = 'person' and v_scoped))
              or (not v_scoped or p.kind = p_kind)
                 and private.person_answers_to(p, v_mention_cn, v_bidxs)
                 and not exists (select 1 from public.persons o
                                  where o.user_id = p_user_id and (o.canonical_name = v_mention_cn or o.name_bidx = any(v_bidxs))
                                    and (not v_scoped or o.kind = p_kind)))) then
      status := 'stale_probe';
      return next;
      return;
    end if;
  end if;

  -- GOO-1041: the fence again, on the name the mention resolved to.
  if exists (select 1 from public.person_delete_fences f
              where f.user_id = p_user_id and f.entry_id = p_entry_id
                and (f.name_key = private.person_fence_key(p_user_id, v_cn) or f.name_key = any(v_resolved_bidxs))) then
    status := 'fenced';
    return next;
    return;
  end if;

  begin
    if p_target_id is not null then
      old_kind := v_target.kind;
      -- reconcile_person's relationship arms (GOO-457, GOO-329, GOO-938) and kind arms (3a, 3b).
      v_new_rel := case
        when v_target.relationship_set_by = 'user' then v_target.relationship
        when v_target.relationship is null and v_rel is not null then v_rel
        when v_hold then v_target.relationship
        when v_rel is not null and v_rel is distinct from v_target.relationship and v_rconf >= c_retype_min then v_rel
        else v_target.relationship end;
      v_new_kind := case
        when v_target.kind = 'person' and p_kind <> 'person' and v_kconf >= v_retype_min then p_kind
        when v_target.kind <> 'person' and p_kind <> 'person' and p_kind <> v_target.kind
             and v_kconf >= v_retype_min then p_kind
        else v_target.kind end;
      -- The sealed twin of a changed relationship, only under the row's own key version.
      v_rel_sealed := p_key_version is not null and p_relationship_enc is not null
        and (v_target.key_version is null or v_target.key_version = p_key_version)
        and v_new_rel is distinct from v_target.relationship;
      update public.persons p
         set frequency        = p.frequency + 1,
             first_mentioned  = least(p.first_mentioned, v_seen),
             last_mentioned   = greatest(p.last_mentioned, v_seen),
             relationship     = v_new_rel,
             relationship_enc = case when v_rel_sealed then p_relationship_enc else p.relationship_enc end,
             key_version      = case when v_rel_sealed and p.key_version is null then p_key_version
                                     else p.key_version end,
             kind             = v_new_kind,
             valence          = coalesce(v_val, p.valence),
             updated_at       = now()
       where p.id = v_target.id
      returning p.* into v_person;
    else
      insert into public.persons as p
        (user_id, name, canonical_name, relationship, kind, valence, frequency, first_mentioned, last_mentioned,
         name_enc, name_bidx, relationship_enc, key_version)
      values
        (p_user_id, v_name, v_cn, v_rel, p_kind, v_val, 1, v_seen, v_seen,
         case when p_key_version is not null then p_name_enc end,
         case when p_key_version is not null then p_name_bidx end,
         case when p_key_version is not null and v_rel is not null then p_relationship_enc end,
         p_key_version)
      on conflict (user_id, canonical_name, kind) do nothing
      returning p.* into v_person;
      if not found then
        status := 'stale_conflict';
        return next;
        return;
      end if;
      created := true;
      old_kind := v_person.kind;
    end if;

    insert into public.entry_persons as ep
      (entry_id, person_id, user_id, name, context, triggered_parts,
       name_enc, context_enc, triggered_parts_enc, key_version)
    values
      (p_entry_id, v_person.id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'),
       case when p_key_version is not null then p_entry_name_enc end,
       case when p_key_version is not null and nullif(p_context, '') is not null then p_context_enc end,
       case when p_key_version is not null then p_triggered_parts_enc end,
       p_key_version)
    returning ep.id into entry_person_id;

    -- GOO-938: ask whether the split row and the original are one person, once per pair ever,
    -- worded from the stored names exactly as reconcile_person words it.
    if v_split and not v_class_hit and v_person.id is distinct from v_from.id then
      insert into public.prompts as q
        (user_id, type, text, target_kind, target_id, target_id_2, payload, priority, source)
      select p_user_id, 'disambiguate',
             format('"%s" and "%s" might be the same person. Merge them?', v_from.name, v_person.name),
             'person', v_from.id, v_person.id,
             jsonb_build_object(
               'suggestedName', v_from.name,
               'reason', format('Recorded separately: relationship %s differs from %s.', v_rel,
                                coalesce(v_from.relationship, replace(public.relationship_class(v_from.name), '_', '-'))),
               'source', c_guard_source,
               'entryId', p_entry_id),
             4, c_guard_source
       where not exists (
         select 1 from public.prompts o
          where o.user_id = p_user_id and o.type = 'disambiguate' and o.target_kind = 'person'
            and ((o.target_id = v_from.id and o.target_id_2 = v_person.id)
              or (o.target_id = v_person.id and o.target_id_2 = v_from.id))
            and (o.source = c_guard_source or o.status in ('open', 'dismissed')))
      returning q.id into prompt_id;
    end if;
  exception when unique_violation then
    -- A writer outside the lock took a unique key between the probes and the write (or a retype
    -- met a row of the new kind). The block's writes are rolled back.
    status := 'stale_conflict';
    entry_person_id := null;
    prompt_id := null;
    created := false;
    old_kind := null;
    return next;
    return;
  end;

  status := 'applied';
  person_id := v_person.id;
  new_kind := v_person.kind;
  retyped := old_kind <> new_kind;
  key_version := v_person.key_version;
  updated_at := v_person.updated_at;
  return next;
end;
$function$;

revoke all on function public.reconcile_person_sealed(uuid, uuid, text, public.mention_kind, text, numeric, numeric, numeric, text, text[], uuid, timestamptz, boolean, uuid, timestamptz, text, boolean, bytea[], bytea[], integer, bytea, bytea, bytea, bytea, bytea, bytea)
  from public, anon, authenticated;
grant execute on function public.reconcile_person_sealed(uuid, uuid, text, public.mention_kind, text, numeric, numeric, numeric, text, text[], uuid, timestamptz, boolean, uuid, timestamptz, text, boolean, bytea[], bytea[], integer, bytea, bytea, bytea, bytea, bytea, bytea)
  to service_role;

comment on function public.reconcile_person_sealed(uuid, uuid, text, public.mention_kind, text, numeric, numeric, numeric, text, text[], uuid, timestamptz, boolean, uuid, timestamptz, text, boolean, bytea[], bytea[], integer, bytea, bytea, bytea, bytea, bytea, bytea) is
  'The worker''s apply-mode write of a person mention (GOO-1031, decision 031 step 10). Takes the '
  'decision the worker made on its opened roster, re-locks and re-checks it (updated_at, probes, '
  'sha256 and blind-index fences), writes it with the sealed half under the row''s own key version, '
  'and returns a status: applied, fenced, empty_name, stale_cas, stale_probe, stale_conflict, '
  'name_unavailable. No plaintext output. service_role only.';
