-- GOO-786: an unsent letter records who it is addressed to, on the entry itself.
--
-- An unsent letter (GOO-741) is a take the user addresses to one of their parts, speaks as one of
-- their parts, addresses to a person in their life, or addresses to their past or future self. It
-- is PRIVATE and NEVER SENT. Nothing here has a delivery concept: no column, parameter or
-- constraint names a recipient address, a send time or a share state, and none ever will. The
-- addressee exists only so the worker's reflect-entry stage can reflect the letter as a letter.
--
-- SHAPE
--
-- Four nullable columns, no default and no backfill: metadata only, no table rewrite, one brief
-- ACCESS EXCLUSIVE lock for the ALTER. Every entry written before this is not a letter, and null
-- on all four says exactly that.
--
--   letter_kind            to_part | from_part | to_person | to_self_past | to_self_future
--   letter_part_id         a roster part, for the two part kinds, when the user picked one
--   letter_person_id       a roster person (kind 'person'), for to_person, when picked
--   letter_addressee_name  the addressee's name as of the admit: the roster name when an id was
--                          given, otherwise the name the user typed. Null for the self kinds.
--
-- The name is a SNAPSHOT, and the ids are deliberately NOT foreign keys, following subject_id
-- (20260808000002): a part merged away or deleted later must never cascade into the user's
-- journal entry, and the snapshot keeps the letter meaningful after the roster moves.
-- claim_anonymous_data, merge_parts and merge_persons are NOT restated to repoint the ids.
-- merge_parts does not repoint subject_id either; claim_anonymous_data does (GOO-546,
-- 20260924000001 and 20260925000003) but not these ids, so a letter to an anon part folded into a
-- same-named account part dangles after a claim. The worker joins the ids on the entry's own
-- user_id, so a dangling or foreign id resolves to nothing: the snapshot names the letter, and a
-- part letter whose id no longer resolves is treated as possibly an exile, its name withheld from
-- the model. Known limit; GOO-601 must handle a dangling id, or a restated claim fold repoint it.
--
-- Self is not a part (the app's decision 017). A pending part name that spells Self is refused at
-- the door (letter_self_is_not_a_part), mirroring the app's validator
-- (apps/goodparts/src/services/unsentLetterAddressee.ts). The parts table does not enforce 017
-- (rename_part accepts any name), so a roster part NAMED Self is refused the same way.
--
-- The CHECK constraints are NOT VALID and stay that way, as 20260808000002's do: every row
-- written from here on is enforced, and no scan or validation lock is taken over rows that are
-- all null anyway.
--
-- NEW DOORS, NOT RE-SIGNED ONES
--
-- submit_entry and submit_audio_entry keep their signatures. Re-signing either is a DROP then a
-- CREATE; migrations here run statement by statement and apply to production on merge, so every
-- client would see PGRST202/PGRST203 between the two. Instead two new RPCs, one signature each,
-- call the existing admit unchanged and then stamp the letter in the same transaction:
--
--   submit_letter_entry        -> submit_entry (six-argument form)
--   submit_audio_letter_entry  -> submit_audio_entry
--
-- Every existing check still runs inside the nested call: auth.uid() and the expected-caller
-- header are session settings, so the not_authenticated, session_mismatch, account-lock,
-- withdrawn, claimed, trial, quota and replay rules all apply unchanged. pgmq.send is
-- transactional, so the pipeline message becomes visible only when the letter UPDATE commits
-- with it: the worker never sees a letter entry without its letter. The addressee is validated
-- AFTER the nested call returns, under the account lock it took, and a rejection aborts the whole
-- transaction, so a fresh insert rolls back with it. A replay returns the entry untouched when it
-- already carries a letter, or when an earlier transaction wrote it without one; the
-- `letter_kind is null` guard means nothing ever overwrites a stored letter.
--
-- GOO-601 hint: a letter can be offered as an Unblending Visit when letter_kind is to_part or
-- from_part and letter_part_id resolves to an owned parts row. Nothing reads that yet, and no
-- column records it (backend/context/decisions/019-unsent-letter-addressee.md).

set lock_timeout = '5s';
set statement_timeout = '30s';

alter table public.entries
  add column if not exists letter_kind text,
  add column if not exists letter_part_id uuid,
  add column if not exists letter_person_id uuid,
  add column if not exists letter_addressee_name text;

comment on column public.entries.letter_kind is
  'GOO-786: unsent-letter kind (to_part | from_part | to_person | to_self_past | to_self_future). Null = not a letter. A letter is never sent.';
comment on column public.entries.letter_part_id is
  'GOO-786: the roster part a to_part/from_part letter addresses, validated as the caller''s own at admit. Deliberately not a foreign key. GOO-601 may offer the letter as a Visit when this resolves to an owned parts row.';
comment on column public.entries.letter_person_id is
  'GOO-786: the roster person (persons.kind = person) a to_person letter addresses, validated as the caller''s own at admit. Deliberately not a foreign key.';
comment on column public.entries.letter_addressee_name is
  'GOO-786: snapshot of the addressee''s name at admit (roster name when an id was given, else the name typed). Null for the self kinds.';

alter table public.entries drop constraint if exists entries_letter_kind_known;
alter table public.entries add constraint entries_letter_kind_known
  check (letter_kind is null
         or letter_kind in ('to_part', 'from_part', 'to_person', 'to_self_past', 'to_self_future')) not valid;

alter table public.entries drop constraint if exists entries_letter_shape;
alter table public.entries add constraint entries_letter_shape
  check (
    case
      when letter_kind is null then
        letter_part_id is null and letter_person_id is null and letter_addressee_name is null
      when letter_kind in ('to_part', 'from_part') then
        letter_person_id is null and letter_addressee_name is not null
      when letter_kind = 'to_person' then
        letter_part_id is null and letter_addressee_name is not null
      else
        letter_part_id is null and letter_person_id is null and letter_addressee_name is null
    end
  ) not valid;

alter table public.entries drop constraint if exists entries_letter_name_length;
alter table public.entries add constraint entries_letter_name_length
  check (letter_addressee_name is null
         or char_length(btrim(letter_addressee_name)) between 1 and 120) not valid;

-- The addressee check. Returns the name to snapshot. p_uid is always auth.uid() from the calling
-- wrapper, never client input, and no client can execute this directly.
create or replace function public.assert_letter_addressee(
  p_kind      text,
  p_part_id   uuid,
  p_person_id uuid,
  p_name      text,
  p_uid       uuid
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name   text := nullif(btrim(p_name), '');
  v_stored text;
begin
  if p_kind is null
     or p_kind not in ('to_part', 'from_part', 'to_person', 'to_self_past', 'to_self_future') then
    raise exception 'letter_kind_unknown' using errcode = '22023';
  end if;

  -- A blank name is no name, and a name is a label, not a letter body.
  if (p_name is not null and v_name is null) or char_length(v_name) > 120 then
    raise exception 'letter_addressee_invalid' using errcode = '22023';
  end if;

  if p_kind in ('to_self_past', 'to_self_future') then
    if p_part_id is not null or p_person_id is not null or p_name is not null then
      raise exception 'letter_addressee_invalid' using errcode = '22023';
    end if;
    return null;
  end if;

  if p_kind in ('to_part', 'from_part') then
    if p_person_id is not null or (p_part_id is null) = (v_name is null) then
      raise exception 'letter_addressee_invalid' using errcode = '22023';
    end if;
    if p_part_id is null then
      -- The app validator's SELF_NAMES, compared letters-only: 'Myself', ' Self. ', '"Self"'.
      if regexp_replace(lower(v_name), '[^a-z]', '', 'g') in ('self', 'theself', 'myself') then
        raise exception 'letter_self_is_not_a_part' using errcode = '22023';
      end if;
      return v_name;
    end if;
    select left(btrim(p.name), 120) into v_stored
      from public.parts p
     where p.id = p_part_id and p.user_id = p_uid;
    if v_stored is null or v_stored = '' then
      raise exception 'letter_part_not_owned' using errcode = '42501';
    end if;
    -- Nothing in the parts table stops a row being named Self (rename_part accepts it), so the
    -- roster name gets the same backstop as a typed one.
    if regexp_replace(lower(v_stored), '[^a-z]', '', 'g') in ('self', 'theself', 'myself') then
      raise exception 'letter_self_is_not_a_part' using errcode = '22023';
    end if;
    return v_stored;
  end if;

  -- to_person
  if p_part_id is not null or (p_person_id is null) = (v_name is null) then
    raise exception 'letter_addressee_invalid' using errcode = '22023';
  end if;
  if p_person_id is null then
    return v_name;
  end if;
  -- A pet or place row is refused with the same code as someone else's row, so the error says
  -- nothing about what the id is.
  select left(btrim(pp.name), 120) into v_stored
    from public.persons pp
   where pp.id = p_person_id and pp.user_id = p_uid and pp.kind = 'person';
  if v_stored is null or v_stored = '' then
    raise exception 'letter_person_not_owned' using errcode = '42501';
  end if;
  return v_stored;
end;
$$;

revoke all on function public.assert_letter_addressee(text, uuid, uuid, text, uuid)
  from public, anon, authenticated;

-- A text take addressed as a letter. Every argument of submit_entry's six-argument form is passed
-- through by position, so a replay, a re-admit and every gate behave exactly as they do there.
create or replace function public.submit_letter_entry(
  p_transcript       text,
  p_audio_duration   numeric,
  p_prompt_id        uuid,
  p_client_key       text,
  p_subject_kind     text,
  p_subject_id       uuid,
  p_letter_kind      text,
  p_letter_part_id   uuid default null,
  p_letter_person_id uuid default null,
  p_letter_name      text default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid      uuid := auth.uid();
  v_entry_id uuid;
  v_existing text;
  v_written_now boolean;
  v_name     text;
begin
  v_entry_id := public.submit_entry(p_transcript, p_audio_duration, p_prompt_id, p_client_key,
                                    p_subject_kind, p_subject_id);

  -- A replay of an entry that already has its letter returns it untouched: a retry is not a
  -- correction, and must not start failing over an addressee the roster has since lost. So does a
  -- replay of an entry an EARLIER transaction wrote without one (a plain fallback whose response
  -- was lost): that entry is already queued, perhaps already reflected, and stamping a letter on it
  -- now would give the worker a letter it never saw. Only a row this transaction inserted, or
  -- re-admitted from failed, is stamped: now() is the transaction's start, and both paths set
  -- created_at or updated_at to it.
  select e.letter_kind, (e.created_at = now() or e.updated_at = now())
    into v_existing, v_written_now
    from public.entries e
   where e.id = v_entry_id and e.user_id = v_uid;
  if v_existing is not null or not coalesce(v_written_now, false) then
    return v_entry_id;
  end if;

  v_name := public.assert_letter_addressee(p_letter_kind, p_letter_part_id, p_letter_person_id,
                                           p_letter_name, v_uid);

  update public.entries
     set letter_kind           = p_letter_kind,
         letter_part_id        = p_letter_part_id,
         letter_person_id      = p_letter_person_id,
         letter_addressee_name = v_name
   where id = v_entry_id
     and user_id = v_uid
     and letter_kind is null;

  return v_entry_id;
end;
$$;

revoke all     on function public.submit_letter_entry(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text)
  from public, anon, authenticated;
grant  execute on function public.submit_letter_entry(text, numeric, uuid, text, text, uuid, text, uuid, uuid, text)
  to authenticated;

-- An audio-first take addressed as a letter; see submit_letter_entry.
create or replace function public.submit_audio_letter_entry(
  p_storage_path     text,
  p_audio_duration   numeric,
  p_prompt_id        uuid,
  p_subject_kind     text,
  p_subject_id       uuid,
  p_letter_kind      text,
  p_letter_part_id   uuid default null,
  p_letter_person_id uuid default null,
  p_letter_name      text default null
) returns uuid
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid      uuid := auth.uid();
  v_entry_id uuid;
  v_existing text;
  v_written_now boolean;
  v_name     text;
begin
  v_entry_id := public.submit_audio_entry(p_storage_path, p_audio_duration, p_prompt_id,
                                          p_subject_kind, p_subject_id);

  select e.letter_kind, (e.created_at = now() or e.updated_at = now())
    into v_existing, v_written_now
    from public.entries e
   where e.id = v_entry_id and e.user_id = v_uid;
  if v_existing is not null or not coalesce(v_written_now, false) then
    return v_entry_id;
  end if;

  v_name := public.assert_letter_addressee(p_letter_kind, p_letter_part_id, p_letter_person_id,
                                           p_letter_name, v_uid);

  update public.entries
     set letter_kind           = p_letter_kind,
         letter_part_id        = p_letter_part_id,
         letter_person_id      = p_letter_person_id,
         letter_addressee_name = v_name
   where id = v_entry_id
     and user_id = v_uid
     and letter_kind is null;

  return v_entry_id;
end;
$$;

revoke all     on function public.submit_audio_letter_entry(text, numeric, uuid, text, uuid, text, uuid, uuid, text)
  from public, anon, authenticated;
grant  execute on function public.submit_audio_letter_entry(text, numeric, uuid, text, uuid, text, uuid, uuid, text)
  to authenticated;

reset lock_timeout;
reset statement_timeout;
