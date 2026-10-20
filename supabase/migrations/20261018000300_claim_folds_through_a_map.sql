-- GOO-1132 — decision 031 step 14b, PR1: the claim folds through an explicit map.
--
-- WHY
--   Blind indexes are keyed per user, so once step 15 drops the plaintext names no SQL statement
--   can match the source account's parts and persons against the destination's. Nick decided
--   (GOO-1132, 2026-10-18) that the worker will build those matches after it rekeys the claim, with
--   both accounts' keyrings, by today's rules. Until then the plaintext SQL fold continues. This
--   migration separates WHAT folds (the map) from HOW a fold is applied, so either source of the
--   map drives the same code.
--
-- WHAT THIS DOES
--   Six private functions, the apply bodies moved verbatim from claim_anonymous_data with v_anon
--   renamed p_source and v_uid renamed p_dest:
--     claim_part_fold_map / claim_fold_parts                   the part fold (step 1 of the claim)
--     claim_person_fold_map / claim_fold_persons               the person fold (step 2)
--     claim_suggestion_refill_map / claim_refill_suggestions   the "adds to" refill (step 3)
--   A *_map function builds the matches in SQL exactly as the claim did: parts on the canonical
--   name or an alias in either direction, canonical first, then the oldest target; persons on the
--   canonical name plus kind; a suggestion by reconcile_part's precedence. An apply function takes
--   the map as a jsonb array, checks that it describes the two accounts, and refuses it otherwise
--   (claim_fold_map_invalid). The part fold still materialises its map as the temp table
--   _part_fold, because the relationship-evidence triggers (20261005000002, 20261007000050,
--   20261007000070) read pg_temp._part_fold. The duplicate-link cleanup that followed both folds
--   moves into each fold; entry_parts and entry_persons are independent, so nothing reorders.
--   claim_anonymous_data is rewritten in place from the live definition, as 20261017000400 does.
--   Each moved region must occur exactly once, and a re-run is a no-op. CREATE OR REPLACE keeps
--   the oid, owner, grants and comment.
--
-- SAFE TO MERGE
--   No signature, result, error or behaviour change for any caller. No API role can reach the new
--   functions. Order: merge (auto-applies), no deploy needed.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- Refuses a fold map that does not describe the two accounts. Every entry must name one row of
-- p_rows owned by p_source and one owned by p_dest. No source may fold twice, and no row may be
-- both a source and a target, because a fold deletes its sources. p_one_to_one also refuses two
-- sources on one target, for a fold whose UPDATE ... FROM applies one source per target.
create or replace function private.claim_assert_fold_map(
  p_map jsonb, p_rows regclass, p_source uuid, p_dest uuid, p_one_to_one boolean)
returns void
language plpgsql
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
declare
  v_bad boolean;
begin
  if jsonb_typeof(p_map) is distinct from 'array'
     or exists (select 1 from jsonb_array_elements(p_map) e
                 where jsonb_typeof(e) is distinct from 'object'
                    or e->>'source_id' is null or e->>'target_id' is null) then
    raise exception 'claim_fold_map_invalid'
      using errcode = 'P0001', detail = 'the map is not an array of {source_id, target_id}';
  end if;
  execute format($q$
    with m as (select (e->>'source_id')::uuid as s, (e->>'target_id')::uuid as t
                 from jsonb_array_elements($1) e)
    select exists (select 1 from m where not exists (
                     select 1 from %1$s r where r.id = m.s and r.user_id = $2))
        or exists (select 1 from m where not exists (
                     select 1 from %1$s r where r.id = m.t and r.user_id = $3))
        or (select count(*) <> count(distinct s) from m)
        or exists (select 1 from m m1 join m m2 on m1.s = m2.t)
        or ($4 and (select count(*) <> count(distinct t) from m))
  $q$, p_rows) into v_bad using p_map, p_source, p_dest, p_one_to_one;
  if v_bad then
    raise exception 'claim_fold_map_invalid'
      using errcode = 'P0001',
            detail = format('the map does not fold %s of one account into the other', p_rows);
  end if;
end;
$$;

-- Today's part matches, as claim_anonymous_data computed them before GOO-1132. Matched on the
-- canonical name OR on either side's aliases (GOO-661); canonical wins over alias, then the
-- oldest target, the same precedence reconcile_part uses.
create or replace function private.claim_part_fold_map(p_source uuid, p_dest uuid)
returns jsonb
language sql
stable
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
  select coalesce(jsonb_agg(jsonb_build_object('source_id', m.anon_id, 'target_id', m.target_id)
                            order by m.anon_id), '[]'::jsonb)
    from (
    select distinct on (a.id) a.id as anon_id, t.id as target_id
      from public.parts a
      join public.parts t
        on t.user_id = p_dest
       and (t.canonical_name = a.canonical_name
            or exists (select 1 from unnest(t.name_aliases) x
                        where public.canonicalize_part_name(x) = a.canonical_name)
            or exists (select 1 from unnest(a.name_aliases) x
                        where public.canonicalize_part_name(x) = t.canonical_name))
     where a.user_id = p_source
     order by a.id, (t.canonical_name = a.canonical_name) desc, t.created_at, t.id
    ) m;
$$;

-- Folds each source part into its target and deletes the source. The comments below are the
-- claim's own, moved with the code.
create or replace function private.claim_fold_parts(p_source uuid, p_dest uuid, p_map jsonb)
returns void
language plpgsql
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
declare
  -- One merge-history row at a time while its snapshot is rewritten below. A loop rather
  -- than one set statement because the rewrite reads _part_fold per nested element, and
  -- the volume is one account's merges.
  v_hist   record;
begin
  perform private.claim_assert_fold_map(p_map, 'public.parts', p_source, p_dest, false);

  -- A temp table, not a CTE: the relationship-evidence triggers read pg_temp._part_fold, and the
  -- claim's later statements still fire them.
  create temporary table _part_fold on commit drop as
    select (x.e->>'source_id')::uuid as anon_id, (x.e->>'target_id')::uuid as target_id
      from jsonb_array_elements(p_map) with ordinality as x(e, n)
     order by x.n;

  update public.entry_parts ep
     set part_id = f.target_id
    from _part_fold f
   where ep.part_id = f.anon_id;

  -- GOO-607: a Visit on a folded part follows it to the target, like entry_parts above.
  -- part_visits.part_id cascades on delete, so it has to move before the folded parts are
  -- deleted below or the user's Visits, notes included, would go with them.
  update public.part_visits v
     set part_id = f.target_id
    from _part_fold f
   where v.part_id = f.anon_id;

  -- GOO-785: a part suggestion that names a folded part follows it to the target, like part_visits
  -- above. Both columns are ON DELETE SET NULL, so without this the delete of the folded parts
  -- below would silently drop "adds to X" and the link from a confirmed suggestion to its part.
  update public.part_suggestions s
     set existing_part_id = f.target_id
    from _part_fold f
   where s.existing_part_id = f.anon_id;
  update public.part_suggestions s
     set resolved_part_id = f.target_id
    from _part_fold f
   where s.resolved_part_id = f.anon_id;

  -- GOO-745: go-deeper consent follows a folded part to its target. The account's own decision on
  -- the target, if it has one, wins: consent is permission, and the anonymous session's choice must
  -- not override one the account already made. Copied before the folded parts are deleted below,
  -- whose cascade removes the anonymous rows.
  insert into public.part_depth_consents (user_id, part_id, status, granted_at, revoked_at, updated_at)
  select p_dest, f.target_id, c.status, c.granted_at, c.revoked_at, c.updated_at
    from public.part_depth_consents c
    join _part_fold f on f.anon_id = c.part_id
   where c.user_id = p_source
  on conflict (user_id, part_id) do nothing;

  -- Drop any relationship whose BOTH endpoints fold onto the same target first.
  -- part_relationships carries CHECK (source_part_id <> target_part_id), which is not
  -- deferrable, so a row that folds into a self-reference does not become a bad row to
  -- clean up afterwards — it aborts the whole merge.
  --
  -- This cannot happen today: `parts` is unique (user_id, canonical_name), so two of
  -- the anonymous account's parts can never share a canonical_name and therefore can
  -- never fold onto the same target row. The guard is here so that correctness is
  -- local to this function rather than resting on a constraint in another table.
  delete from public.part_relationships pr
   using _part_fold fs, _part_fold ft
   where pr.user_id = p_source
     and pr.source_part_id = fs.anon_id
     and pr.target_part_id = ft.anon_id
     and fs.target_id = ft.target_id;

  -- Two of the ANONYMOUS account's own relationships can now land on the same pair.
  -- Alias matching made the fold N:1 -- several anonymous parts may map to one target --
  -- and the canonical-only join it replaced could not, because `parts` is unique
  -- (user_id, canonical_name). So A->B and A'->B, with A and A' both folding onto T,
  -- both become T->B and trip UNIQUE (user_id, source_part_id, target_part_id) DURING
  -- the repoint below, aborting the whole claim (review catch on #482). Anonymous rows
  -- that duplicate one of the TARGET's relationships are handled further down, after the
  -- re-own; this is the collision among the incoming rows themselves.
  --
  -- Keep the oldest of each colliding group, matching the entry_parts dedupe below.
  delete from public.part_relationships
   where id in (
     select id from (
       select pr.id,
              row_number() over (
                partition by coalesce(fs.target_id, pr.source_part_id),
                             coalesce(ft.target_id, pr.target_part_id)
                order by pr.created_at, pr.id) as rn
         from public.part_relationships pr
         left join _part_fold fs on fs.anon_id = pr.source_part_id
         left join _part_fold ft on ft.anon_id = pr.target_part_id
        where pr.user_id = p_source
     ) d where d.rn > 1
   );

  -- ONE statement, not two. Re-pointing the ends separately leaves an intermediate row
  -- that the CHECK above evaluates immediately, so the safe form never lets that state
  -- exist rather than relying on it being unreachable.
  update public.part_relationships pr
     set source_part_id = coalesce(fs.target_id, pr.source_part_id),
         target_part_id = coalesce(ft.target_id, pr.target_part_id)
    from public.part_relationships base
    left join _part_fold fs on fs.anon_id = base.source_part_id
    left join _part_fold ft on ft.anon_id = base.target_part_id
   where base.id = pr.id
     and pr.user_id = p_source
     and (fs.anon_id is not null or ft.anon_id is not null);

  -- part_merge_history holds PLAIN uuids, not FKs — deliberately, so that deleting a
  -- merged-away part cannot cascade the history undo depends on. That also means the
  -- fold below would leave primary_part_id pointing at a row that no longer exists,
  -- and an undo of that merge would fail.
  --
  -- Re-point rather than delete. The folded part IS the target's row now, which is
  -- exactly what the rest of this function asserts, so an undo restores the secondary
  -- alongside the surviving part. Dropping the rows instead would silently take away
  -- undo for merges the user performed before signing in.
  update public.part_merge_history h
     set primary_part_id = f.target_id
    from _part_fold f
   where h.user_id = p_source
     and h.primary_part_id = f.anon_id;

  -- The snapshot is a whole-row capture, so it carries user_id INSIDE the jsonb —
  -- undo_merge re-inserts those rows verbatim via jsonb_populate_record. Left alone,
  -- an undo after this merge would try to insert parts/entry_parts/part_relationships
  -- owned by a uid that no longer exists and fail on the auth.users FK.
  --
  -- Two things are rewritten here, and BOTH are review catches on #482.
  --
  -- The ids. A folded anonymous part is deleted above, but the snapshot's nested
  -- entry_parts and relationships still name it. undo_merge re-inserts those rows
  -- verbatim, so the undo would fail on a part id that no longer exists -- the top-level
  -- primary_part_id repoint just above is not enough, because it does not reach inside
  -- the jsonb. Every part reference in the snapshot now goes through the same fold.
  --
  -- The method. This used to be `replace(snapshot::text, p_source::text, p_dest::text)`,
  -- justified by the snapshot nesting record SETS as well as single records. That is a
  -- real difficulty, but a text substitution does not know the difference between an
  -- ownership field and a part description or an entry_parts quote -- a user who pasted
  -- their own uid into a note would have had that note silently rewritten, and the undo
  -- would restore the corrupted text. The structured rewrite below names the fields it
  -- changes; a key added later is left alone, which is the safe direction. Anything that
  -- needs rewriting in a future key has to be added here on purpose.
  for v_hist in
    select id, snapshot from public.part_merge_history where user_id = p_source
  loop
    update public.part_merge_history
       -- GOO-1135: merged onto the original, so a key not rewritten here (visits) is kept.
       set snapshot = v_hist.snapshot || jsonb_build_object(
             'primary', case when v_hist.snapshot ? 'primary' then
                 (v_hist.snapshot->'primary')
                 || jsonb_build_object('user_id', to_jsonb(p_dest))
                 || (select jsonb_build_object('id', to_jsonb(coalesce(f.target_id, pid)))
                       from (select nullif(v_hist.snapshot->'primary'->>'id','')::uuid as pid) k
                       left join _part_fold f on f.anon_id = k.pid)
               else '{}'::jsonb end,
             'secondary', case when v_hist.snapshot ? 'secondary' then
                 (v_hist.snapshot->'secondary')
                 || jsonb_build_object('user_id', to_jsonb(p_dest))
               else '{}'::jsonb end,
             -- The secondary is the row undo RE-CREATES, so its id is deliberately left
             -- alone: it names a part that no longer exists on either account, which is
             -- the point of restoring it.
             'entry_parts', coalesce((
               select jsonb_agg(
                        e
                        || jsonb_build_object('user_id', to_jsonb(p_dest))
                        || jsonb_build_object('part_id',
                             case when nullif(e->>'part_id','') is null then 'null'::jsonb
                                  else to_jsonb(coalesce(
                                    (select f.target_id from _part_fold f
                                      where f.anon_id = (e->>'part_id')::uuid),
                                    (e->>'part_id')::uuid)) end))
                 from jsonb_array_elements(coalesce(v_hist.snapshot->'entry_parts','[]'::jsonb)) e
             ), '[]'::jsonb),
             'relationships', coalesce((
               select jsonb_agg(
                        r
                        || jsonb_build_object('user_id', to_jsonb(p_dest))
                        || jsonb_build_object('source_part_id', to_jsonb(coalesce(
                             (select f.target_id from _part_fold f
                               where f.anon_id = (r->>'source_part_id')::uuid),
                             (r->>'source_part_id')::uuid)))
                        || jsonb_build_object('target_part_id', to_jsonb(coalesce(
                             (select f.target_id from _part_fold f
                               where f.anon_id = (r->>'target_part_id')::uuid),
                             (r->>'target_part_id')::uuid))))
                 from jsonb_array_elements(coalesce(v_hist.snapshot->'relationships','[]'::jsonb)) r
             ), '[]'::jsonb))
     where id = v_hist.id;
  end loop;

  -- Corrections made before signing in are the user's, and the anonymous row is about to
  -- disappear (review catch on #482). The target keeps its identity, as the product
  -- decision above says, but its identity is not the same thing as its correction
  -- metadata: the replaced spellings have to survive so later entries still redirect,
  -- and a field the user OWNED anonymously must not be demoted to a model guess just
  -- because the target's copy of that field was never touched.
  --
  -- Normalised the same way as rename_part: canonical dedupe, the surviving canonical
  -- excluded, deterministic order.
  -- Aggregated per TARGET, not joined row-by-row. The fold is N:1 under alias matching,
  -- and `UPDATE ... FROM` with several matching source rows applies exactly one of them,
  -- chosen arbitrarily -- so the other anonymous parts' aliases and ownership would be
  -- dropped, silently and unpredictably (review catch on #482). The canonical-only join
  -- this replaced was 1:1, which is why the shape was safe before.
  --
  -- `bool_or` over the group for ownership: ONE user-owned source is enough to make the
  -- surviving field user-owned. Where two anonymous rows both own the same field, the
  -- oldest wins, by the same created_at/id order the fold itself uses -- an arbitrary but
  -- stable choice, and the alternative (merging two user verdicts) has no right answer.
  -- GOO-1040: a folded description keeps the provenance it had (parts_track_description_provenance).
  perform set_config('app.description_provenance', 'inherit', true);
  update public.parts t
     set name_aliases = agg.aliases,
         role_category = case
           when t.role_category_set_by = 'user' then t.role_category
           when agg.role_owned then agg.role_category
           else t.role_category end,
         role_category_set_by = case
           when t.role_category_set_by = 'user' or agg.role_owned then 'user'
           else t.role_category_set_by end,
         description = case
           when t.description_set_by = 'user' then t.description
           when agg.description_owned then agg.description
           else coalesce(t.description, agg.description) end,
         description_model_written_at = case when t.description is null
                                             then agg.description_model_written_at
                                             else t.description_model_written_at end,
         description_set_by = case
           when t.description_set_by = 'user' or agg.description_owned then 'user'
           else t.description_set_by end,
         first_seen = least(t.first_seen, agg.first_seen),  -- GOO-620 (017:44): an imported 2023 date survives sign-in
         -- GOO-785: what the user confirmed about a folded part survives sign-in, unioned onto the
         -- target's own and capped as confirm_part_suggestion caps it.
         triggers = public.union_capped_text(t.triggers, agg.triggers, 16),
         beliefs = public.union_capped_text(t.beliefs, agg.beliefs, 16),
         last_seen = greatest(t.last_seen, agg.last_seen),
         updated_at = now()
    from (
      select f.target_id,
             (select coalesce(array_agg(x order by x), '{}')
                from (
                  select distinct on (public.canonicalize_part_name(y)) y as x
                    from unnest(
                           (select p0.name_aliases from public.parts p0 where p0.id = f.target_id)
                           || coalesce((select array_agg(z)
                                          from public.parts a2
                                          join _part_fold f2 on f2.anon_id = a2.id
                                          cross join lateral unnest(a2.name_aliases || array[a2.name]) z
                                         where f2.target_id = f.target_id), '{}')
                         ) y
                   where public.canonicalize_part_name(y)
                         <> (select p1.canonical_name from public.parts p1 where p1.id = f.target_id)
                   order by public.canonicalize_part_name(y), y
                ) d
             ) as aliases,
             bool_or(a.role_category_set_by = 'user') as role_owned,
             bool_or(a.description_set_by = 'user') as description_owned,
             min(a.first_seen) as first_seen,  -- GOO-620
             max(a.last_seen) as last_seen,
             -- GOO-785: every folded source's list, oldest source first, each in its own order.
             (select coalesce(array_agg(u.x order by a3.created_at, a3.id, u.ord), '{}')
                from _part_fold f3
                join public.parts a3 on a3.id = f3.anon_id
                cross join lateral unnest(a3.triggers) with ordinality as u(x, ord)
               where f3.target_id = f.target_id) as triggers,
             (select coalesce(array_agg(u.x order by a3.created_at, a3.id, u.ord), '{}')
                from _part_fold f3
                join public.parts a3 on a3.id = f3.anon_id
                cross join lateral unnest(a3.beliefs) with ordinality as u(x, ord)
               where f3.target_id = f.target_id) as beliefs,
             (array_agg(a.role_category order by (a.role_category_set_by = 'user') desc,
                                                 a.created_at, a.id))[1] as role_category,
             (array_agg(a.description_model_written_at order by (a.description_set_by = 'user') desc,
                                               a.created_at, a.id))[1] as description_model_written_at,
             (array_agg(a.description order by (a.description_set_by = 'user') desc,
                                               a.created_at, a.id))[1] as description
        from _part_fold f
        join public.parts a on a.id = f.anon_id
       group by f.target_id
    ) agg
   where t.id = agg.target_id;
  perform set_config('app.description_provenance', '', true);

  -- A folded part is now represented by the target's row.
  -- entries.subject_id names a part for a reflection on one (subject_kind 'part'). It is
  -- deliberately not a foreign key (GOO-375), so nothing repoints it the way entry_parts is
  -- repointed above, and a folded subject would go on naming the row deleted below
  -- (GOO-546). Only the anonymous account's entries can name an anonymous part.
  update public.entries e
     set subject_id = f.target_id
    from _part_fold f
   where e.user_id = p_source
     and e.subject_kind = 'part'
     and e.subject_id = f.anon_id;

  -- GOO-1040: a link an entry lost to a folded part still names the text the fold moved.
  insert into public.entry_part_unlinks (entry_id, part_id)
  select u.entry_id, f.target_id from public.entry_part_unlinks u
    join _part_fold f on f.anon_id = u.part_id
  on conflict (entry_id, part_id) do nothing;

  delete from public.parts
   where id in (select anon_id from _part_fold);

  -- Repointing can leave the same part/person attached to one entry twice. Neither
  -- table constrains that pair, so nothing would have raised — it would just show
  -- the user a duplicate. Keep the lowest id of each group.
  -- row_number, not min(id): uuid has no min() aggregate in Postgres (it orders
  -- fine, but there is no aggregate for it), so the obvious "keep the smallest id"
  -- form fails at runtime with 42883.
  delete from public.entry_parts
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, part_id order by created_at, id) as rn
         from public.entry_parts
        where user_id in (p_dest, p_source)
     ) d where d.rn > 1
   );
end;
$$;

-- Today's person matches: the kind-scoped key (user_id, canonical_name, kind), so only a
-- same-kind namesake folds and a cross-kind pair coexists after the re-own (GOO-460).
create or replace function private.claim_person_fold_map(p_source uuid, p_dest uuid)
returns jsonb
language sql
stable
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
  select coalesce(jsonb_agg(jsonb_build_object('source_id', m.anon_id, 'target_id', m.target_id)
                            order by m.anon_id), '[]'::jsonb)
    from (
    select a.id as anon_id, t.id as target_id
      from public.persons a
      join public.persons t
        on t.user_id = p_dest
       and t.canonical_name = a.canonical_name
       and t.kind = a.kind
     where a.user_id = p_source
    ) m;
$$;

-- Folds each source person into its target and deletes the source. One to one, as the
-- kind-scoped key makes today's map: the date carry is an UPDATE ... FROM, which applies one
-- source per target.
create or replace function private.claim_fold_persons(p_source uuid, p_dest uuid, p_map jsonb)
returns void
language plpgsql
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
begin
  perform private.claim_assert_fold_map(p_map, 'public.persons', p_source, p_dest, true);

  create temporary table _person_fold on commit drop as
    select (x.e->>'source_id')::uuid as anon_id, (x.e->>'target_id')::uuid as target_id
      from jsonb_array_elements(p_map) with ordinality as x(e, n)
     order by x.n;

  update public.entry_persons ep
     set person_id = f.target_id
    from _person_fold f
   where ep.person_id = f.anon_id;

  -- Same as the part fold above, for a reflection on a mention (subject_kind 'mention').
  update public.entries e
     set subject_id = f.target_id
    from _person_fold f
   where e.user_id = p_source
     and e.subject_kind = 'mention'
     and e.subject_id = f.anon_id;

  -- GOO-620: the older first_mentioned and the newer last_mentioned survive the fold, as the part
  -- fold's seen dates do above, now that reconcile_person dates a mention by the entry's effective
  -- date. The kind-scoped key makes this fold 1:1, and least/greatest skip NULL.
  update public.persons t
     set first_mentioned = least(t.first_mentioned, a.first_mentioned),
         last_mentioned = greatest(t.last_mentioned, a.last_mentioned),
         updated_at = now()
    from _person_fold f
    join public.persons a on a.id = f.anon_id
   where t.id = f.target_id;

  delete from public.persons
   where id in (select anon_id from _person_fold);

  -- Repointing can leave the same part/person attached to one entry twice. Neither
  -- table constrains that pair, so nothing would have raised — it would just show
  -- the user a duplicate. Keep the lowest id of each group.
  -- row_number, not min(id): uuid has no min() aggregate in Postgres (it orders
  -- fine, but there is no aggregate for it), so the obvious "keep the smallest id"
  -- form fails at runtime with 42883.
  delete from public.entry_persons
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, person_id order by created_at, id) as rn
         from public.entry_persons
        where user_id in (p_dest, p_source)
     ) d where d.rn > 1
   );
end;
$$;

-- Today's refill: an open "new part" suggestion of p_dest's that one of p_dest's parts answers,
-- by reconcile_part's precedence (canonical name, then alias, oldest first), as the worker's
-- matchExistingPart does. The claim calls it after the re-own, so every candidate is p_dest's.
create or replace function private.claim_suggestion_refill_map(p_dest uuid)
returns jsonb
language sql
stable
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
  select coalesce(jsonb_agg(jsonb_build_object('suggestion_id', m.suggestion_id, 'part_id', m.part_id)
                            order by m.suggestion_id), '[]'::jsonb)
    from (
      select s.id as suggestion_id,
             (select p.id from public.parts p
               where p.user_id = p_dest
                 and (p.canonical_name = s.canonical_name or exists (
                       select 1 from unnest(p.name_aliases) a
                        where public.canonicalize_part_name(a) = s.canonical_name))
               order by (p.canonical_name = s.canonical_name) desc, p.created_at, p.id
               limit 1) as part_id
        from public.part_suggestions s
       where s.user_id = p_dest and s.status = 'open' and s.existing_part_id is null
    ) m
   where m.part_id is not null;
$$;

-- Fills in existing_part_id for each mapped suggestion. Refuses a map that names a suggestion
-- other than one of p_dest's open "new part" suggestions, or a part that is not p_dest's.
create or replace function private.claim_refill_suggestions(p_dest uuid, p_map jsonb)
returns void
language plpgsql
set search_path to 'public', 'auth', 'pgmq', 'extensions'
as $$
begin
  if jsonb_typeof(p_map) is distinct from 'array'
     or exists (select 1 from jsonb_array_elements(p_map) e
                 where jsonb_typeof(e) is distinct from 'object'
                    or e->>'suggestion_id' is null or e->>'part_id' is null) then
    raise exception 'claim_fold_map_invalid'
      using errcode = 'P0001', detail = 'the map is not an array of {suggestion_id, part_id}';
  end if;
  if exists (
       with m as (select (e->>'suggestion_id')::uuid as sid, (e->>'part_id')::uuid as pid
                    from jsonb_array_elements(p_map) e)
       select 1 from m
        where not exists (select 1 from public.part_suggestions s
                           where s.id = m.sid and s.user_id = p_dest
                             and s.status = 'open' and s.existing_part_id is null)
           or not exists (select 1 from public.parts p where p.id = m.pid and p.user_id = p_dest))
     or (select count(*) <> count(distinct e->>'suggestion_id') from jsonb_array_elements(p_map) e)
  then
    raise exception 'claim_fold_map_invalid'
      using errcode = 'P0001',
            detail = 'the map does not pair the account''s open suggestions with its parts';
  end if;

  update public.part_suggestions s
     set existing_part_id = (x.e->>'part_id')::uuid
    from jsonb_array_elements(p_map) x(e)
   where s.id = (x.e->>'suggestion_id')::uuid;
end;
$$;

revoke all on function private.claim_assert_fold_map(jsonb, regclass, uuid, uuid, boolean)
  from public, anon, authenticated, service_role;
revoke all on function private.claim_part_fold_map(uuid, uuid)
  from public, anon, authenticated, service_role;
revoke all on function private.claim_fold_parts(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function private.claim_person_fold_map(uuid, uuid)
  from public, anon, authenticated, service_role;
revoke all on function private.claim_fold_persons(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function private.claim_suggestion_refill_map(uuid)
  from public, anon, authenticated, service_role;
revoke all on function private.claim_refill_suggestions(uuid, jsonb)
  from public, anon, authenticated, service_role;

-- Cuts the region from p_start through the first p_end after it, and puts p_with in its place.
-- p_start must occur exactly once.
create function pg_temp.goo1132_splice(p_def text, p_start text, p_end text, p_with text)
returns text
language plpgsql
as $$
declare
  v_i integer;
  v_j integer;
begin
  if (length(p_def) - length(replace(p_def, p_start, ''))) / length(p_start) <> 1 then
    raise exception 'GOO-1132: claim_anonymous_data(uuid) does not hold this region exactly once: %',
      left(p_start, 60);
  end if;
  v_i := position(p_start in p_def);
  v_j := position(p_end in substr(p_def, v_i));
  if v_j = 0 then
    raise exception 'GOO-1132: claim_anonymous_data(uuid) region has no end: %', left(p_end, 60);
  end if;
  return substr(p_def, 1, v_i - 1) || p_with || substr(p_def, v_i + v_j - 1 + length(p_end));
end;
$$;

do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
begin
  if position('private.claim_fold_parts(' in v_def) > 0 then
    return;
  end if;
  -- The loop variable moved with the snapshot rewrite.
  v_def := pg_temp.goo1132_splice(v_def,
    E'  -- One merge-history row at a time while its snapshot is rewritten below.',
    E'  v_hist   record;\n', '');
  v_def := pg_temp.goo1132_splice(v_def,
    E'  create temporary table _part_fold on commit drop as\n',
    E'  delete from public.parts\n   where id in (select anon_id from _part_fold);\n',
    E'  -- GOO-1132: the map is built here by today''s rules and applied by the private fold.\n'
    || E'  perform private.claim_fold_parts(v_anon, v_uid, private.claim_part_fold_map(v_anon, v_uid));\n');
  v_def := pg_temp.goo1132_splice(v_def,
    E'  create temporary table _person_fold on commit drop as\n',
    E'  delete from public.persons\n   where id in (select anon_id from _person_fold);\n',
    E'  -- GOO-1132: as the part fold above.\n'
    || E'  perform private.claim_fold_persons(v_anon, v_uid, private.claim_person_fold_map(v_anon, v_uid));\n');
  -- The duplicate-link cleanup moved into each fold.
  v_def := pg_temp.goo1132_splice(v_def,
    E'  -- Repointing can leave the same part/person attached to one entry twice.',
    E'       from public.entry_persons\n        where user_id in (v_uid, v_anon)\n     ) d where d.rn > 1\n   );\n\n',
    '');
  v_def := pg_temp.goo1132_splice(v_def,
    E'  update public.part_suggestions s\n     set existing_part_id = (\n',
    E'   where s.user_id = v_uid and s.status = ''open'' and s.existing_part_id is null;\n',
    E'  perform private.claim_refill_suggestions(v_uid, private.claim_suggestion_refill_map(v_uid));\n');
  execute v_def;
end $$;

drop function pg_temp.goo1132_splice(text, text, text, text);

reset statement_timeout;
reset lock_timeout;
