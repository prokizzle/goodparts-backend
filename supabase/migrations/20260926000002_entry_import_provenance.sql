-- GOO-620 PR 1 — Day-Zero import provenance, and part/person dates from the entry's effective
-- date (decision 017 §2-§3).
--
-- Additive. Every existing row reads source 'take', with no import_id and a null occurred_at.
-- submit_entry and submit_audio_entry name none of the new columns (20260921000001:163-166 and
-- 404-411), so the default keeps their inserts correct. Clients hold SELECT only on entries
-- (20260917000004): the new columns are readable by the owner and writable by no client.
--
-- The three CHECKs and the foreign key are NOT VALID, for 20260808000002:67-74's reason: every
-- existing row is trivially valid, and a VALIDATE would hold its lock across a scan of entries.
-- They are enforced on every row written from here on.
--
-- The CLI applies this file statement by statement, not as one transaction, so every statement
-- can be re-run on its own, and entry_imports is locked down directly after its create: until its
-- RLS and revoke run, Supabase's default privileges give anon and authenticated every verb on it.
--
-- reconcile_part and reconcile_person keep their signatures, so there is no DROP window and the
-- deployed worker's positional calls (stages/analyze.ts, stages/detect-persons.ts) are untouched.
-- Both now date by the entry's effective date, coalesce(occurred_at, created_at):
-- first = least(first, effective) and last = greatest(last, effective), which skip NULL.
-- That changes behaviour for takes too, on purpose (017:42-44): parts.last_seen and
-- persons.last_mentioned become the take's admit time rather than the time the pipeline ran, and
-- a re-analysis no longer moves them to today. The worker only sorts by these columns
-- (analyze.ts:207, detect-rename-candidates.ts:231, suggest-prompts.ts:192 and :200,
-- detect-duplicates.ts:253, synthesize-memory.ts:338, detect-persons.ts:222,
-- detect-person-duplicates.ts:225); none compares them against a threshold.
-- parts_preserve_user_corrections (20260920000019:555-586) never touches them, and merge_parts
-- (20260925000003:414-415) and merge_persons (20260923000001:96-97) already combine them the same
-- way.

set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.entries add column if not exists occurred_at timestamptz;
-- A constant default: metadata-only on PostgreSQL 17, no rewrite.
alter table public.entries add column if not exists source text not null default 'take';
alter table public.entries add column if not exists import_id uuid;

alter table public.entries drop constraint if exists entries_source_known;
alter table public.entries
  add constraint entries_source_known check (source in ('take', 'import')) not valid;
alter table public.entries drop constraint if exists entries_import_matches_source;
alter table public.entries
  add constraint entries_import_matches_source check ((source = 'import') = (import_id is not null)) not valid;
alter table public.entries drop constraint if exists entries_occurred_not_after_admit;
alter table public.entries
  add constraint entries_occurred_not_after_admit check (occurred_at is null or occurred_at <= created_at) not valid;

comment on column public.entries.occurred_at is 'When the writing happened, if an import says (GOO-620, decision 017). Null for a take and for an undated import. Display and the part and person dates use coalesce(occurred_at, created_at). Never later than created_at.';
comment on column public.entries.source is 'take: admitted by submit_entry or submit_audio_entry. import: admitted by import_entries, in the batch named by import_id.';
comment on column public.entries.import_id is 'The entry_imports batch an imported entry came in with. Null for a take.';
-- Replaces 20260916000001:45-49 ("Set once by the worker's chargeTrialOnce"): the import RPC is
-- now a second writer, and on an import the stamp means exempt, not charged.
comment on column public.entries.trial_counted_at is 'When this entry was settled against the owner''s lifetime trial (GOO-551). For a take, the worker''s chargeTrialOnce sets it once at completion, and a re-analysis finds it set and does not charge again. For an import (source = ''import''), import_entries sets it at admission, which makes chargeTrialOnce a no-op, so imports never use the trial (GOO-620). Null means never counted: takes from before this column that were not enriched, and entries merged in by claim_anonymous_data.';

-- 017:50-57: undo, the cap, cost accounting. RLS and the revoke come directly after the create.
-- No policy and no client grant: the table is reachable only through import_entries, and holds
-- nothing for anon either.
create table if not exists public.entry_imports (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users(id) on delete cascade,
  source_kind text not null check (source_kind in ('chatgpt', 'text', 'file')),
  entry_count integer not null check (entry_count > 0),
  -- import_entries requires it; nullable only so the claim can drop a key the destination used.
  client_key  text check (char_length(client_key) between 1 and 200),
  created_at  timestamptz not null default now()
);
alter table public.entry_imports enable row level security;
revoke all on table public.entry_imports from public, anon, authenticated;
-- One index serves the cap check, the auth.users cascade and replay. NULLs are distinct, so rows
-- whose key the claim dropped coexist. Deliberately NOT unique(user_id): the claim re-owns rows,
-- and a claimed account can then hold two imports.
create unique index if not exists entry_imports_user_client_key_idx on public.entry_imports (user_id, client_key);
comment on table public.entry_imports is 'One Day-Zero import (GOO-620, decision 017): the cap (one per account, enforced in import_entries under the account lock), provenance for a future undo, and cost accounting (llm_calls joined through entries.import_id). Written only by import_entries; re-owned by claim_anonymous_data.';

-- The default ON DELETE, NO ACTION. Not CASCADE: that would be a second way to delete entries,
-- against 20260916000002:40-41. NO ACTION is checked at the end of the statement, after the
-- auth.users cascade has removed both tables (delete_account, 20260920000002:148), and a claim
-- that forgot to re-own entry_imports fails with 23503 at its final delete of the anonymous user
-- instead of stranding provenance.
alter table public.entries drop constraint if exists entries_import_id_fkey;
alter table public.entries
  add constraint entries_import_id_fkey foreign key (import_id) references public.entry_imports(id) not valid;
-- squawk-ignore require-concurrent-index-creation
create index if not exists entries_import_id_idx on public.entries (import_id) where import_id is not null;

-- reconcile_part, restated from 20260920000019:493-528. Only the v_seen declaration, the tenancy
-- lookup and the dates in the update and the insert change.
create or replace function public.reconcile_part(
  p_user_id uuid, p_entry_id uuid, p_name text, p_role public.role_category,
  p_description text, p_sentiment numeric, p_quote text, p_stance text
) returns table (part_id uuid, name text, role_category public.role_category, description text)
language plpgsql security definer set search_path = public, pgmq, extensions as $$
declare
  v_cn text := public.canonicalize_part_name(p_name);
  v_part public.parts;
  v_seen timestamptz;  -- GOO-620: the entry's effective date
begin
  perform public.lock_account_for_write(p_user_id);
  -- GOO-620 (017:42-44): the tenancy check also reads the entry's effective date.
  select coalesce(e.occurred_at, e.created_at) into v_seen
    from public.entries e where e.id = p_entry_id and e.user_id = p_user_id;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;
  if coalesce(v_cn, '') = '' then return; end if;
  select p.* into v_part from public.parts p
    where p.user_id = p_user_id and (p.canonical_name = v_cn or exists (
      select 1 from unnest(p.name_aliases) a where public.canonicalize_part_name(a) = v_cn))
    order by (p.canonical_name = v_cn) desc, p.created_at, p.id limit 1 for update;
  if found then
    update public.parts p set frequency = p.frequency + 1,
      first_seen = least(p.first_seen, v_seen),    -- GOO-620; least/greatest skip NULL
      last_seen = greatest(p.last_seen, v_seen),   -- GOO-620; was now()
      role_category = case when p.role_category_set_by = 'user' then p.role_category else p_role end,
      description = case when p.description_set_by = 'user' then p.description else coalesce(p_description, p.description) end,
      updated_at = now()
      where p.id = v_part.id returning p.* into v_part;
  else
    insert into public.parts(user_id, name, canonical_name, role_category, description, frequency, first_seen, last_seen)
      values (p_user_id, p_name, v_cn, p_role, p_description, 1, v_seen, v_seen)  -- GOO-620; was now(), now()
      returning * into v_part;
  end if;
  insert into public.entry_parts(entry_id, part_id, user_id, name, role_category, sentiment, quote, stance)
    values (p_entry_id, v_part.id, p_user_id, v_part.name, v_part.role_category, p_sentiment, p_quote, p_stance);
  return query select v_part.id, v_part.name, v_part.role_category, v_part.description;
end;
$$;
revoke all on function public.reconcile_part(uuid, uuid, text, public.role_category, text, numeric, text, text) from public, anon, authenticated;
grant execute on function public.reconcile_part(uuid, uuid, text, public.role_category, text, numeric, text, text) to service_role;

-- reconcile_person, restated from 20260821000001:41-267 with only the GOO-620 lines added: the
-- v_seen declaration, the tenancy lookup, and the mention dates in the update, the insert and the
-- insert's ON CONFLICT arm. Owner decision 2026-09-25: the import lane runs person detection too,
-- so without this every person in an imported 2023 entry would read "last mentioned today", and
-- the ChatGPT connector orders people by last_mentioned (goodparts-web mcp/route.ts:340-341).
create or replace function public.reconcile_person(
  p_user_id                 uuid,
  p_name                    text,
  p_kind                    public.mention_kind,
  p_relationship            text,
  p_valence                 numeric,
  p_kind_confidence         numeric,
  p_relationship_confidence numeric,
  p_entry_id                uuid,
  p_context                 text,
  p_triggered_parts         text[]
) returns table (
  person_id uuid,
  old_kind  public.mention_kind,
  new_kind  public.mention_kind,
  retyped   boolean
)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  c_retype_min constant numeric := 0.7;
  -- GOO-461: retyping INTO 'situation' needs stronger evidence than the
  -- ordinary bar. Situations are fuzzier than pets/places (no animal word or
  -- location phrase to anchor on), so a 0.7-0.84 reading attaches the mention
  -- to the existing row (row 2 posture: frequency bumps, kind unchanged)
  -- instead of moving an established person/pet/place. One-directional:
  -- corrections OUT of situation keep c_retype_min.
  c_situation_retype_min constant numeric := 0.85;
  v_cn    text    := public.canonicalize_part_name(p_name);
  v_rel   text    := nullif(trim(coalesce(p_relationship, '')), '');
  v_val   numeric := case when p_valence is null then null
                          else least(1, greatest(-1, p_valence)) end;
  v_kconf numeric := least(1, greatest(0, coalesce(p_kind_confidence, 0)));
  v_rconf numeric := least(1, greatest(0, coalesce(p_relationship_confidence, 0)));
  -- The kind-retype bar for THIS detection (GOO-461): raised when the detected
  -- kind is situation, ordinary otherwise. Scoping (v_scoped) and the
  -- relationship arms deliberately stay on c_retype_min — only moving a kind
  -- INTO situation is held to the higher bar.
  v_retype_min numeric := case when p_kind = 'situation' then c_situation_retype_min else c_retype_min end;
  -- Confident detections resolve names within their own kind (header). One flag
  -- feeds all three redirect predicates so they cannot drift apart.
  v_scoped boolean;
  -- The alias holder, carried as a ROW (header): id and kind survive the
  -- redirect, not just the canonical string.
  v_alias_id   uuid;
  v_alias_kind public.mention_kind;
  v_alias_cn   text;
  v_target_id   uuid;
  v_target_kind public.mention_kind;
  v_old   public.mention_kind;
  v_new   public.mention_kind;
  v_id    uuid;
  v_seen  timestamptz;  -- GOO-620: the entry's effective date
begin
  if v_cn is null or v_cn = '' then
    return;
  end if;

  v_scoped := v_kconf >= c_retype_min;

  -- GOO-620: the tenancy check also reads the entry's effective date.
  select coalesce(e.occurred_at, e.created_at) into v_seen
    from public.entries e
   where e.id = p_entry_id and e.user_id = p_user_id;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;

  -- Alias redirect (GOO-346). Locking, the outright-holder precedence and the
  -- post-lock re-check are 20260805000002's, unchanged; what is new is the
  -- kind scope on all three probes for confident detections (header), and that
  -- the redirect resolves to the alias holder's ROW rather than its canonical
  -- string. The outright-holder gate is scoped along with the alias lookup on
  -- purpose: a pet holding "charlie" outright must not block a confident
  -- PERSON detection from redirecting through a renamed person's alias.
  if not exists (
    select 1 from public.persons p
     where p.user_id = p_user_id and p.canonical_name = v_cn
       and (not v_scoped or p.kind = p_kind)
  ) then
    select p.id, p.kind, p.canonical_name
      into v_alias_id, v_alias_kind, v_alias_cn
      from public.persons p
     where p.user_id = p_user_id
       and (not v_scoped or p.kind = p_kind)
       and exists (
         select 1 from unnest(p.name_aliases) a
          where public.canonicalize_part_name(a) = v_cn
       )
     order by p.frequency desc, p.last_mentioned desc nulls last
     limit 1
     for update;
    if v_alias_id is not null
       and not exists (
         select 1 from public.persons p
          where p.user_id = p_user_id and p.canonical_name = v_cn
            and (not v_scoped or p.kind = p_kind)
       )
    then
      v_cn := v_alias_cn;
    else
      v_alias_id := null;
    end if;
  end if;

  -- Candidate selection, per the decision table. A redirect already chose AND
  -- locked its row — the alias holder is the candidate, full stop; running the
  -- preference sort at the redirected canonical instead would let a same-name
  -- row of another kind coexisting there outrank the row whose alias fired
  -- (the header's "bare Sara must still land on the pet" case, lost exactly
  -- when a person Sarah legally coexists at 'sarah'). Otherwise the preference
  -- order encodes rows 1 and 3a: exact kind, then the generic person row, then
  -- frequency. The exact-kind-first preference is also what makes the 3a/3b
  -- retypes safe against the wide key in a single-writer world: a retype INTO
  -- kind K only happens when no kind-K row holds this canonical, because that
  -- row would have been the candidate.
  if v_alias_id is not null then
    v_target_id   := v_alias_id;
    v_target_kind := v_alias_kind;
  else
    select p.id, p.kind into v_target_id, v_target_kind
      from public.persons p
     where p.user_id = p_user_id and p.canonical_name = v_cn
     order by (p.kind = p_kind) desc,
              (p.kind = 'person') desc,
              p.frequency desc,
              p.last_mentioned desc nulls last
     limit 1
     for update;
  end if;

  if v_target_id is not null then
    v_old := v_target_kind;
    -- Row 3c: a confident PERSON detection against a specialized candidate is
    -- a NEW subject, not a demotion. Fall through to the insert below. (A
    -- redirect can never land here: confident detections redirect only within
    -- their own kind, so a redirected candidate always matches p_kind or the
    -- detection was not confident.)
    if not (v_target_kind <> p_kind
            and p_kind = 'person'
            and v_scoped) then
      begin
        update public.persons p
           set frequency      = p.frequency + 1,
               -- GOO-620; least/greatest skip NULL. Was last_mentioned = now().
               first_mentioned = least(p.first_mentioned, v_seen),
               last_mentioned = greatest(p.last_mentioned, v_seen),
               relationship   = case
                 -- GOO-457: a user-owned relationship is untouchable by detection.
                 when p.relationship_set_by = 'user' then p.relationship
                 -- fill when empty: the pre-GOO-329 first-write rule, kept
                 when p.relationship is null and v_rel is not null then v_rel
                 -- confident overwrite of a different stored relationship (GOO-329)
                 when v_rel is not null
                      and v_rel is distinct from p.relationship
                      and v_rconf >= c_retype_min
                   then v_rel
                 else p.relationship
               end,
               kind = case
                 -- 3a: specialize the generic default. (v_retype_min, not
                 -- c_retype_min: situation targets carry the raised bar.)
                 when p.kind = 'person' and p_kind <> 'person'
                      and v_kconf >= v_retype_min
                   then p_kind
                 -- 3b: correct between specialized kinds, same raised bar
                 -- when the target is situation.
                 when p.kind <> 'person' and p_kind <> 'person'
                      and p_kind <> p.kind
                      and v_kconf >= v_retype_min
                   then p_kind
                 else p.kind
               end,
               valence    = coalesce(v_val, p.valence),
               updated_at = now()
         where p.id = v_target_id
         returning p.id, p.kind into v_id, v_new;

        insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
        values (p_entry_id, v_id, p_user_id, p_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

        return query select v_id, v_old, v_new, (v_old <> v_new);
        return;
      exception when unique_violation then
        -- A concurrent writer minted a row of the detected kind between our
        -- candidate select and this retype (the exact-kind-first argument
        -- above holds within one snapshot, not across sessions). That 23505
        -- would otherwise fail the entry TERMINALLY (pipeline failures do not
        -- retry) — instead fall through to the insert below, whose ON CONFLICT
        -- bumps the row that won the race. The subtransaction rolled this
        -- block's writes back, so nothing double-counts.
      end;
    end if;
  end if;

  -- No candidate, row 3c, or a lost retype race: create (or bump) the detected
  -- kind's own row. ON CONFLICT is the concurrent-writer safety net, now on
  -- the kind-scoped key; its relationship arms mirror the update above so a
  -- race does not silently drop a confident detection (GOO-329/GOO-457). The
  -- returned tuple reports old = new: nothing was retyped — this is a fresh
  -- subject, not a transition from the candidate the 3c branch declined.
  insert into public.persons
    (user_id, name, canonical_name, relationship, kind, valence, frequency, first_mentioned, last_mentioned)
  values
    (p_user_id, p_name, v_cn, v_rel, p_kind, v_val, 1, v_seen, v_seen)  -- GOO-620; was now(), now()
  on conflict (user_id, canonical_name, kind) do update
    set frequency      = public.persons.frequency + 1,
        -- GOO-620; was last_mentioned = now().
        first_mentioned = least(public.persons.first_mentioned, v_seen),
        last_mentioned = greatest(public.persons.last_mentioned, v_seen),
        relationship   = case
          when public.persons.relationship_set_by = 'user'
            then public.persons.relationship
          when public.persons.relationship is null and excluded.relationship is not null
            then excluded.relationship
          when excluded.relationship is not null
               and excluded.relationship is distinct from public.persons.relationship
               and v_rconf >= c_retype_min
            then excluded.relationship
          else public.persons.relationship
        end,
        valence        = coalesce(excluded.valence, public.persons.valence),
        updated_at     = now()
  returning id, kind into v_id, v_new;

  insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
  values (p_entry_id, v_id, p_user_id, p_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

  return query select v_id, v_new, v_new, false;
end;
$$;

revoke all on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[]) from public, anon, authenticated;
grant execute on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[]) to service_role;

reset lock_timeout;
reset statement_timeout;
