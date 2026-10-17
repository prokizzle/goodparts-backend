-- GOO-1031 — decision 031 step 10, parts (1/2): reconcile_part_v2 matches by blind index and
-- writes the worker's sealed half in the same statement as the plaintext.
--
-- WHY
--   reconcile_part matches a mentioned part with canonicalize_part_name over the plaintext name and
--   aliases, and returns the plaintext name and description, which analyze then uses (GOO-1126).
--   Once those columns are sealed and dropped (step 15, GOO-1036), Postgres can neither match nor
--   return them. v2 matches on the blind indexes the worker computes (name_bidx, alias_bidx, per
--   live key version) and returns the sealed values for the worker's opener.
--
-- BOTH SHAPES, UNTIL STEP 15
--   * Matching ORs the plaintext canonical arm: rows from old bundles, and rows the sealer has not
--     reached, have no blind index yet. A canonical hit ranks first, then created_at and id, as in
--     reconcile_part. matched_by ('canonical', 'bidx', 'both', 'new') is non-content telemetry; a
--     bidx-only hit means the worker's canonicalizer and canonicalize_part_name disagreed.
--   * The plaintext columns are written from plaintext inputs only (the model's mention), exactly as
--     reconcile_part writes them. The sealed values come from the worker and are written in the same
--     statement, so the seal guard's rule A sees them as rewritten and keeps them.
--   * The sealed half is written only when the row's key_version is null or equals p_key_version.
--     Otherwise the statement writes plaintext only: rule A nulls what it made stale, the sealer
--     reseals the row, and rule C (a partial reseal across versions) cannot be reached.
--   * p_key_version null (sealing off) makes v2 exactly reconcile_part, plus the new outputs.
--   * entry_parts.name copies the stored part name, as before; its sealed copy is bound to the
--     entry_parts.name AAD, so SQL cannot copy name_enc across. The worker seals it afterwards, and
--     the sealer covers a row the worker did not reach. sentiment is left to the sealer: its sealed
--     form is the stored numeric's text, which the worker does not know before the insert.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Additive. reconcile_part is untouched, and the deployed worker keeps calling it. v2 is
--   service_role only. The new part_suggestions index covers a column only the sealer writes
--   (0 rows in production), derived from canonical_name, which is already unique per run.
--
-- The body is restated from pg_get_functiondef('public.reconcile_part'), the live definition
-- (20260926000002_entry_import_provenance.sql:89), not from an older migration's text.
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function public.reconcile_part_v2(
  p_user_id uuid,
  p_entry_id uuid,
  p_name text,
  p_role public.role_category,
  p_description text,
  p_sentiment numeric,
  p_quote text,
  p_stance text,
  p_key_version integer,
  p_name_bidx bytea,
  p_name_bidxs bytea[],
  p_name_enc bytea,
  p_description_enc bytea,
  p_quote_enc bytea
)
returns table(
  part_id uuid,
  entry_part_id uuid,
  created boolean,
  matched_by text,
  role_category public.role_category,
  key_version integer,
  name_enc bytea,
  description_enc bytea,
  name text,
  description text
)
language plpgsql
security definer
set search_path to 'public', 'pgmq', 'extensions'
as $function$
declare
  v_cn text := public.canonicalize_part_name(p_name);
  v_bidxs bytea[] := coalesce(p_name_bidxs, '{}'::bytea[]);
  v_part public.parts;
  v_seen timestamptz;  -- GOO-620: the entry's effective date
  v_canonical_hit boolean;
  v_bidx_hit boolean;
  v_created boolean := false;
  v_entry_part_id uuid;
  v_sealable boolean;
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
    where p.user_id = p_user_id
      and (p.canonical_name = v_cn
           or exists (select 1 from unnest(p.name_aliases) a where public.canonicalize_part_name(a) = v_cn)
           or p.name_bidx = any(v_bidxs)
           or p.alias_bidx && v_bidxs)
    order by (p.canonical_name = v_cn) desc, p.created_at, p.id limit 1 for update;

  if found then
    v_canonical_hit := v_part.canonical_name = v_cn
      or exists (select 1 from unnest(v_part.name_aliases) a where public.canonicalize_part_name(a) = v_cn);
    v_bidx_hit := v_part.name_bidx = any(v_bidxs) or coalesce(v_part.alias_bidx && v_bidxs, false);
    v_sealable := p_key_version is not null
      and (v_part.key_version is null or v_part.key_version = p_key_version);
    update public.parts p set frequency = p.frequency + 1,
      first_seen = least(p.first_seen, v_seen),    -- GOO-620; least/greatest skip NULL
      last_seen = greatest(p.last_seen, v_seen),   -- GOO-620; was now()
      role_category = case when p.role_category_set_by = 'user' then p.role_category else p_role end,
      description = case when p.description_set_by = 'user' then p.description else coalesce(p_description, p.description) end,
      -- The sealed twin of the description CASE above, only under the row's own version.
      description_enc = case
        when not v_sealable or p.description_set_by = 'user' or p_description is null then p.description_enc
        else p_description_enc end,
      key_version = case
        when v_sealable and p.key_version is null and p_description is not null
             and p_description_enc is not null and p.description_set_by is distinct from 'user'
        then p_key_version else p.key_version end,
      updated_at = now()
      where p.id = v_part.id returning p.* into v_part;
  else
    v_created := true;
    v_canonical_hit := false;
    v_bidx_hit := false;
    insert into public.parts(user_id, name, canonical_name, role_category, description, frequency, first_seen, last_seen,
                             name_enc, name_bidx, description_enc, key_version)
      values (p_user_id, p_name, v_cn, p_role, p_description, 1, v_seen, v_seen,  -- GOO-620; was now(), now()
              case when p_key_version is not null then p_name_enc end,
              case when p_key_version is not null then p_name_bidx end,
              case when p_key_version is not null and p_description is not null then p_description_enc end,
              p_key_version)
      returning * into v_part;
  end if;

  insert into public.entry_parts(entry_id, part_id, user_id, name, role_category, sentiment, quote, stance,
                                 quote_enc, key_version)
    values (p_entry_id, v_part.id, p_user_id, v_part.name, v_part.role_category, p_sentiment, p_quote, p_stance,
            case when p_key_version is not null and p_quote is not null then p_quote_enc end,
            p_key_version)
    returning id into v_entry_part_id;

  return query select v_part.id, v_entry_part_id, v_created,
    case when v_created then 'new'
         when v_canonical_hit and v_bidx_hit then 'both'
         when v_canonical_hit then 'canonical'
         else 'bidx' end,
    v_part.role_category, v_part.key_version, v_part.name_enc, v_part.description_enc,
    v_part.name, v_part.description;
end;
$function$;

revoke all on function public.reconcile_part_v2(uuid, uuid, text, public.role_category, text, numeric, text, text, integer, bytea, bytea[], bytea, bytea, bytea)
  from public, anon, authenticated;
grant execute on function public.reconcile_part_v2(uuid, uuid, text, public.role_category, text, numeric, text, text, integer, bytea, bytea[], bytea, bytea, bytea)
  to service_role;

comment on function public.reconcile_part_v2(uuid, uuid, text, public.role_category, text, numeric, text, text, integer, bytea, bytea[], bytea, bytea, bytea) is
  'reconcile_part with blind-index matching and the worker''s sealed half (GOO-1031, decision 031 step 10). '
  'Matches name_bidx/alias_bidx against p_name_bidxs (every live key version) or, until step 15, the '
  'plaintext canonical name; writes name_enc, name_bidx, description_enc and entry_parts.quote_enc in '
  'the same statement as the plaintext, under the row''s own key version only. service_role only.';

-- Deferred from the expand migration (20261008000700, header): suggestions are unique by name per
-- run, as part_suggestions_run_name_key enforces on canonical_name. Not CONCURRENTLY: the table is
-- empty in production and name_bidx is written only by the sealer, so the build is instant.
-- squawk-ignore require-concurrent-index-creation
create unique index if not exists part_suggestions_run_name_bidx_key
  on public.part_suggestions (run_id, name_bidx);
