-- Carry a mention rename into the prose the app wrote about the user (GOO-372).
--
-- Renaming "Kora" to "Cora" updated persons.name and stopped there. A scan of every text
-- column in public found the old spelling in ten places, which fall into three groups that
-- must be treated differently:
--
--   LEAVE ALONE
--     persons.name_aliases    GOO-346 stores the replaced spelling here ON PURPOSE, so
--                             reconcile_person redirects the next entry that still says the
--                             old name onto this row. Rewriting it re-opens that duplicate
--                             bug — this migration must never touch it.
--     entries.transcript      The raw capture. Whatever the transcriber returned is the
--                             record of what it returned; editing it makes the one column
--                             that is supposed to be evidence into something that is not.
--
--   IDENTITY, denormalized
--     entry_persons.name      A second copy of a name with exactly one owner.
--
--   PROSE THE APP WROTE
--     persons.summary, parts.summary, parts.description, entries.title, entries.summary,
--     entries.cleaned_transcript, prompts.text
--
-- The last group is the point. These are the app's sentences about the user, not the user's
-- own words, and a misspelled name in them is simply a bug — most visibly prompts.text,
-- which will go on asking "how are things with Kora?" after being told the name is Cora.
--
-- cleaned_transcript is grouped with the prose rather than with the raw transcript on
-- purpose. It is already an LLM rewrite of the capture, and the client renders it in
-- preference to the raw text (`cleaned_transcript ?? transcript`), so it is what the user
-- actually reads.
--
-- The client half of this ticket stops reading entry_persons.name at all, in favour of the
-- joined persons.name. That is the durable fix for identity and needs no backfill. This
-- migration still updates the column so the two copies cannot disagree for anything server
-- side that reads it, and because a denormalized column known to be stale is a trap.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Escape a name for use as a regex literal.
--
-- Every non-alphanumeric is escaped rather than a hand-kept list of metacharacters: in a
-- POSIX ARE a backslash before a non-alphanumeric always means that literal character, so
-- over-escaping is safe and under-escaping is not. Names really do contain regex syntax —
-- "J.R.", "Alex (work)" — and an unescaped '.' would match any character and rewrite a
-- neighbouring word.
create or replace function public.regex_quote(p_text text)
returns text
language sql
immutable
strict
set search_path = public
as $$
  select regexp_replace(p_text, '([^a-zA-Z0-9])', '\\\1', 'g')
$$;

-- Owner-only. Supabase ships
--   alter default privileges in schema public grant execute on functions to anon, ...
-- so a new function receives an explicit anon grant at CREATE time and "revoke from public"
-- does not touch it — 20260807000001 documents that being confirmed against production for
-- two other RPCs. These two are internal helpers with no reason to be callable as RPCs at
-- all, and exposing an unbounded-input regex to unauthenticated callers is free CPU for
-- anyone who asks.
revoke all on function public.regex_quote(text) from public, anon, authenticated;

-- Replace whole-word occurrences of one name with another.
--
-- Word-bounded so renaming "Ana" cannot corrupt "Anastasia" or "banana", and
-- case-insensitive so a sentence that opened with the name is caught too. The replacement
-- is the new name exactly as the user typed it, which also normalises casing — that is
-- wanted: they have just told us how the name is spelled.
--
-- The boundary assertions are applied CONDITIONALLY, and that is not fussiness. \m asserts
-- "start of a word" and only matches immediately before a word character, so a name that
-- begins or ends with punctuation — "J.R.", "Alex (work)" — is unmatchable if the
-- assertions are added unconditionally: \M cannot hold after the final '.'. The failure
-- mode is silent, a rename that simply does not propagate, so the assertion is added only
-- on the side where the name actually presents a word character to bound.
create or replace function public.replace_name_occurrences(
  p_haystack text,
  p_old      text,
  p_new      text
) returns text
language sql
immutable
set search_path = public
as $$
  select case
    when p_haystack is null or p_old is null or p_new is null then p_haystack
    when btrim(p_old) = '' then p_haystack
    else regexp_replace(
      p_haystack,
      case when p_old ~ '^[[:alnum:]_]' then '\m' else '' end
        || public.regex_quote(p_old)
        || case when p_old ~ '[[:alnum:]_]$' then '\M' else '' end,
      -- The REPLACEMENT needs escaping too, and for a different reason than the pattern.
      -- Postgres reads \1..\9 and \& in a replacement string as backreferences, so a new
      -- name containing a backslash would either insert the matched text or error rather
      -- than insert itself. Doubling the backslashes makes the replacement literal.
      replace(p_new, '\', '\\'),
      'gi'
    )
  end
$$;

-- Owner-only, for the same reason as regex_quote above.
revoke all on function public.replace_name_occurrences(text, text, text) from public, anon, authenticated;

-- Rewrite one person's old spelling across the derived rows that belong to them.
--
-- Split out of rename_person so it can be tested directly, and called only after the rename
-- has actually committed to persons.
--
-- SCOPING IS THE WHOLE RISK HERE. A user-wide search-and-replace is one line shorter and
-- wrong: someone who knows two people called Kora would have prose about the OTHER one
-- silently rewritten. Every statement below is therefore reachable only through this
-- person's own rows — their entries, and the parts that surfaced in those entries.
--
-- Every statement also carries an explicit user_id predicate. This runs SECURITY DEFINER,
-- so RLS is not enforcing tenancy; the WHERE clauses are.
create or replace function public.propagate_person_rename(
  p_user_id   uuid,
  p_person_id uuid,
  p_old       text,
  p_new       text
) returns void
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_entry_ids uuid[];
  v_part_ids  uuid[];
begin
  -- Nothing to do when the spelling did not change. Compared case-sensitively rather than
  -- canonically: "sara" -> "Sara" changes no canonical form but IS the change the user asked
  -- for, and the prose should follow it.
  if p_old is null or p_new is null or btrim(p_old) = '' or p_old = p_new then
    return;
  end if;

  -- The identity copy. Set outright rather than pattern-replaced: this column names the
  -- person, it does not quote them, so the whole value is the thing being renamed.
  update public.entry_persons ep
     set name = p_new
   where ep.person_id = p_person_id
     and ep.user_id = p_user_id;

  update public.persons p
     set summary = public.replace_name_occurrences(p.summary, p_old, p_new)
   where p.id = p_person_id
     and p.user_id = p_user_id
     and p.summary is not null;

  -- Prompts aimed at this person. Scoped by target rather than by user so an unrelated
  -- prompt that happens to name a different Kora is left alone.
  --
  -- Ordered BEFORE the entry lookup on purpose: a prompt is addressed to the person, and
  -- depends on nothing about their entries. Running it after the "no entries, nothing to
  -- do" return would leave the app asking under the old name for exactly the person whose
  -- entry links had gone — the case where the stale prompt is most visible.
  update public.prompts pr
     set text = public.replace_name_occurrences(pr.text, p_old, p_new)
   where pr.user_id = p_user_id
     and (pr.target_id = p_person_id or pr.target_id_2 = p_person_id);
  -- Prompts aimed at a PART are handled further down, once the co-occurring parts are
  -- known. They are a real case, not a hypothetical: the row that prompted this addition
  -- reads "When you agree to Kora's plan but feel a quiet drain, what would you rather
  -- do?" and targets a part, not the person it names.

  -- Collected once and reused: the parts statement needs the same set, and re-running the
  -- subquery risks the two halves disagreeing if a row lands mid-statement.
  select coalesce(array_agg(distinct ep.entry_id), '{}')
    into v_entry_ids
    from public.entry_persons ep
   where ep.person_id = p_person_id
     and ep.user_id = p_user_id
     and ep.entry_id is not null;

  -- Everything below is reached THROUGH the entries; with none there is nothing to scope to.
  if array_length(v_entry_ids, 1) is null then
    return;
  end if;

  -- transcript is deliberately absent from this list. See the header.
  update public.entries e
     set title              = public.replace_name_occurrences(e.title, p_old, p_new),
         summary            = public.replace_name_occurrences(e.summary, p_old, p_new),
         cleaned_transcript = public.replace_name_occurrences(e.cleaned_transcript, p_old, p_new)
   where e.id = any(v_entry_ids)
     and e.user_id = p_user_id;

  -- Parts are reached through the entries this person appeared in. A part's summary
  -- mentions someone because they showed up together; that co-occurrence is the only
  -- link the schema gives us, and it is the same link that put the name there.
  select coalesce(array_agg(distinct epa.part_id), '{}')
    into v_part_ids
    from public.entry_parts epa
   where epa.entry_id = any(v_entry_ids)
     and epa.user_id = p_user_id
     and epa.part_id is not null;

  if array_length(v_part_ids, 1) is null then
    return;
  end if;

  update public.parts pt
     set summary     = public.replace_name_occurrences(pt.summary, p_old, p_new),
         description = public.replace_name_occurrences(pt.description, p_old, p_new)
   where pt.user_id = p_user_id
     and pt.id = any(v_part_ids);

  -- Prompts aimed at one of those parts. A prompt about a part routinely names the person
  -- the part shows up around — "When you agree to Kora's plan but feel a quiet drain, what
  -- would you rather do?" targets a part and names a person — so scoping prompts purely by
  -- person target misses them.
  --
  -- This is the same reach as the parts update immediately above, not a wider one: the
  -- prompt is only touched when its target part co-occurred with this person. A prompt
  -- about an unrelated part that happens to name a different Kora is still left alone.
  update public.prompts pr
     set text = public.replace_name_occurrences(pr.text, p_old, p_new)
   where pr.user_id = p_user_id
     and (pr.target_id = any(v_part_ids) or pr.target_id_2 = any(v_part_ids));
end;
$$;

revoke all on function public.propagate_person_rename(uuid, uuid, text, text) from public, anon, authenticated;

-- Extend rename_person to capture the outgoing spelling and hand it to the propagation.
--
-- Only the two lines around the UPDATE differ from 20260805000002; the collision handling,
-- the retry loop and the name_aliases bookkeeping are carried over unchanged, and the
-- alias write still stores the old spelling because reconcile_person depends on it.
create or replace function public.rename_person(p_person_id uuid, p_name text)
returns table (id uuid, canonical_name text, collision boolean, collision_person_id uuid)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid       uuid := auth.uid();
  v_name      text;
  v_canonical text;
  v_other_id  uuid;
  v_attempt   integer;
  v_old_name  text;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  v_name := btrim(left(coalesce(p_name, ''), 200));
  if v_name = '' then
    raise exception 'empty_person_name' using errcode = '22023';
  end if;

  v_canonical := public.canonicalize_part_name(v_name);
  if v_canonical = '' then
    raise exception 'invalid_person_name' using errcode = '22023';
  end if;

  -- Read the outgoing spelling before anything mutates it, and use the same SELECT as the
  -- ownership check so a non-owned id still raises person_not_found rather than leaking
  -- whether the row exists.
  select p.name into v_old_name
    from public.persons p
   where p.id = p_person_id and p.user_id = v_uid;
  if v_old_name is null then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;

  select p.id into v_other_id
    from public.persons p
    where p.user_id = v_uid
      and p.canonical_name = v_canonical
      and p.id <> p_person_id
    limit 1;

  if v_other_id is not null then
    return query select p_person_id, v_canonical, true, v_other_id;
    return;
  end if;

  for v_attempt in 1..3 loop
    begin
      update public.persons
        set name = v_name,
            canonical_name = v_canonical,
            name_aliases = case
              when public.persons.canonical_name = v_canonical then public.persons.name_aliases
              else (
                select coalesce(array_agg(a order by a), '{}')
                  from (
                    select distinct on (public.canonicalize_part_name(x)) x as a
                      from unnest(public.persons.name_aliases || array[public.persons.name]) x
                     where public.canonicalize_part_name(x) <> v_canonical
                     order by public.canonicalize_part_name(x), x
                  ) t
              )
            end,
            updated_at = now()
        where public.persons.id = p_person_id and public.persons.user_id = v_uid;
      if not found then
        raise exception 'person_not_found' using errcode = 'P0002';
      end if;

      -- GOO-372. After the rename has landed, never before: the propagation reads
      -- entry_persons for this person and must not run on a rename that then fails.
      perform public.propagate_person_rename(v_uid, p_person_id, v_old_name, v_name);

      return query select p_person_id, v_canonical, false, null::uuid;
      return;
    exception when unique_violation then
      select p.id into v_other_id
        from public.persons p
        where p.user_id = v_uid
          and p.canonical_name = v_canonical
          and p.id <> p_person_id
        limit 1;
      if v_other_id is not null then
        return query select p_person_id, v_canonical, true, v_other_id;
        return;
      end if;
    end;
  end loop;

  return query select p_person_id, v_canonical, true, v_other_id;
  return;
end;
$$;

revoke all     on function public.rename_person(uuid, text) from public, anon;
grant  execute on function public.rename_person(uuid, text) to authenticated;
