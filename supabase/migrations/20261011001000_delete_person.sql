-- GOO-1041: the user can delete a person.
--
-- People could only be renamed, re-related or merged; the only way to remove one was a privacy
-- request. delete_person removes one of the caller's people and what links it to their entries:
--
--   public.persons row        the name, aliases, relationship, summary and valence (and their
--                             sealed copies) go with the row;
--   public.entry_persons      every row naming the person, deleted outright. The foreign key is
--                             ON DELETE SET NULL, which would keep each row's name and context
--                             snippet with no person behind it; those are the links the copy
--                             promises to remove;
--   public.prompts            open prompts that target the person (target_kind 'person', as
--                             either target), which would otherwise point at nothing. Prompts no
--                             longer open stay: they are the user's own history.
--
-- What stays, on purpose (Nick, 2026-10-11): the entries' text, which keeps the name as typed or
-- transcribed, and insights or reflections that name the person; the copy says they may still
-- mention them. A later entry that mentions the name again creates a person again, as for any new
-- mention. A queued resynthesis that names the id skips it, as it does any id that no longer exists.
--
-- THE FENCE (Nick, 2026-10-11). detect-persons reads the roster and calls the model before it takes
-- the account lock to write, so a delete that commits mid-run was undone: reconcile_person, finding
-- no row, created the person again from the entry it was reading. delete_person now records a
-- fence for each name the person answered to (the canonical name and each alias's), and
-- reconcile_person does not create a person whose name is fenced from an entry written before the
-- fence. An entry written afterwards still can: a new mention brings them back, as the copy says.
--
--   public.person_delete_fences
--                             (user_id, name_key, kind, deleted_at). name_key is
--                             private.person_fence_key: sha256 of the account id and the canonical
--                             name, the key reconcile_person matches on (it compares canonical_name
--                             in plaintext; the GOO-1026 expand left it so). A digest, not the name:
--                             the person is gone. Ids and keys only. RLS on, no policy, no client
--                             grant; cascades with the account.
--   retention                 30 days (decision 032, "The person-delete fence"), purged hourly by
--                             pg_cron (purge-person-delete-fences). Long enough for every retry
--                             and recovery of an entry in flight at the delete (queue messages do
--                             not outlive the day, GOO-859) and for a failed entry the user retries
--                             soon after; past it, re-analysing an entry written before the delete
--                             may bring the person back, as a new entry naming them would.
--
-- Guards as every GoodParts destructive RPC: the GoodParts app only, never a connector, the
-- expected caller asserted, the account lock (the worker writes people and their mentions under it,
-- so an in-flight entry cannot re-attach a mention to the row as it goes). Raises person_not_found (P0002) when the
-- caller has no such person, as delete_part does. The app re-reads to verify.
--
-- Re-runnable: create if not exists, create or replace, grants restated, guarded unschedule.

set lock_timeout = '5s';
set statement_timeout = '60s';

create table if not exists public.person_delete_fences (
  user_id uuid not null references auth.users (id) on delete cascade,
  name_key bytea not null check (octet_length(name_key) = 32),
  kind public.mention_kind not null,
  deleted_at timestamptz not null,
  primary key (user_id, name_key)
);
create index if not exists person_delete_fences_deleted_at_idx on public.person_delete_fences (deleted_at);

alter table public.person_delete_fences enable row level security;
revoke all on table public.person_delete_fences from public, anon, authenticated;

comment on table public.person_delete_fences is
  'GOO-1041: one row per name a deleted person answered to (sha256 of account and canonical name), '
  'so reconcile_person does not create them again from an entry written before the delete. Keys '
  'only. Kept 30 days (purge-person-delete-fences). No client grant.';

create or replace function private.person_fence_key(p_user_id uuid, p_canonical_name text)
returns bytea
language sql
immutable
set search_path = ''
as $$
  select sha256(convert_to(p_user_id::text || ':' || p_canonical_name, 'UTF8'))
$$;

revoke all on function private.person_fence_key(uuid, text) from public, anon, authenticated, service_role;

comment on function private.person_fence_key(uuid, text) is
  'GOO-1041: the person-delete fence key, sha256 of the account id and a canonical name.';

create or replace function private.purge_person_delete_fences()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_n integer;
begin
  delete from public.person_delete_fences where deleted_at < now() - interval '30 days';
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function private.purge_person_delete_fences() from public, anon, authenticated, service_role;

comment on function private.purge_person_delete_fences() is
  'GOO-1041: deletes person-delete fences older than 30 days; returns how many. pg_cron, hourly.';

do $$
begin
  if exists (select 1 from cron.job where jobname = 'purge-person-delete-fences') then
    perform cron.unschedule('purge-person-delete-fences');
  end if;
end;
$$;

select cron.schedule(
  'purge-person-delete-fences',
  '37 * * * *',
  $$ select private.purge_person_delete_fences() $$
);

create or replace function public.delete_person(p_person_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  goo856_no_connector constant boolean := private.refuse_connector();
  v_uid uuid := auth.uid();
  v_person public.persons%rowtype;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  perform public.lock_account_for_write(v_uid);

  select * into v_person from public.persons where id = p_person_id and user_id = v_uid for update;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  -- The fence (header): every name the person answered to, as reconcile_person canonicalizes it.
  insert into public.person_delete_fences (user_id, name_key, kind, deleted_at)
  select v_uid, private.person_fence_key(v_uid, k.cn), v_person.kind, clock_timestamp()
    from (select v_person.canonical_name as cn
          union
          select public.canonicalize_part_name(a) from unnest(v_person.name_aliases) a) k
   where coalesce(k.cn, '') <> ''
  on conflict (user_id, name_key) do update
     set kind = excluded.kind, deleted_at = excluded.deleted_at;

  delete from public.entry_persons where user_id = v_uid and person_id = p_person_id;
  delete from public.prompts
   where user_id = v_uid and target_kind = 'person' and status = 'open'
     and (target_id = p_person_id or target_id_2 = p_person_id);
  delete from public.persons where id = p_person_id and user_id = v_uid;
end;
$$;

revoke all on function public.delete_person(uuid) from public, anon, authenticated, service_role;
grant execute on function public.delete_person(uuid) to authenticated;

comment on function public.delete_person(uuid) is
  'GOO-1041: deletes one of the caller''s people, every entry_persons row naming it and the open '
  'prompts that target it, and fences its names against entries written before (person_delete_fences). '
  'Entries'' text and insights stay. GoodParts only, never a connector, the expected caller '
  'asserted, under the account lock. person_not_found (P0002) when absent.';

-- reconcile_person: 20261003000004's, unchanged but for the fence (header) and the entry's
-- written time it reads for it.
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
  -- GOO-938: the payload source of the guard's prompt (detect-person-duplicates keys on it).
  c_guard_source constant text := 'relationship_guard';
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
  v_written timestamptz;  -- GOO-1041: when the entry was written, for the person-delete fence
  -- GOO-938: the relationship guard (header).
  v_name           text := p_name;  -- written to entry_persons and a new row; the derived name on a split
  v_target         public.persons%rowtype;
  v_target_name_cls text;
  v_derived        text;
  v_derived_cn     text;
  v_incoming_cls   text;
  v_guard_from_id  uuid;
  v_guard_from_name text;
  v_guard_from_rel text;
  v_label_conflicts boolean := false; -- the candidate's stored label names a different relationship
  v_label_is_class boolean := false;  -- ... and is a classed label: it, not just the name, says so
  v_class_hit      boolean := false;  -- the split landed on an existing holder of the class
  v_hold_rel       boolean := false;  -- a merged alias held a conflicting fold: keep the stored label
  v_updated        boolean := false;
begin
  if v_cn is null or v_cn = '' then
    return;
  end if;

  v_scoped := v_kconf >= c_retype_min;

  -- GOO-620: the tenancy check also reads the entry's effective date.
  select coalesce(e.occurred_at, e.created_at), e.created_at into v_seen, v_written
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

  -- GOO-938: the relationship guard (header). The candidate is already locked.
  if v_target_id is not null
     and p_kind = 'person' and v_target_kind = 'person'
     and public.relationship_class(p_name) is not null
     and v_rel is not null and v_rconf >= c_retype_min
  then
    select * into v_target from public.persons p where p.id = v_target_id;
    v_target_name_cls := public.relationship_class(v_target.name);
    v_label_conflicts := v_target.relationship is not null
                         and public.relationships_conflict(v_rel, v_target.relationship);
    v_label_is_class  := public.relationship_class(v_target.relationship) is not null;
    if (case
         -- A relationship name decides. The stored label overrules it only when that label names a
         -- different relationship from the name and agrees with the incoming one ("Mom" stored as
         -- stepmother: GOO-329 corrupted her, or the user's "Mom" is her stepmother). A generic
         -- ("parent") or unmapped ("mother (deceased)") stored label cannot switch the guard off.
         when v_target_name_cls is not null then
           public.relationships_conflict(v_rel, v_target.name)
           and not (v_target.relationship is not null
                    and public.relationships_conflict(v_target.relationship, v_target.name)
                    and not v_label_conflicts)
         -- No relationship name ("Margaret", alias Mom): the stored label decides.
         else v_label_conflicts
       end)
    then
      if exists (
        select 1 from unnest(v_target.name_aliases) a
         where public.relationship_class(a) is not null
           and not public.relationships_conflict(a, v_rel)
      ) then
        -- The user merged a person of this relationship into the candidate: fold, keep the label.
        v_hold_rel := true;
      else
        v_derived    := public.relationship_display(v_rel);
        v_derived_cn := public.canonicalize_part_name(v_derived);
      end if;
    end if;
  end if;

  if v_derived_cn is not null and v_derived_cn <> '' and v_derived_cn <> v_cn then
    v_guard_from_id   := v_target_id;
    v_guard_from_name := v_target.name;
    v_guard_from_rel  := coalesce(v_target.relationship, replace(v_target_name_cls, '_', '-'));
    v_incoming_cls    := public.relationship_class(v_rel);
    v_name            := v_derived;
    v_cn              := v_derived_cn;
    v_target_id       := null;

    -- 1. The derived name, outright or as an alias (a split row the user renamed).
    select p.id into v_target_id
      from public.persons p
     where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_guard_from_id
       and (p.canonical_name = v_derived_cn
            or exists (select 1 from unnest(p.name_aliases) a
                        where public.canonicalize_part_name(a) = v_derived_cn))
     order by (p.canonical_name = v_derived_cn) desc, p.frequency desc, p.last_mentioned desc nulls last
     limit 1
     for update;

    -- 2. The one person who holds the incoming class: by stored label, or by name when unlabelled.
    --    Only when the candidate's own classed label conflicts too: a split decided by the name
    --    alone (an unlabelled "Mum", a "Dad" stored as parent) is too weak a signal to move the
    --    mention onto somebody else without asking, so it takes the derived row and the prompt.
    if v_target_id is null and v_incoming_cls is not null and v_label_conflicts and v_label_is_class
       and (select count(*) from public.persons p
             where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_guard_from_id
               and (public.relationship_class(p.relationship) = v_incoming_cls
                    or (p.relationship is null and public.relationship_class(p.name) = v_incoming_cls))) = 1
    then
      select p.id into v_target_id
        from public.persons p
       where p.user_id = p_user_id and p.kind = 'person' and p.id <> v_guard_from_id
         and (public.relationship_class(p.relationship) = v_incoming_cls
              or (p.relationship is null and public.relationship_class(p.name) = v_incoming_cls))
       for update;
      v_class_hit := v_target_id is not null;
    end if;

    -- 3. Otherwise the insert below creates (or, racing, bumps) the derived row.
    v_target_kind := case when v_target_id is not null then 'person'::public.mention_kind end;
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
                 -- GOO-938: a fold through a merged alias keeps the merged person's label.
                 when v_hold_rel then p.relationship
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
        values (p_entry_id, v_id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

        v_updated := true;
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
  -- GOO-1041: the person-delete fence (header). A person the user deleted is not created again
  -- from an entry written before the delete: a run that read the roster and called the model
  -- before the delete took the account lock would otherwise undo it. Only creation is fenced; a
  -- mention that lands on a live row above is not the deleted person. Kind is not compared: the
  -- model's reading of a subject's kind is not what the user deleted.
  if not v_updated and exists (
    select 1 from public.person_delete_fences f
     where f.user_id = p_user_id and f.name_key = private.person_fence_key(p_user_id, v_cn)
       and f.deleted_at > v_written
  ) then
    return;
  end if;

  if not v_updated then
    insert into public.persons
      (user_id, name, canonical_name, relationship, kind, valence, frequency, first_mentioned, last_mentioned)
    values
      (p_user_id, v_name, v_cn, v_rel, p_kind, v_val, 1, v_seen, v_seen)  -- GOO-620; was now(), now()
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
            when v_hold_rel  -- GOO-938
              then public.persons.relationship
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
    values (p_entry_id, v_id, p_user_id, v_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

    v_old := v_new;
  end if;

  -- GOO-938: ask whether the split row and the original are one person, once per pair ever.
  if v_guard_from_id is not null and not v_class_hit and v_id is distinct from v_guard_from_id then
    insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority)
    select p_user_id, 'disambiguate',
           format('"%s" and "%s" might be the same person. Merge them?', v_guard_from_name, p.name),
           'person', v_guard_from_id, v_id,
           jsonb_build_object(
             'suggestedName', v_guard_from_name,
             'reason', format('Recorded separately: relationship %s differs from %s.', v_rel, v_guard_from_rel),
             'source', c_guard_source,
             'entryId', p_entry_id),
           4
      from public.persons p
     where p.id = v_id
       -- Any person disambiguate prompt already about the pair, in either order: a guard prompt of
       -- any status (a dismissal is final), or the duplicate stage's while open or dismissed.
       and not exists (
         select 1 from public.prompts q
          where q.user_id = p_user_id and q.type = 'disambiguate' and q.target_kind = 'person'
            and ((q.target_id = v_guard_from_id and q.target_id_2 = v_id)
              or (q.target_id = v_id and q.target_id_2 = v_guard_from_id))
            and (q.payload ->> 'source' = c_guard_source or q.status in ('open', 'dismissed')));
  end if;

  return query select v_id, v_old, v_new, (v_old <> v_new);
end;
$$;

revoke all on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[]) from public, anon, authenticated;
grant execute on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[]) to service_role;


reset statement_timeout;
reset lock_timeout;
