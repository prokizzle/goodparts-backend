-- Re-create propagate_person_rename from its scrubbed source (GOO-944, GOO-943 follow-up).
--
-- GOO-943 replaced real names in the repo, migration 20260808000001 included, but production
-- still stores the function body as it was first applied: four comment lines in its prosrc carry
-- names from the owner's journal. The code is identical. A read-only comparison of the live body
-- with the 0808 definition on 2026-10-07 found exactly four differing lines, all comments, and the
-- name-denylist scanner hit only those four. No other function or comment in schema public hits.
--
-- CREATE OR REPLACE keeps the owner and the ACL, so the 0808 revoke (public, anon, authenticated)
-- and the 20261002000018 revoke (service_role) stand without being repeated. The function is an
-- internal helper called only by rename_person, a definer function running as the owner; it is not client-callable, so the GOO-937 guard does not apply.
--
-- Not covered: supabase_migrations.schema_migrations.statements still holds the original text of
-- 20260808000001 and 20260816000001. A migration cannot edit that history; the owner decision on
-- it is recorded on GOO-944.

set lock_timeout = '5s';
set statement_timeout = '30s';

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

reset lock_timeout;
reset statement_timeout;
