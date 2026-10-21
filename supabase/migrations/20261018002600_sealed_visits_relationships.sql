-- GOO-1121 11b-3 — create_visit and update_person_relationship take sealed forms from the vault
-- (decision 031 step 11b).
--
-- WHY
--   Step 15 drops the plaintext content columns. Before it, every RPC that writes content from
--   client input has to store the sealed value too, which only the vault can compute: SQL holds no
--   keys. create_visit writes a Visit's label and note, and update_person_relationship a person's
--   relationship, in plaintext alone; GOO-1122's seal request has the sealer seal them right after.
--   GOO-1032's /vault/v1/visits and /persons/:id/relationship routes call them; 11b-4 moves those
--   routes onto the forms added here.
--
-- WHAT THIS DOES
--   * create_visit_sealed and update_person_relationship_sealed: their plaintext twins' bodies, plus
--     the sealed forms. SQL still writes every plaintext column from the plaintext inputs (step-10
--     rule); the sealed label, note and relationship are stored as the vault sent them, in the same
--     statement, so the seal guard keeps them. A sealed copy goes exactly where a plaintext is
--     written: a copy for a value SQL trims to nothing, or a plaintext with no copy, is
--     22023 sealed_form_incomplete. A Visit is a new row and takes the form's key version (none when
--     it has no text to seal); a person keeps their own, and a form under any other version is
--     40001 stale_key_version (the vault reloads and retries). A Visit replay returns the stored row
--     untouched, as before.
--   * update_person_relationship_sealed reads the person's version before it writes. The twin's one
--     atomic UPDATE guarded against a concurrent delete; since GOO-1140 both this and delete_person
--     take the account lock first, so the read cannot see a row the delete then removes.
--   * Granted to authenticated only; each checks the app first (GOO-856). New names, not overloads.
--   * create_visit and update_person_relationship call their sealed twin with no sealed form. Same
--     signatures, grants and behaviour. GOO-1122's seal request still fires on the plaintext path;
--     on the sealed path it finds nothing pending.
--
--   Own-row mismatch stays accepted until step 17 (decision 031, compliance residual list).
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing calls the sealed forms until 11b-4's routes, and the vault is off in production. The
--   twins behave as before: the deployed app and worker see no change.

set lock_timeout = '5s';
set statement_timeout = '60s';

do $$
begin
  if to_regprocedure('private.sealed_form(integer, boolean, boolean)') is null
     or to_regprocedure('private.assert_key_version(integer, integer)') is null then
    raise exception 'GOO-1121 11b-3 needs GOO-1145 PR4a''s sealed-form helpers applied first';
  end if;
end
$$;

-- ---- create_visit_sealed ----------------------------------------------------------------------------

create or replace function public.create_visit_sealed(
  p_kind text, p_part_id uuid, p_prompt_id text, p_started_at timestamptz, p_completed_at timestamptz,
  p_stance text, p_label text, p_note text, p_client_key text, p_edge_id uuid,
  p_key_version integer, p_label_enc bytea, p_note_enc bytea)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid   uuid := auth.uid();
  v_id    uuid;
  v_label text := nullif(btrim(p_label), '');
  v_note  text := nullif(btrim(p_note), '');
  v_key   text := nullif(btrim(p_client_key), '');
  v_edge  uuid;
  -- GOO-1121: the vault's sealed label and note, under one key version.
  v_sealed boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  v_sealed := private.sealed_form(p_key_version, true, num_nonnulls(p_label_enc, p_note_enc) > 0);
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

  -- GOO-1121: a sealed copy exactly where a plaintext is written, after the plaintext checks so a
  -- refusal keeps its code.
  if v_sealed and ((v_label is null) <> (p_label_enc is null) or (v_note is null) <> (p_note_enc is null)) then
    raise exception 'sealed_form_incomplete' using errcode = '22023';
  end if;

  -- GOO-1121: the sealed copies in the same statement as the plaintext, under the form's key
  -- version. A Visit with no text has nothing sealed, and the seal guard (rule D) names no version.
  insert into public.part_visits
    (user_id, kind, part_id, prompt_id, stance, label, note, started_at, completed_at, client_key, source_edge_id,
     label_enc, note_enc, key_version)
  values
    (v_uid, p_kind, p_part_id, p_prompt_id, p_stance, v_label, v_note, p_started_at, p_completed_at, v_key, v_edge,
     case when v_sealed then p_label_enc end, case when v_sealed then p_note_enc end,
     case when v_sealed then p_key_version end)
  returning id into v_id;
  return v_id;
end;
$function$;

revoke all on function public.create_visit_sealed(text, uuid, text, timestamptz, timestamptz, text, text, text, text, uuid, integer, bytea, bytea)
  from public, anon, service_role;
grant execute on function public.create_visit_sealed(text, uuid, text, timestamptz, timestamptz, text, text, text, text, uuid, integer, bytea, bytea)
  to authenticated;
comment on function public.create_visit_sealed(text, uuid, text, timestamptz, timestamptz, text, text, text, text, uuid, integer, bytea, bytea) is
  'create_visit with the vault''s sealed label and note, under the form''s key version (GOO-1121, decision 031 '
  'step 11b). A sealed copy goes exactly where a plaintext is written.';

create or replace function public.create_visit(
  p_kind text, p_part_id uuid, p_prompt_id text, p_started_at timestamptz, p_completed_at timestamptz,
  p_stance text default null, p_label text default null, p_note text default null, p_client_key text default null,
  p_edge_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-1121: one body; this is the plaintext call, with no sealed form.
  return public.create_visit_sealed(p_kind, p_part_id, p_prompt_id, p_started_at, p_completed_at, p_stance, p_label,
                                    p_note, p_client_key, p_edge_id, null, null, null);
end;
$function$;

-- ---- update_person_relationship_sealed -----------------------------------------------------------------

create or replace function public.update_person_relationship_sealed(
  p_person_id uuid, p_relationship text, p_key_version integer, p_relationship_enc bytea)
returns table(id uuid, relationship text, relationship_set_by text)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  -- Bounded before trim like rename_person: names and relationships are short,
  -- and a hostile multi-MB string should not burn CPU.
  v_rel text := nullif(btrim(left(coalesce(p_relationship, ''), 200)), '');
  v_row_version integer;
  -- GOO-1121: the vault's sealed relationship, under the person's key version. A copy exactly when
  -- a relationship is set; a clear sends none.
  v_sealed boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  v_sealed := private.sealed_form(p_key_version, (v_rel is null) = (p_relationship_enc is null),
                                  p_relationship_enc is not null);

  -- GOO-1140: serialize with the worker's person writes. Its apply mode decides on the whole
  -- roster (the one holder of a relationship class), so an edit to any row may not land between
  -- its roster read and its write.
  perform public.lock_account_for_write(v_uid);

  -- GOO-1121: the person's version, for the form's check. delete_person takes the account lock
  -- too, so the row read here is the row written below. NOT FOUND covers both not-mine and
  -- deleted, without leaking which.
  select p.key_version into v_row_version
    from public.persons p where p.id = p_person_id and p.user_id = v_uid
    for update;
  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;
  if v_sealed then
    perform private.assert_key_version(p_key_version, v_row_version);
  end if;

  -- Set: the user owns the field. Clear: back to model control — corrections are overrides, not
  -- freezes. GOO-1121: the sealed copy in the same statement, so the seal guard keeps it; a clear
  -- drops it with the plaintext. Without a form the guard drops the stale copy, as before.
  return query
    update public.persons p
       set relationship        = v_rel,
           relationship_set_by = case when v_rel is null then 'model' else 'user' end,
           relationship_enc    = case when v_sealed then p_relationship_enc else p.relationship_enc end,
           key_version         = case when v_sealed and p_relationship_enc is not null then p_key_version
                                      else p.key_version end,
           updated_at          = now()
     where p.id = p_person_id and p.user_id = v_uid
    returning p.id, p.relationship, p.relationship_set_by;
end;
$function$;

revoke all on function public.update_person_relationship_sealed(uuid, text, integer, bytea) from public, anon, service_role;
grant execute on function public.update_person_relationship_sealed(uuid, text, integer, bytea) to authenticated;
comment on function public.update_person_relationship_sealed(uuid, text, integer, bytea) is
  'update_person_relationship with the vault''s sealed relationship, under the person''s key version '
  '(GOO-1121, decision 031 step 11b). A clear sends no sealed copy.';

create or replace function public.update_person_relationship(p_person_id uuid, p_relationship text)
returns table(id uuid, relationship text, relationship_set_by text)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  -- GOO-1121: one body; this is the plaintext call, with no sealed form.
  return query select * from public.update_person_relationship_sealed(p_person_id, p_relationship, null, null);
end;
$function$;

revoke all on function public.create_visit(text, uuid, text, timestamptz, timestamptz, text, text, text, text, uuid) from public, anon;
revoke all on function public.update_person_relationship(uuid, text) from public, anon;

reset statement_timeout;
reset lock_timeout;
