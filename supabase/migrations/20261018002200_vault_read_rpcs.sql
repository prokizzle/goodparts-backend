-- GOO-1034 PR0 — the reads the vault needs that RLS cannot serve, and the rollout switches
-- (decision 031 step 13).
--
-- WHY
--   Step 13 moves the app's reads onto the vault, which reads through PostgREST with the caller's
--   own JWT. Two reads are deliberately narrowed for that JWT today, because old bundles read the
--   same tables directly until step 15 and cannot show a sealed-only value: insights_select_own
--   requires a title and a body (GOO-1146 B3), and private.system_relationship_candidates offers no
--   edge whose endpoint holds sealed-only checked text (B2b). RLS cannot tell the vault from a
--   client holding the same JWT, so neither is relaxed. Two other reads return plaintext the vault
--   must open instead: get_undoable_merge's secondary name and related_parts_for_mention's part
--   names.
--
-- WHAT THIS DOES
--   * vault_insights(p_limit, p_before_created_at, p_before_id) and vault_insight(p_id): the
--     caller's insights, sealed-only ones included, with the sealed siblings and key_version, their
--     cited entries and parts embedded as the vault's PostgREST select shapes them (title_enc and
--     summary_enc on the entries, name_enc on the parts). Active only for the list (no expiry or
--     one in the future), keyset-paged newest first, as the vault pages insights.
--   * vault_system_edges(p_part_id): the candidates with sealed-only endpoints included
--     (p_include_sealed_only, new on the private function), each endpoint's sealed description,
--     summary, lists, name and aliases attached as source_sealed and target_sealed. The vault opens
--     them and runs the crisis check the app runs on plaintext (systemEdgesMapper.ts). The direct
--     RPCs system_edges and system_edges_for_part keep the filter.
--   * vault_undoable_merge(p_primary_part_id): get_undoable_merge plus the snapshot's secondary
--     name_enc and key_version (nested per-column _enc, GOO-1031 notes).
--   * vault_related_parts_for_mention(p_person_id, p_limit): related_parts_for_mention plus each
--     part's name_enc and key_version.
--   * vault_list_visits(p_part_id, p_limit, p_kind): list_visits plus each Visit's label_enc, note_enc
--     and key_version; part_visits has no client SELECT grant, so the RPC is the only door.
--   * kill_switches gains the keys vault_reads and vault_writes, seeded for goodparts, disabled.
--     The app flips its reads (PR2) and writes (PR3) on them; off is today's PostgREST path, so a
--     rollback is a switch, not an OTA. An old bundle ignores keys it does not know.
--   Every function is SECURITY DEFINER, checks the app first (GOO-856), refuses a connector token
--   (the ChatGPT connector keeps its filtered direct reads) and is granted to authenticated only.
--   Part suggestions, letters, appearances and findings need nothing: their RLS serves the caller's
--   own rows with the sealed columns.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing calls these until PR1's routes, and the switches are off. The direct RPCs and policies
--   the deployed app and worker use are unchanged.

set lock_timeout = '5s';
set statement_timeout = '60s';

-- ---- the candidates take an include-sealed-only flag -----------------------------------------------

-- A defaulted parameter is a new overload, so the old one goes first; the two direct RPCs call it
-- by position and resolve to this one. Dropping the new signature too keeps a re-run safe.
drop function if exists private.system_relationship_candidates(uuid, uuid);
drop function if exists private.system_relationship_candidates(uuid, uuid, boolean);
create function private.system_relationship_candidates(p_uid uuid, p_part_id uuid default null, p_include_sealed_only boolean default false)
 RETURNS SETOF system_edge_candidate
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select r.id, r.type, r.user_verdict, r.user_verdict_type,
         s.id, s.name, s.role_category, s.description, s.summary, s.name_aliases, s.beliefs, s.triggers,
         t.id, t.name, t.role_category, t.description, t.summary, t.name_aliases, t.beliefs, t.triggers,
         coalesce((
           select jsonb_agg(jsonb_build_object(
             'entryId', e.id, 'createdAt', e.created_at, 'sourceKind', re.source_kind)
             order by e.created_at, e.id)
             from public.part_relationship_evidence re
             join public.entries e on e.id = re.entry_id and e.user_id = p_uid
            where re.relationship_id = r.id and re.user_id = p_uid and re.type = r.type
         ), '[]'::jsonb)
    from public.part_relationships r
    join public.parts s on s.id = r.source_part_id and s.user_id = p_uid
    join public.parts t on t.id = r.target_part_id and t.user_id = p_uid
   where r.user_id = p_uid
     and (p_part_id is null or s.id = p_part_id or t.id = p_part_id)
     and r.type = 'supportive'
     and upper(btrim(s.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
     and upper(btrim(t.role_category::text)) in ('EXILE', 'UNKNOWN')
     and not (upper(btrim(s.role_category::text)) = 'UNKNOWN' and upper(btrim(t.role_category::text)) = 'UNKNOWN')
     and upper(btrim(s.role_category::text)) <> 'SELF'
     and upper(btrim(t.role_category::text)) <> 'SELF'
     -- GOO-1146 B2b: the app holds every endpoint's description, summary and lists to its crisis
     -- check (systemEdgesMapper.ts), on the plaintext. A sealed-only one reads as null there, so an
     -- edge touching it is not offered to the direct RPCs: hidden until the app reads through the
     -- vault, never shown unchecked. GOO-1034: the vault's variant asks for them (it opens the
     -- values and runs the same check), with p_include_sealed_only.
     and (p_include_sealed_only or not ((s.description is null and s.description_enc is not null)
              or (s.summary is null and s.summary_enc is not null)
              or (s.beliefs is null and s.beliefs_enc is not null)
              or (s.triggers is null and s.triggers_enc is not null)))
     and (p_include_sealed_only or not ((t.description is null and t.description_enc is not null)
              or (t.summary is null and t.summary_enc is not null)
              or (t.beliefs is null and t.beliefs_enc is not null)
              or (t.triggers is null and t.triggers_enc is not null)))
     and (r.user_verdict is distinct from 'dismissed' or r.user_verdict_type is distinct from r.type)
     and (select count(distinct re.entry_id)
            from public.part_relationship_evidence re
            join public.entries e on e.id = re.entry_id and e.user_id = p_uid
           where re.relationship_id = r.id and re.user_id = p_uid and re.type = r.type
             and re.source_kind in ('lived_take', 'other_seed'))
         >= greatest(
              case when upper(btrim(s.role_category::text)) = 'UNKNOWN'
                     or upper(btrim(t.role_category::text)) = 'UNKNOWN' then 3 else 2 end
              - case when r.user_verdict = 'confirmed' and r.user_verdict_type = r.type then 1 else 0 end,
              1
            )

union all
select p.rep_id, 'polarized'::text,
       case when p.confirmed then 'confirmed' end, case when p.confirmed then 'polarized' end,
       s.id, s.name, s.role_category, s.description, s.summary, s.name_aliases, s.beliefs, s.triggers,
       t.id, t.name, t.role_category, t.description, t.summary, t.name_aliases, t.beliefs, t.triggers,
       coalesce((
         select jsonb_agg(jsonb_build_object(
           'entryId', e.id, 'createdAt', e.created_at, 'sourceKind', ev.source_kind)
           order by e.created_at, e.id)
           from (select distinct re.entry_id, re.source_kind
                   from public.part_relationship_evidence re
                  where re.relationship_id = any(p.rel_ids) and re.user_id = p_uid
                    and re.type = 'polarized') ev
           join public.entries e on e.id = ev.entry_id and e.user_id = p_uid
       ), '[]'::jsonb)
  from (
    select least(r.source_part_id, r.target_part_id) as a_id,
           greatest(r.source_part_id, r.target_part_id) as b_id,
           -- The row already oriented low id to high id represents the pair, so its id is stable.
           (array_agg(r.id order by (r.source_part_id < r.target_part_id) desc, r.id))[1] as rep_id,
           array_agg(r.id) as rel_ids,
           coalesce(bool_or(r.user_verdict = 'dismissed' and r.user_verdict_type = 'polarized'), false) as dismissed,
           coalesce(bool_or(r.user_verdict = 'confirmed' and r.user_verdict_type = 'polarized'), false) as confirmed
      from public.part_relationships r
     where r.user_id = p_uid and r.type = 'polarized' and r.source_part_id <> r.target_part_id
     group by 1, 2
  ) p
  join public.parts s on s.id = p.a_id and s.user_id = p_uid
  join public.parts t on t.id = p.b_id and t.user_id = p_uid
 where (p_part_id is null or p.a_id = p_part_id or p.b_id = p_part_id)
   and not p.dismissed
   -- GOO-1146 B2b: as above, never an endpoint whose checked text is sealed-only, unless the vault asks.
   and (p_include_sealed_only or not ((s.description is null and s.description_enc is not null)
              or (s.summary is null and s.summary_enc is not null)
              or (s.beliefs is null and s.beliefs_enc is not null)
              or (s.triggers is null and s.triggers_enc is not null)))
   and (p_include_sealed_only or not ((t.description is null and t.description_enc is not null)
              or (t.summary is null and t.summary_enc is not null)
              or (t.beliefs is null and t.beliefs_enc is not null)
              or (t.triggers is null and t.triggers_enc is not null)))
   and upper(btrim(s.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
   and upper(btrim(t.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
   and not (upper(btrim(s.role_category::text)) = 'UNKNOWN' and upper(btrim(t.role_category::text)) = 'UNKNOWN')
   -- A pair whose other direction now carries another type is contested; hide it (GOO-975).
   and not exists (
     select 1 from public.part_relationships x
      where x.user_id = p_uid and x.type <> 'polarized'
        and least(x.source_part_id, x.target_part_id) = p.a_id
        and greatest(x.source_part_id, x.target_part_id) = p.b_id)
   and (select count(distinct re.entry_id)
          from public.part_relationship_evidence re
          join public.entries e on e.id = re.entry_id and e.user_id = p_uid
         where re.relationship_id = any(p.rel_ids) and re.user_id = p_uid
           and re.type = 'polarized'
           and re.source_kind in ('lived_take', 'other_seed'))
       >= greatest(
            case when upper(btrim(s.role_category::text)) = 'UNKNOWN'
                   or upper(btrim(t.role_category::text)) = 'UNKNOWN' then 3 else 2 end
            - case when p.confirmed then 1 else 0 end,
            1
          );
$function$;

revoke all on function private.system_relationship_candidates(uuid, uuid, boolean) from public, anon, authenticated, service_role;

-- ---- insights ----------------------------------------------------------------------------------------

-- One insight as the vault's INSIGHTS_SELECT shapes it, with the sealed siblings. Owner-only by
-- construction: every caller passes its own uid.
create or replace function private.vault_insight_json(p_uid uuid, i public.insights)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', i.id, 'type', i.type, 'title', i.title, 'title_enc', i.title_enc, 'body', i.body, 'body_enc', i.body_enc,
    'detail_body', i.detail_body, 'detail_body_enc', i.detail_body_enc, 'key_version', i.key_version,
    'icon', i.icon, 'accent_color', i.accent_color, 'priority', i.priority, 'is_read', i.is_read,
    'created_at', i.created_at, 'expires_at', i.expires_at,
    'insight_entries', coalesce((
      select jsonb_agg(jsonb_build_object('entries', jsonb_build_object(
               'id', e.id, 'title', e.title, 'title_enc', e.title_enc, 'summary', e.summary,
               'summary_enc', e.summary_enc, 'key_version', e.key_version, 'created_at', e.created_at))
             order by e.created_at, e.id)
        from public.insight_entries ie
        join public.entries e on e.id = ie.entry_id and e.user_id = p_uid
       where ie.insight_id = i.id and ie.user_id = p_uid), '[]'::jsonb),
    'insight_parts', coalesce((
      select jsonb_agg(jsonb_build_object('parts', jsonb_build_object(
               'id', p.id, 'name', p.name, 'name_enc', p.name_enc, 'key_version', p.key_version,
               'role_category', p.role_category))
             order by p.name, p.id)
        from public.insight_parts ip
        join public.parts p on p.id = ip.part_id and p.user_id = p_uid
       where ip.insight_id = i.id), '[]'::jsonb))
$$;
revoke all on function private.vault_insight_json(uuid, public.insights) from public, anon, authenticated, service_role;

create or replace function public.vault_insights(p_limit integer default 20, p_before_created_at timestamptz default null,
                                                  p_before_id uuid default null)
returns setof jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'client_id' is not null then
    raise exception 'vault_read_refused_for_connector' using errcode = '42501';
  end if;
  return query
    select private.vault_insight_json(v_uid, i)
      from public.insights i
     where i.user_id = v_uid
       and (i.expires_at is null or i.expires_at > now())
       and (p_before_created_at is null
            or (p_before_id is null and i.created_at < p_before_created_at)
            or (i.created_at, i.id) < (p_before_created_at, p_before_id))
     order by i.created_at desc, i.id desc
     limit greatest(least(coalesce(p_limit, 20), 101), 1);
end;
$function$;

create or replace function public.vault_insight(p_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'client_id' is not null then
    raise exception 'vault_read_refused_for_connector' using errcode = '42501';
  end if;
  return (select private.vault_insight_json(v_uid, i) from public.insights i where i.id = p_id and i.user_id = v_uid);
end;
$function$;

-- ---- system edges ------------------------------------------------------------------------------------

create or replace function public.vault_system_edges(p_part_id uuid default null)
returns setof jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'app' is distinct from 'goodparts' then raise exception 'app_scope_required' using errcode = '42501'; end if;
  if auth.jwt() ->> 'client_id' is not null then
    raise exception 'vault_read_refused_for_connector' using errcode = '42501';
  end if;
  return query
    select to_jsonb(c) || jsonb_build_object(
             'source_sealed', jsonb_build_object(
               'name_enc', s.name_enc, 'name_aliases_enc', s.name_aliases_enc, 'description_enc', s.description_enc,
               'summary_enc', s.summary_enc, 'beliefs_enc', s.beliefs_enc, 'triggers_enc', s.triggers_enc,
               'key_version', s.key_version),
             'target_sealed', jsonb_build_object(
               'name_enc', t.name_enc, 'name_aliases_enc', t.name_aliases_enc, 'description_enc', t.description_enc,
               'summary_enc', t.summary_enc, 'beliefs_enc', t.beliefs_enc, 'triggers_enc', t.triggers_enc,
               'key_version', t.key_version))
      from private.system_relationship_candidates(v_uid, p_part_id, true) c
      join public.parts s on s.id = c.source_part_id and s.user_id = v_uid
      join public.parts t on t.id = c.target_part_id and t.user_id = v_uid;
end;
$function$;

-- ---- the undoable merge and the related parts ---------------------------------------------------------

create or replace function public.vault_undoable_merge(p_primary_part_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'client_id' is not null then
    raise exception 'vault_read_refused_for_connector' using errcode = '42501';
  end if;
  return (
    select jsonb_build_object(
             'merge_id', h.id, 'merged_at', h.created_at,
             'secondary_name', h.snapshot -> 'secondary' ->> 'name',
             'secondary_name_enc', h.snapshot -> 'secondary' -> 'name_enc',
             'key_version', h.snapshot -> 'secondary' -> 'key_version')
      from public.part_merge_history h
     where h.user_id = v_uid and h.primary_part_id = p_primary_part_id and h.undone_at is null
     -- id as a tiebreaker so ties on created_at (same-timestamp merges) are deterministic.
     order by h.created_at desc, h.id desc
     limit 1);
end;
$function$;

create or replace function public.vault_related_parts_for_mention(p_person_id uuid, p_limit integer default 8)
returns table(part_id uuid, name text, name_enc bytea, key_version integer, role_category public.role_category,
              color text, co_occurrences integer)
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'client_id' is not null then
    raise exception 'vault_read_refused_for_connector' using errcode = '42501';
  end if;
  return query
    select p.id, p.name, p.name_enc, p.key_version, p.role_category, p.color,
           count(distinct ep.entry_id)::integer
      from public.entry_persons xp
      join public.entry_parts ep
        on ep.entry_id = xp.entry_id and ep.user_id = v_uid and ep.part_id is not null
      join public.parts p
        on p.id = ep.part_id and p.user_id = v_uid
     where xp.person_id = p_person_id
       and xp.user_id = v_uid
     group by p.id, p.name, p.name_enc, p.key_version, p.role_category, p.color
     order by count(distinct ep.entry_id) desc, p.name
     limit greatest(least(coalesce(p_limit, 8), 50), 1);
end;
$function$;

-- ---- the Visits -----------------------------------------------------------------------------------------

-- list_visits returns the plaintext label and note, and part_visits has no client SELECT grant, so the
-- vault has no other door to a Visit's sealed copies.
create or replace function public.vault_list_visits(p_part_id uuid default null, p_limit integer default 50, p_kind text default null)
returns table(id uuid, kind text, part_id uuid, prompt_id text, stance text, label text, note text,
              label_enc bytea, note_enc bytea, key_version integer,
              started_at timestamptz, completed_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  perform public.assert_expected_caller(v_uid);
  if auth.jwt() ->> 'client_id' is not null then
    raise exception 'vault_read_refused_for_connector' using errcode = '42501';
  end if;
  if p_kind is not null and p_kind not in ('part', 'self_finding') then
    raise exception 'invalid_visit_kind' using errcode = '22023';
  end if;
  return query
    select v.id, v.kind, v.part_id, v.prompt_id, v.stance, v.label, v.note, v.label_enc, v.note_enc, v.key_version,
           v.started_at, v.completed_at
      from public.part_visits v
     where v.user_id = v_uid
       and (p_part_id is null or v.part_id = p_part_id)
       and (p_kind is null or v.kind = p_kind)
     order by v.completed_at desc, v.id
     limit least(greatest(coalesce(p_limit, 50), 1), 200);
end;
$function$;

revoke all on function public.vault_list_visits(uuid, integer, text) from public, anon, service_role;
grant execute on function public.vault_list_visits(uuid, integer, text) to authenticated;
comment on function public.vault_list_visits(uuid, integer, text) is
  'list_visits for the vault (GOO-1034): with each Visit''s sealed label and note and key version.';

-- ---- grants --------------------------------------------------------------------------------------------

revoke all on function public.vault_insights(integer, timestamptz, uuid) from public, anon, service_role;
revoke all on function public.vault_insight(uuid) from public, anon, service_role;
revoke all on function public.vault_system_edges(uuid) from public, anon, service_role;
revoke all on function public.vault_undoable_merge(uuid) from public, anon, service_role;
revoke all on function public.vault_related_parts_for_mention(uuid, integer) from public, anon, service_role;
grant execute on function public.vault_insights(integer, timestamptz, uuid) to authenticated;
grant execute on function public.vault_insight(uuid) to authenticated;
grant execute on function public.vault_system_edges(uuid) to authenticated;
grant execute on function public.vault_undoable_merge(uuid) to authenticated;
grant execute on function public.vault_related_parts_for_mention(uuid, integer) to authenticated;

comment on function public.vault_insights(integer, timestamptz, uuid) is
  'The vault''s insights list (GOO-1034): the caller''s active insights, sealed-only ones included, with the sealed '
  'siblings and the cited entries and parts embedded. Newest first, keyset-paged on (created_at, id).';
comment on function public.vault_insight(uuid) is
  'The vault''s insight detail (GOO-1034): one of the caller''s insights in vault_insights'' shape, or null.';
comment on function public.vault_system_edges(uuid) is
  'The vault''s system edges (GOO-1034): the candidates with sealed-only endpoints included, each endpoint''s '
  'sealed values attached; the vault opens them and runs the crisis check. The direct RPCs keep the filter.';
comment on function public.vault_undoable_merge(uuid) is
  'get_undoable_merge for the vault (GOO-1034): with the snapshot''s secondary name_enc and key_version.';
comment on function public.vault_related_parts_for_mention(uuid, integer) is
  'related_parts_for_mention for the vault (GOO-1034): with each part''s name_enc and key_version.';

-- ---- the rollout switches ---------------------------------------------------------------------------------

alter table public.kill_switches drop constraint if exists kill_switches_key_check;
alter table public.kill_switches add constraint kill_switches_key_check
  check (key in ('paywall', 'recording', 'cloud_voice', 'vault_reads', 'vault_writes')) not valid;
-- A handful of rows: validating here holds the table for no time anyone can measure.
-- squawk-ignore constraint-missing-not-valid
alter table public.kill_switches validate constraint kill_switches_key_check;

insert into public.kill_switches (app, key, enabled, reason)
values ('goodparts', 'vault_reads', false,
        'GOO-1034: the app reads through the vault. Off until PR2 ships and the rate buckets are reviewed; on is the vault, off is PostgREST.'),
       ('goodparts', 'vault_writes', false,
        'GOO-1034: the app writes through the vault. Off until PR3 ships; on is the vault, off is PostgREST.')
on conflict (app, key) do nothing;

reset statement_timeout;
reset lock_timeout;
