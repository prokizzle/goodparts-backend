-- goodparts-b7f (step 15 P4) — A part created sealed stores its sealed alias list too.
--
-- The vault reads and writes sealed values only. A rename or merge reads the part's name_aliases_enc,
-- but reconcile_part_v2's new-part insert wrote name_enc, name_bidx and description_enc and left
-- name_aliases_enc null until the sealer's next sweep. A rename or merge straight after a confirm, or
-- after analysis created the part, then found no sealed list to read (#1253, Nick chose "seal at the
-- source", 2026-10-29).
--
--   1. reconcile_part_v2 takes p_name_aliases_enc (the new part's list sealed: "[]") and stores it on
--      the insert, under the same key_version as the name. An existing part's list is untouched, as
--      before. The parameter defaults to null and is not part of the sealed form, so the worker
--      running before this deploy (14 arguments, positional) keeps working and stores what it did.
--   2. confirm_part_suggestion_sealed takes the same parameter and passes it to reconcile_part_v2.
--      It too defaults to null; confirm_part_suggestion's plaintext call (7 arguments) still binds.
--
-- reconcile_part_v2 is spliced from its live definition, never restated: GOO-1136 PR3 (20261029000400)
-- put assert_bidxs_cover_live into it, and a restated body would quietly drop it. The splice refuses
-- unless each anchor is there exactly once. confirm_part_suggestion_sealed is restated from its one
-- definition (20261018001900) with the two changes marked, so the definer coverage tests can read
-- its guard. A new parameter is a new signature: each new function is created beside the old one,
-- the old one dropped, and its grants and comment restated on the new one.
set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function pg_temp.splice(p_def text, p_anchor text, p_with text, p_what text)
returns text
language plpgsql
as $$
begin
  if (length(p_def) - length(replace(p_def, p_anchor, ''))) / length(p_anchor) <> 1 then
    raise exception '%: the anchor is not there exactly once', p_what;
  end if;
  return replace(p_def, p_anchor, p_with);
end;
$$;

-- 1. reconcile_part_v2 ----------------------------------------------------------------------------
do $$
declare
  v_old constant regprocedure :=
    'public.reconcile_part_v2(uuid,uuid,text,role_category,text,numeric,text,text,integer,bytea,bytea[],bytea,bytea,bytea)';
  v_def text := pg_get_functiondef(v_old);
  -- COMMENT does not survive a new signature: the old one's is carried over.
  v_comment text := coalesce(obj_description(v_old, 'pg_proc'), '');
begin
  v_def := pg_temp.splice(v_def,
    E'p_quote_enc bytea)\n RETURNS TABLE',
    E'p_quote_enc bytea, p_name_aliases_enc bytea DEFAULT NULL::bytea)\n RETURNS TABLE',
    'reconcile_part_v2 signature');
  v_def := pg_temp.splice(v_def,
    'name_enc, name_bidx, description_enc, key_version)',
    'name_enc, name_bidx, description_enc, key_version, name_aliases_enc)',
    'reconcile_part_v2 insert columns');
  v_def := pg_temp.splice(v_def,
    E'              p_key_version)\n      returning * into v_part;',
    E'              p_key_version,\n'
    || E'              -- b7f: the new part''s alias list sealed, so the vault can rename or merge it at once.\n'
    || E'              case when p_key_version is not null then p_name_aliases_enc end)\n'
    || E'      returning * into v_part;',
    'reconcile_part_v2 insert values');
  execute v_def;
  execute format('comment on function %s is %L',
    'public.reconcile_part_v2(uuid,uuid,text,role_category,text,numeric,text,text,integer,bytea,bytea[],bytea,bytea,bytea,bytea)'::regprocedure,
    v_comment || ' goodparts-b7f: p_name_aliases_enc is a new part''s alias list sealed, stored under its key_version.');
end
$$;

drop function public.reconcile_part_v2(uuid, uuid, text, role_category, text, numeric, text, text, integer,
                                       bytea, bytea[], bytea, bytea, bytea);

-- No role executes it: the worker connects as postgres, which owns it (GOO-1152).
revoke all on function public.reconcile_part_v2(uuid, uuid, text, role_category, text, numeric, text, text, integer,
                                                bytea, bytea[], bytea, bytea, bytea, bytea)
  from public, anon, authenticated, service_role;
-- 2. confirm_part_suggestion_sealed --------------------------------------------------------------
create or replace function public.confirm_part_suggestion_sealed(
  p_suggestion_id uuid, p_name text,
  p_key_version integer, p_name_enc bytea, p_name_bidx bytea, p_name_bidxs bytea[], p_description_enc bytea,
  p_name_aliases_enc bytea default null)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  c_part_list_cap constant integer := 16;   -- parts_triggers_bounded, parts_beliefs_bounded
  v_uid     uuid := auth.uid();
  v_s       public.part_suggestions;
  v_name    text;
  v_cn      text;
  v_part_id uuid;
  v_version integer;
  v_entry   record;
  v_found   integer := 0;
  v_sealed  boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- The ChatGPT connector reads; it does not decide what the user's parts are.
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'part_suggestion_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- GOO-1145: the sealed name and its indexes come together; the description's copy is checked
  -- once the suggestion is read.
  v_sealed := private.sealed_form(
    p_key_version,
    p_name_enc is not null and p_name_bidx is not null and p_name_bidxs is not null,
    num_nonnulls(p_name_enc, p_name_bidx, p_name_bidxs, p_description_enc) > 0);
  -- Serialises against claim_anonymous_data (GOO-594) and every other writer of this account's
  -- parts; reconcile_part_v2 takes the same lock again, which is re-entrant.
  perform public.lock_account_for_write(v_uid);
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.users where id = v_uid) then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  select s.* into v_s from public.part_suggestions s
   where s.id = p_suggestion_id and s.user_id = v_uid
     for update;
  if not found then
    raise exception 'suggestion_not_found' using errcode = 'P0002';
  end if;
  if v_s.status <> 'open' then
    raise exception 'suggestion_not_open' using errcode = 'P0001';
  end if;
  if v_sealed and v_s.description is not null and p_description_enc is null then
    raise exception 'sealed_form_incomplete' using errcode = '22023';
  end if;

  -- The user may rename it on the way in; rename_part's normalisation.
  if p_name is null then
    v_name := v_s.name;
  else
    v_name := btrim(left(p_name, 200));
    if v_name = '' then
      raise exception 'empty_part_name' using errcode = '22023';
    end if;
  end if;
  v_cn := public.canonicalize_part_name(v_name);
  if v_cn = '' then
    raise exception 'invalid_part_name' using errcode = '22023';
  end if;

  -- The part this name lands on today, by reconcile_part_v2's own precedence (canonical, then alias,
  -- then, GOO-1145, the blind indexes). Known up front only so an entry already linked to it is not
  -- linked twice: entry_parts has no unique key, and reconcile_part_v2 always inserts.
  select p.id, p.key_version into v_part_id, v_version from public.parts p
   where p.user_id = v_uid
     and (p.canonical_name = v_cn
          or exists (select 1 from unnest(p.name_aliases) a where public.canonicalize_part_name(a) = v_cn)
          or (v_sealed and (p.name_bidx = any(p_name_bidxs) or p.alias_bidx && p_name_bidxs)))
   order by (p.canonical_name = v_cn) desc, p.created_at, p.id
   limit 1;
  if v_sealed and v_part_id is not null then
    perform private.assert_key_version(p_key_version, v_version);
  end if;

  -- Oldest writing first, so the part is created on the earliest date and every later one only
  -- widens first_seen/last_seen. Entries deleted since the suggestion was written are skipped.
  for v_entry in
    select e.id, nullif(ev.value ->> 'quote', '') as quote
      from jsonb_array_elements(v_s.evidence) with ordinality as ev(value, ord)
      join public.entries e
        on e.id = case when (ev.value ->> 'entry_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                       then (ev.value ->> 'entry_id')::uuid end
       and e.user_id = v_uid
     order by coalesce(e.occurred_at, e.created_at), ev.ord
  loop
    v_found := v_found + 1;
    if v_part_id is not null and exists (
         select 1 from public.entry_parts ep where ep.entry_id = v_entry.id and ep.part_id = v_part_id) then
      continue;
    end if;
    -- An UNKNOWN role is the model saying nothing, not a classification: reconcile_part_v2 writes
    -- p_role over any role the user has not set, so passing UNKNOWN would erase the role an
    -- existing part already has. Keep that part's role instead.
    -- GOO-1145: reconcile_part_v2's sealed arm stores the name, its index and the description; with
    -- no sealed form it writes what reconcile_part wrote. The quote stays the sealer's (GOO-1121).
    select r.part_id into v_part_id
      from public.reconcile_part_v2(
             v_uid, v_entry.id, v_name,
             case when v_s.role_category <> 'UNKNOWN' or v_part_id is null then v_s.role_category
                  else coalesce((select p.role_category from public.parts p where p.id = v_part_id),
                                v_s.role_category) end,
             v_s.description, null, v_entry.quote, null,
             p_key_version, p_name_bidx, p_name_bidxs, p_name_enc, p_description_enc, null,
             -- goodparts-b7f: a part this creates stores its alias list sealed.
             p_name_aliases_enc) r;
  end loop;

  if v_found = 0 or v_part_id is null then
    -- Every entry that named it has been deleted: there is nothing to date the part by.
    raise exception 'suggestion_evidence_missing' using errcode = 'P0002';
  end if;

  -- GOO-1146 B2b: a sealed-only list (null, its sealed copy set: a tainted model answer) cannot be
  -- unioned in SQL. It is kept as it is, and the suggestion's list stays on the suggestion;
  -- rebuilding the plaintext from the null would have the seal guard (rule A) delete it.
  update public.parts p
     set triggers = case when p.triggers is null and p.triggers_enc is not null then null
                         else public.union_capped_text(p.triggers, v_s.triggers, c_part_list_cap) end,
         beliefs = case when p.beliefs is null and p.beliefs_enc is not null then null
                        else public.union_capped_text(p.beliefs, v_s.beliefs, c_part_list_cap) end,
         updated_at = now()
   where p.id = v_part_id;

  update public.part_suggestions
     set status = 'confirmed', resolved_part_id = v_part_id, resolved_at = now()
   where id = v_s.id;

  return v_part_id;
end;
$function$;

drop function public.confirm_part_suggestion_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea);

revoke all on function public.confirm_part_suggestion_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea)
  from public, anon, service_role;
grant execute on function public.confirm_part_suggestion_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea)
  to authenticated;
comment on function public.confirm_part_suggestion_sealed(uuid, text, integer, bytea, bytea, bytea[], bytea, bytea) is
  'confirm_part_suggestion with the vault''s sealed name, its blind indexes and the suggestion''s description, '
  'under the part''s key version (GOO-1145, decision 031 step 10). goodparts-b7f: p_name_aliases_enc is the '
  'sealed alias list of a part it creates.';

reset statement_timeout;
reset lock_timeout;
