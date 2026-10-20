-- GOO-1146 B2 — the columns tainted model answers are written to can hold a sealed-only value.
--
-- WHY
--   A model answer whose prompt showed a value the stored plaintext does not hold is written
--   sealed-only: the plaintext column null, its `_enc` set (Nick, 2026-10-19, option C; decision
--   031). Two things in the schema refuse or lose such a value:
--   * forecasts.risk_factors and protective_factors are NOT NULL, so a sealed-only forecast cannot
--     be stored;
--   * merge_persons rebuilt the surviving person's summary from the plaintext alone: a sealed-only
--     primary summary was replaced by the secondary's text, and the seal guard (rule A) then
--     deleted its sealed copy; a sealed-only secondary summary was dropped with the secondary row.
--
-- WHAT THIS DOES
--   * drops NOT NULL on forecasts.risk_factors and protective_factors (the '{}' defaults stay; the
--     worker's plaintext write still sends full lists, and nothing else writes the table);
--   * merge_persons: the live body (pg_get_functiondef) with the summary chosen from both copies.
--     A given p_summary wins, as before; else the primary's summary, plaintext or sealed-only, is
--     kept; else the secondary's, its sealed copy carried in the same statement when it is
--     sealed-only and under the primary's key version (or the primary has none). Every in-sync
--     merge chooses as before.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   The deployed worker writes full lists to forecasts and no sealed-only summary. merge_persons
--   keeps its signature, grants and comment (create or replace).
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- No client reads forecasts (the app has no forecast read); the worker reads them opened.
-- squawk-ignore ban-drop-not-null
alter table public.forecasts alter column risk_factors drop not null;
-- squawk-ignore ban-drop-not-null
alter table public.forecasts alter column protective_factors drop not null;

create or replace function public.merge_persons(p_primary_person_id uuid, p_secondary_person_id uuid, p_summary text default null)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid           uuid := auth.uid();
  v_primary       public.persons;
  v_secondary     public.persons;
  v_sec_frequency integer;
  v_sec_first     timestamptz;
  v_sec_last      timestamptz;
  v_summary       text := nullif(btrim(left(p_summary, 4000)), '');
  -- GOO-1146: a summary is its plaintext or its sealed copy alone (a tainted model answer).
  v_pri_has       boolean;
  -- The secondary's sealed-only summary carries over only under the primary's key version, or onto
  -- a primary with none: rule C refuses moving the row off a version it keeps values under.
  v_take_sealed   boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  perform public.assert_expected_caller(v_uid);
  -- GOO-1040: serialises with delete_entry, which clears the summaries of the persons an
  -- entry mentions.
  perform public.lock_account_for_write(v_uid);

  if p_primary_person_id = p_secondary_person_id then
    raise exception 'cannot_merge_self' using errcode = 'P0001';
  end if;

  perform 1 from public.persons
    where id in (p_primary_person_id, p_secondary_person_id) and user_id = v_uid
    order by id
    for update;

  select * into v_primary
    from public.persons
    where id = p_primary_person_id and user_id = v_uid;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  select * into v_secondary
    from public.persons
    where id = p_secondary_person_id and user_id = v_uid;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  if v_primary.kind <> v_secondary.kind then
    raise exception 'cross_kind_merge' using errcode = 'P0001';
  end if;

  v_pri_has := v_primary.summary is not null or v_primary.summary_enc is not null;
  v_take_sealed := v_summary is null and not v_pri_has
                   and v_secondary.summary is null and v_secondary.summary_enc is not null
                   and (v_primary.key_version is null or v_primary.key_version = v_secondary.key_version);

  v_sec_frequency := v_secondary.frequency;
  v_sec_first     := v_secondary.first_mentioned;
  v_sec_last      := v_secondary.last_mentioned;

  update public.entry_persons
    set person_id = p_primary_person_id, name = v_primary.name
    where person_id = p_secondary_person_id and user_id = v_uid;

  delete from public.entry_persons ep
    where ep.user_id = v_uid
      and ep.person_id = p_primary_person_id
      and exists (
        select 1 from public.entry_persons keep
        where keep.user_id = v_uid
          and keep.person_id = p_primary_person_id
          and keep.entry_id = ep.entry_id
          and (keep.created_at, keep.id) < (ep.created_at, ep.id)
      );

  delete from public.persons
    where id = p_secondary_person_id and user_id = v_uid;

  update public.persons
    set relationship = case
          when public.persons.relationship_set_by = 'user'
            then public.persons.relationship
          when v_secondary.relationship_set_by = 'user'
               and v_secondary.relationship is not null
            then v_secondary.relationship
          else coalesce(public.persons.relationship, v_secondary.relationship)
        end,
        relationship_set_by = case
          when public.persons.relationship_set_by = 'user' then 'user'
          when v_secondary.relationship_set_by = 'user'
               and v_secondary.relationship is not null
            then 'user'
          else 'model'
        end,
        -- The given summary, else the primary's (either copy), else the secondary's. Carried in
        -- the same statement as its sealed copy, so the seal guard keeps it (rule A).
        summary = case when v_summary is not null then v_summary
                       when v_pri_has then public.persons.summary
                       else v_secondary.summary end,
        summary_enc = case when v_summary is not null then null
                           when v_pri_has then public.persons.summary_enc
                           when v_take_sealed then v_secondary.summary_enc
                           else null end,
        key_version = case when v_take_sealed then coalesce(public.persons.key_version, v_secondary.key_version)
                           else public.persons.key_version end,
        frequency = coalesce(public.persons.frequency, 0) + coalesce(v_sec_frequency, 0),
        first_mentioned = least(public.persons.first_mentioned, v_sec_first),
        last_mentioned = greatest(public.persons.last_mentioned, v_sec_last),
        name_aliases = (
          select coalesce(array_agg(distinct a), '{}')
          from unnest(
            public.persons.name_aliases || v_secondary.name_aliases || array[v_secondary.name]
            || public.person_merge_relationship_aliases(v_primary.name, v_primary.relationship,
                                                        v_secondary.name, v_secondary.relationship)
          ) as a
          where a is not null and a <> '' and a <> public.persons.name
        ),
        updated_at = now()
    where id = p_primary_person_id and user_id = v_uid;

  return p_primary_person_id;
end;
$function$;
