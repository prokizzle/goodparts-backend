-- GOO-829: the account claim carries withdrawals of consent, and stops failing on a shared
-- BecomingOne meditation session.
--
-- processing_withdrawals (20260920000020) cascades from auth.users and claim_anonymous_data never
-- re-owned it, so the delete of the anonymous user at the end of a claim erased that account's
-- withdrawals. A person who withdrew collection or optional sharing before signing in was opted
-- back in by signing in: every gate (the admit RPCs, the worker's collectionGate, the connector's
-- active_processing_withdrawals) reads row existence for the destination uid, and the destination
-- had no row. claim_covers_every_account_fk_test.sql had excluded the column pending this issue.
-- Latent: no claim has ever been consumed in production. Two additions:
--   * in step 4, after rate_limits: the stricter record wins. Every withdrawal the anonymous
--     account recorded, both scopes, active and reinstated, is carried to the destination. Where
--     both accounts hold an active episode of the same scope, the destination's row keeps the
--     EARLIER requested_at (the moment withdrawal took force) with that request's requested_by
--     and note. No statement sets reinstated_at or moves requested_at later, so a claim cannot
--     lift, weaken or postpone a withdrawal on either side. An active anonymous episode the
--     destination lacks is re-created under a NEW id rather than re-owned in place, so a worker
--     confirming pass that listed it before the claim cannot find it again under the wrong
--     account's lock. effective_at and unerased_vendor_copies are then cleared on EVERY active
--     destination episode, carried or its own, because the drain's verification was measured
--     per account and covers neither the destination's own work nor the work this claim moves
--     onto it; the next confirming pass re-measures the merged account.
--   * in step 3: meditation_sessions is unique (user_id, client_session_id), like the
--     meditation_meditation_sessions copy GOO-827 handled. The anonymous duplicate of a session the
--     destination already holds is dropped before the re-own, so the claim no longer fails 23505.
--
-- claim_anonymous_data is restated in full from its newest definition,
-- 20260930000005_claim_carries_meditation_history.sql (no later migration restates it), copied from
-- that file with only the GOO-829 lines added. On a local stack with every earlier migration
-- applied, pg_get_functiondef before this migration (md5 26574b12bfd64bebd53e71a6d38cc0ea) and
-- after it (md5 081653fbfd7c74adb29434e79dfdb692) differ by added lines only, exactly these.
-- CREATE OR REPLACE keeps its owner, SECURITY DEFINER, search_path and grants. No data is
-- rewritten by this migration, and it re-runs cleanly.

set lock_timeout = '5s';
set statement_timeout = '30s';

CREATE OR REPLACE FUNCTION public.claim_anonymous_data(p_token uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'auth', 'pgmq', 'extensions'
 SET statement_timeout TO '60s'
AS $function$
declare
  v_uid  uuid := auth.uid();
  v_anon uuid;
  v_seeded integer;
  -- Destination for the queue re-send counts. plpgsql rejects a bare SELECT and PERFORM
  -- cannot take a leading WITH, so each statement needs somewhere to put its count; the
  -- values themselves are not used.
  v_moved  integer;
  -- One merge-history row at a time while its snapshot is rewritten below. A loop rather
  -- than one set statement because the rewrite reads _part_fold per nested element, and
  -- the volume is one anonymous account's merges.
  v_hist   record;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);

  -- Lock the claim so two concurrent redemptions cannot both pass the checks.
  select anon_user_id into v_anon
    from public.account_merge_claims
   where token = p_token
     and consumed_at is null
     -- A claim whose anonymous account is already gone (erased by
     -- delete_claimed_anonymous_accounts, or deleted any other way) keeps its row since
     -- GOO-545, with anon_user_id set null. It is exactly as unredeemable as the row that
     -- used to cascade away, and has to keep answering claim_not_found rather than falling
     -- through to not_anonymous, which the client reads differently.
     and anon_user_id is not null
     and created_at > now() - public.merge_claim_ttl()
     for update;

  if not found then
    raise exception 'claim_not_found' using errcode = 'P0002';
  end if;

  if v_anon = v_uid then
    -- The linkIdentity path already handled this: same uid, nothing to move.
    raise exception 'cannot_claim_self' using errcode = 'P0001';
  end if;

  -- GOO-594: take the account lock BEFORE any re-own. A submit under the anonymous JWT either
  -- committed before this point, and is re-owned with everything else below, or it now waits for
  -- this transaction and finds the account gone.
  --
  -- BOTH accounts, not just the anonymous one (review catch on #482). The fold below now
  -- WRITES the destination's parts rows -- aliases and correction ownership -- and every
  -- other writer of those rows (rename_part, merge_parts, set_part_overrides, undo_merge,
  -- reconcile_part) serializes on lock_account_for_write(v_uid). Holding only the source
  -- lock left the merge racing them, last writer winning, which loses exactly the aliases
  -- and user-owned fields this carry exists to preserve.
  --
  -- Ordered by uuid rather than source-then-destination. Two claims running in opposite
  -- directions (A signing in to B while B signs in to A) would otherwise take the two
  -- locks in opposite orders and deadlock; a total order over the pair removes that by
  -- construction rather than by arguing the case cannot arise.
  if v_anon < v_uid then
    perform public.lock_account_for_write(v_anon);
    perform public.lock_account_for_write(v_uid);
  else
    perform public.lock_account_for_write(v_uid);
    perform public.lock_account_for_write(v_anon);
  end if;
  -- The fold below is an authoritative correction write, so it opts out of
  -- parts_preserve_user_corrections for this transaction -- without this the trigger
  -- preserves the TARGET's (empty) name_aliases and the anonymous spellings are dropped
  -- on the floor, which is the very loss this replacement exists to stop. Measured: the
  -- first version of this function left the surviving row's aliases '{}'.
  perform set_config('app.part_corrections', 'rpc', true);

  -- Re-check anonymity at REDEEM time, not just at mint. A session can link an
  -- identity between the two — that is the whole neighbouring flow — and the claim
  -- would otherwise still be live against an account that has since become somebody's
  -- permanent one, which this function ends by deleting.
  if not exists (
    select 1 from auth.users u where u.id = v_anon and u.is_anonymous
  ) then
    raise exception 'not_anonymous' using errcode = 'P0001';
  end if;

  -- ---------------------------------------------------------------------------
  -- 1. Fold parts that exist in BOTH accounts.
  --
  -- Folding must happen BEFORE the ownership rewrite below. `parts` is
  -- unique (user_id, canonical_name), so simply re-owning the anonymous rows would
  -- violate that constraint the moment two accounts share a part name — which for
  -- IFS parts ("The Critic") is the common case, not the edge one.
  --
  -- The target's part wins its identity, per the product decision: a returning user
  -- has curated and possibly renamed theirs, and the incoming detection should not
  -- overwrite that.
  -- ---------------------------------------------------------------------------
  -- Matched on the canonical name OR on either side's aliases (GOO-661). A part the
  -- user renamed before signing in canonicalizes to its NEW name, so a canonical-only
  -- join missed the target it belongs to and the re-own below kept it as a second row
  -- under the old identity -- the duplicate the alias redirect exists to prevent.
  -- `distinct on (a.id)` because a target can match by canonical and by alias at once;
  -- canonical wins, which is the same precedence reconcile_part uses.
  create temporary table _part_fold on commit drop as
    select distinct on (a.id) a.id as anon_id, t.id as target_id
      from public.parts a
      join public.parts t
        on t.user_id = v_uid
       and (t.canonical_name = a.canonical_name
            or exists (select 1 from unnest(t.name_aliases) x
                        where public.canonicalize_part_name(x) = a.canonical_name)
            or exists (select 1 from unnest(a.name_aliases) x
                        where public.canonicalize_part_name(x) = t.canonical_name))
     where a.user_id = v_anon
     order by a.id, (t.canonical_name = a.canonical_name) desc, t.created_at, t.id;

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
  select v_uid, f.target_id, c.status, c.granted_at, c.revoked_at, c.updated_at
    from public.part_depth_consents c
    join _part_fold f on f.anon_id = c.part_id
   where c.user_id = v_anon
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
   where pr.user_id = v_anon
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
        where pr.user_id = v_anon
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
     and pr.user_id = v_anon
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
   where h.user_id = v_anon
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
  -- The method. This used to be `replace(snapshot::text, v_anon::text, v_uid::text)`,
  -- justified by the snapshot nesting record SETS as well as single records. That is a
  -- real difficulty, but a text substitution does not know the difference between an
  -- ownership field and a part description or an entry_parts quote -- a user who pasted
  -- their own uid into a note would have had that note silently rewritten, and the undo
  -- would restore the corrupted text. The structured rewrite below names the fields it
  -- changes; a key added later is left alone, which is the safe direction. Anything that
  -- needs rewriting in a future key has to be added here on purpose.
  for v_hist in
    select id, snapshot from public.part_merge_history where user_id = v_anon
  loop
    update public.part_merge_history
       set snapshot = jsonb_build_object(
             'primary', case when v_hist.snapshot ? 'primary' then
                 (v_hist.snapshot->'primary')
                 || jsonb_build_object('user_id', to_jsonb(v_uid))
                 || (select jsonb_build_object('id', to_jsonb(coalesce(f.target_id, pid)))
                       from (select nullif(v_hist.snapshot->'primary'->>'id','')::uuid as pid) k
                       left join _part_fold f on f.anon_id = k.pid)
               else '{}'::jsonb end,
             'secondary', case when v_hist.snapshot ? 'secondary' then
                 (v_hist.snapshot->'secondary')
                 || jsonb_build_object('user_id', to_jsonb(v_uid))
               else '{}'::jsonb end,
             -- The secondary is the row undo RE-CREATES, so its id is deliberately left
             -- alone: it names a part that no longer exists on either account, which is
             -- the point of restoring it.
             'entry_parts', coalesce((
               select jsonb_agg(
                        e
                        || jsonb_build_object('user_id', to_jsonb(v_uid))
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
                        || jsonb_build_object('user_id', to_jsonb(v_uid))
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
             (array_agg(a.description order by (a.description_set_by = 'user') desc,
                                               a.created_at, a.id))[1] as description
        from _part_fold f
        join public.parts a on a.id = f.anon_id
       group by f.target_id
    ) agg
   where t.id = agg.target_id;

  -- A folded part is now represented by the target's row.
  -- entries.subject_id names a part for a reflection on one (subject_kind 'part'). It is
  -- deliberately not a foreign key (GOO-375), so nothing repoints it the way entry_parts is
  -- repointed above, and a folded subject would go on naming the row deleted below
  -- (GOO-546). Only the anonymous account's entries can name an anonymous part.
  update public.entries e
     set subject_id = f.target_id
    from _part_fold f
   where e.user_id = v_anon
     and e.subject_kind = 'part'
     and e.subject_id = f.anon_id;

  delete from public.parts
   where id in (select anon_id from _part_fold);

  -- ---------------------------------------------------------------------------
  -- 2. Fold persons — same reasoning, but against the kind-scoped key
  --    (user_id, canonical_name, kind): only a same-kind namesake folds.
  --    A cross-kind pair coexists legally after the re-own below (GOO-460).
  -- ---------------------------------------------------------------------------
  create temporary table _person_fold on commit drop as
    select a.id as anon_id, t.id as target_id
      from public.persons a
      join public.persons t
        on t.user_id = v_uid
       and t.canonical_name = a.canonical_name
       and t.kind = a.kind
     where a.user_id = v_anon;

  update public.entry_persons ep
     set person_id = f.target_id
    from _person_fold f
   where ep.person_id = f.anon_id;

  -- Same as the part fold above, for a reflection on a mention (subject_kind 'mention').
  update public.entries e
     set subject_id = f.target_id
    from _person_fold f
   where e.user_id = v_anon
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
  delete from public.entry_parts
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, part_id order by created_at, id) as rn
         from public.entry_parts
        where user_id in (v_uid, v_anon)
     ) d where d.rn > 1
   );

  delete from public.entry_persons
   where id in (
     select id from (
       select id, row_number() over (partition by entry_id, person_id order by created_at, id) as rn
         from public.entry_persons
        where user_id in (v_uid, v_anon)
     ) d where d.rn > 1
   );

  -- part_relationships is unique (user_id, source, target), so a relationship the
  -- target already has must be dropped before the rewrite rather than after.
  delete from public.part_relationships a
   where a.user_id = v_anon
     and exists (
       select 1 from public.part_relationships t
        where t.user_id = v_uid
          and t.source_part_id = a.source_part_id
          and t.target_part_id = a.target_part_id
     );

  -- ---------------------------------------------------------------------------
  -- 3. Re-own everything that is merely scoped by user_id.
  -- ---------------------------------------------------------------------------
  update public.entries              set user_id = v_uid where user_id = v_anon;
  -- GOO-620: the batches the anonymous account's imported entries point at. entries.import_id is
  -- NO ACTION, so leaving them here makes the delete of the anonymous user below fail with 23503.
  -- A replay key the destination already used is dropped first: (user_id, client_key) is unique,
  -- and a key means something only to the account that sent it. No cap handling: the destination
  -- may now hold two imports, and import_entries refuses any further one.
  update public.entry_imports a
     set client_key = null
   where a.user_id = v_anon
     and a.client_key is not null
     and exists (select 1 from public.entry_imports t
                  where t.user_id = v_uid and t.client_key = a.client_key);
  update public.entry_imports        set user_id = v_uid where user_id = v_anon;
  update public.entry_parts          set user_id = v_uid where user_id = v_anon;
  update public.entry_persons        set user_id = v_uid where user_id = v_anon;
  update public.insight_entries      set user_id = v_uid where user_id = v_anon;
  update public.insights             set user_id = v_uid where user_id = v_anon;
  update public.llm_calls            set user_id = v_uid where user_id = v_anon;
  -- GOO-829: meditation_sessions is unique (user_id, client_session_id), the client's idempotency
  -- key, exactly as its Meditation copy below is. The plain re-own failed the whole claim on 23505
  -- whenever both accounts held the same session. A session the destination already holds under
  -- the same key is the same session, so the anonymous copy is dropped first, as the client's
  -- upsert (ignoreDuplicates) would have, and the destination's row stands.
  delete from public.meditation_sessions a
   where a.user_id = v_anon
     and exists (select 1 from public.meditation_sessions t
                  where t.user_id = v_uid and t.client_session_id = a.client_session_id);
  update public.meditation_sessions  set user_id = v_uid where user_id = v_anon;
  update public.part_merge_history   set user_id = v_uid where user_id = v_anon;
  update public.part_relationships   set user_id = v_uid where user_id = v_anon;
  update public.part_visits          set user_id = v_uid where user_id = v_anon;
  -- GOO-785: part suggestions, their batches and the batch ledger. All three cascade from
  -- auth.users, so a table missed here would be deleted with the anonymous account below: an
  -- import made during onboarding would lose its suggestions at sign-in. Keys are per run
  -- (unique(run_id, canonical_name), primary key (run_id, entry_id), unique(import_id)), so
  -- re-owning cannot collide. Part ids were remapped through _part_fold in step 1.
  update public.part_suggestion_runs        set user_id = v_uid where user_id = v_anon;
  update public.part_suggestion_run_entries set user_id = v_uid where user_id = v_anon;
  update public.part_suggestions            set user_id = v_uid where user_id = v_anon;
  -- GOO-745: a part that moved whole keeps its consent. Folded parts' rows went with their parts.
  update public.part_depth_consents  set user_id = v_uid where user_id = v_anon;
  update public.parts                set user_id = v_uid where user_id = v_anon;
  -- GOO-785: an open suggestion written while anonymous says "new part" (existing_part_id null)
  -- when the anonymous account had no part of that name. The destination may have one, and
  -- confirm_part_suggestion would fold into it, so the hint is filled in here. The match uses
  -- reconcile_part's precedence (canonical name, then alias, oldest first), as the worker's
  -- matchExistingPart does. Runs after the parts re-own above, so every candidate is v_uid's.
  update public.part_suggestions s
     set existing_part_id = (
           select p.id from public.parts p
            where p.user_id = v_uid
              and (p.canonical_name = s.canonical_name or exists (
                    select 1 from unnest(p.name_aliases) a
                     where public.canonicalize_part_name(a) = s.canonical_name))
            order by (p.canonical_name = s.canonical_name) desc, p.created_at, p.id
            limit 1)
   where s.user_id = v_uid and s.status = 'open' and s.existing_part_id is null;
  -- The device tokens (GOO-546). Both are keyed on the token alone, so re-owning cannot
  -- collide. Left behind, the delete at the end cascades them away: push recovers on the
  -- next foreground registration, but a Lock Screen Live Activity already running loses the
  -- only token the worker updates it through, and nothing re-mints one mid-activity.
  update public.push_tokens          set user_id = v_uid where user_id = v_anon;
  update public.live_activity_tokens set user_id = v_uid where user_id = v_anon;
  update public.persons              set user_id = v_uid where user_id = v_anon;
  update public.pipeline_jobs        set user_id = v_uid where user_id = v_anon;
  update public.prompts              set user_id = v_uid where user_id = v_anon;
  update public.rc_webhook_events    set user_id = v_uid where user_id = v_anon;
  update public.reflections          set user_id = v_uid where user_id = v_anon;
  -- GOO-827: Meditation Awareness history (20260913000002). Both tables cascade from auth.users, so
  -- left here they were deleted with the anonymous account below. meditation_meditation_sessions is
  -- unique (user_id, client_session_id), the client's idempotency key: a session the destination
  -- already holds under the same key is the same session, so the anonymous copy is dropped first,
  -- as the client's upsert (ignoreDuplicates) would have, rather than failing the claim on 23505.
  delete from public.meditation_meditation_sessions a
   where a.user_id = v_anon
     and exists (select 1 from public.meditation_meditation_sessions t
                  where t.user_id = v_uid and t.client_session_id = a.client_session_id);
  update public.meditation_meditation_sessions set user_id = v_uid where user_id = v_anon;
  update public.meditation_reflections         set user_id = v_uid where user_id = v_anon;
  -- parts_knowledge_base allows a NULL user_id for the shared corpus; only the
  -- anonymous account's own rows move.
  update public.parts_knowledge_base set user_id = v_uid where user_id = v_anon;

  -- ---------------------------------------------------------------------------
  -- 4. One-row-per-user tables: the EXISTING account wins, EXCEPT the counters.
  --
  -- forecasts, memory and profiles are derived from entries and will regenerate, so
  -- the target's rows stand and the anonymous ones are dropped.
  --
  -- rate_limits is different, and dropping its rows was a quota bypass (GOO-659).
  -- The old reasoning here -- that inheriting the anonymous counter would hand the
  -- user a fresh quota -- had it backwards for a counter: both uids are the same
  -- human on the same day, so DELETING the anonymous row is what granted the fresh
  -- allowance. Spend five re-runs anonymously, claim, and every one was forgiven
  -- while the target's own counter stood.
  --
  -- Taking the account lock does not fix this and must not be read as fixing it: the
  -- lock only ORDERS a retry against a claim, and a retry that commits FIRST still
  -- had its consumption erased. The state has to be carried, not merely sequenced.
  -- The counts are summed for the same day_key, which is the honest answer to "how
  -- many did this person use today". A stale day_key on either side contributes
  -- nothing -- it belongs to a day that has already rolled over.
  -- ---------------------------------------------------------------------------
  delete from public.forecasts   where user_id = v_anon;
  delete from public.memory      where user_id = v_anon;

  -- GOO-765: hold the anonymous account from here to its delete below. The RevenueCat webhook
  -- writes profiles without the account lock (worker/src/db.ts upsertSubscription), so without
  -- this an event for the anonymous account could commit after the carry below read the row and
  -- before the delete, and be deleted with it. The profiles row lock holds an event that updates
  -- an existing row. The auth.users row lock holds one that inserts the account's first row: the
  -- insert's foreign-key check takes FOR KEY SHARE on the auth.users row, and only FOR UPDATE
  -- blocks that. It is taken first, so a first row already being inserted commits before the
  -- profiles lock looks for it. A held event waits for this transaction, then finds the account
  -- gone and fails on the foreign key, as any event for a deleted account does (GOO-764).
  perform 1 from auth.users where id = v_anon for update;
  perform 1 from public.profiles where user_id = v_anon for update;

  -- profiles: the target's row still wins for everything that describes the ACCOUNT
  -- (display name, notification settings). trial_entries_used is not that
  -- kind of field — it is a counter, and the same argument as rate_limits applies: both
  -- uids are one human, so discarding the anonymous count forgives every trial entry they
  -- wrote before signing in. Worse, those entries carry trial_counted_at, so they are
  -- marked charged while nobody was ever charged for them, and no later pass can find
  -- them. Carried across before the row goes.
  -- Upsert rather than update: a destination that has never submitted has no profiles row
  -- yet, and a plain UPDATE would match nothing and drop the count silently — the same
  -- failure in a quieter form.
  insert into public.profiles (user_id, trial_entries_used)
  select v_uid, a.trial_entries_used
    from public.profiles a
   where a.user_id = v_anon
  on conflict (user_id) do update
    set trial_entries_used = public.profiles.trial_entries_used + excluded.trial_entries_used,
        updated_at = now();

  -- GOO-765: the subscription follows the purchase. RevenueCat keeps a store subscription on
  -- the customer that bought it, which for a purchase made before signing in is the anonymous
  -- uid, so the webhook wrote it to the anonymous row and nothing will write it to the
  -- destination until RevenueCat moves the purchase there. Left behind, the destination keeps
  -- whatever it had, NULL for an account that never bought, and the trial gate refuses a paying
  -- user at the cap.
  --
  -- Carried only when the anonymous subscription is 'active' or 'inGracePeriod' with an expiry
  -- in the future, and the destination's is not live by the gate's own test (the same statuses,
  -- expiry null or in the future). A live destination is never touched, so the claim can only
  -- ever add an entitlement. A dead anonymous subscription is never carried: it cannot unlock
  -- anything, and its event time would only make the webhook refuse the destination's own
  -- events. Nor is one with no expiry, which is what a TRANSFER without expiration_at_ms
  -- writes: on the anonymous account its own EXPIRATION would end it, but once that account is
  -- deleted nothing can, and the destination would keep access for good. The coalesce is
  -- needed: a destination that never bought has a NULL status, the test on it is NULL, and
  -- `not NULL` would skip exactly the row this is for.
  --
  -- subscription_updated_at is the webhook's ordering key: upsertSubscription applies an event
  -- only if it is newer. The carry keeps the later of the two times, so the key never moves
  -- backwards and an event the destination already superseded cannot re-apply, while any event
  -- newer than both, a TRANSFER to this account included, still does.
  update public.profiles t
     set subscription_status     = a.subscription_status,
         subscription_expires_at = a.subscription_expires_at,
         subscription_updated_at = greatest(t.subscription_updated_at, a.subscription_updated_at)
    from public.profiles a
   where t.user_id = v_uid
     and a.user_id = v_anon
     and a.subscription_status in ('active', 'inGracePeriod')
     and a.subscription_expires_at > now()
     and not coalesce(t.subscription_status in ('active', 'inGracePeriod')
                      and (t.subscription_expires_at is null or t.subscription_expires_at > now()),
                      false);

  delete from public.profiles    where user_id = v_anon;

  insert into public.rate_limits (user_id, bucket, count, day_key, updated_at)
  select v_uid, a.bucket,
         case when a.day_key = current_date then a.count else 0 end,
         current_date, now()
    from public.rate_limits a
   where a.user_id = v_anon
  on conflict (user_id, bucket) do update
    set count = case when public.rate_limits.day_key = current_date
                     then public.rate_limits.count + excluded.count
                     else excluded.count end,
        day_key = current_date,
        updated_at = now();

  delete from public.rate_limits where user_id = v_anon;

  -- GOO-829: withdrawals of consent follow the claim, and the stricter record wins. Before this
  -- the anonymous account's processing_withdrawals rows cascaded away with the delete below, so
  -- a person who withdrew collection or optional sharing before signing in was silently opted
  -- back in by signing in. A claim must never lift, weaken or postpone a withdrawal on either
  -- side, so every row the anonymous account recorded is carried, in five statements whose
  -- order is what keeps the partial unique index (user_id, scope) where reinstated_at is null
  -- satisfied:
  --
  --   a. Both accounts hold an ACTIVE episode of the same scope: the destination's row (and its
  --      id, which a drain may be holding) absorbs the anonymous one. requested_at -- the moment
  --      the withdrawal took force, and the receipt GOO-668's clock counts from -- is the EARLIER
  --      of the two, with requested_by and note taken from that earlier request so the row's
  --      evidence describes the request it dates from (the other note fills a gap, as the
  --      operator path does). Moving requested_at earlier only makes both check constraints more
  --      true.
  --   b. Every other ACTIVE anonymous episode is re-created on the destination as a NEW row, with
  --      the same requested_at, requested_by and note. A new row rather than a user_id rewrite,
  --      because the id is what the worker's confirming pass keys an episode by: it lists
  --      (id, user_id) outside any lock, then takes lock_account_for_write(user_id) and re-reads
  --      the episode by id alone (worker/src/withdrawalGate.ts confirmOneCollectionWithdrawal).
  --      A row re-owned in place would be found by a pass that listed it before this claim, and
  --      measured and stamped under the deleted anonymous uid's lock rather than the
  --      destination's. A fresh id is invisible to that stale listing; the next pass lists it
  --      under its real owner. No foreign key references processing_withdrawals.id.
  --   c. The anonymous ACTIVE rows are removed: absorbed in a or re-created in b, and about to
  --      cascade anyway.
  --   d. Reinstated episodes are history (20260920000020 retains them as evidence): they move
  --      unchanged, and being outside the partial index they cannot collide. The confirming pass
  --      lists and re-reads only active episodes, so their ids are never acted on.
  --   e. Every ACTIVE destination episode, wherever it came from, has effective_at and
  --      unerased_vendor_copies cleared. Neither is part of the withdrawal: it is in force from
  --      requested_at and every gate reads row existence. effective_at is the verifying drain's
  --      claim that enforcement took hold for ONE account -- its queues, entries and vendor
  --      transcripts, measured by user_id. An anonymous stamp never examined the destination's
  --      own work, and a destination stamp -- including one on a scope the anonymous account
  --      never withdrew -- never examined the entries, failed transcripts and queued messages
  --      this claim has just moved onto it. After a claim no stamp is true of the merged account,
  --      and a kept one would go on asserting enforcement (and a residue count of zero) over work
  --      it never measured; the confirming pass returns at a stamped episode without re-counting.
  --      Clearing returns every active episode to processing_withdrawals_unenforced and the next
  --      pass measures the merged account. Cleared together because the residue count is
  --      meaningless without its stamp (processing_withdrawals_residue_needs_effective). Clearing
  --      only withdraws an assertion; the withdrawal itself is untouched.
  update public.processing_withdrawals t
     set requested_at = least(t.requested_at, a.requested_at),
         requested_by = case when a.requested_at < t.requested_at
                             then a.requested_by else t.requested_by end,
         note = case when a.requested_at < t.requested_at
                     then coalesce(a.note, t.note) else coalesce(t.note, a.note) end
    from public.processing_withdrawals a
   where t.user_id = v_uid
     and t.reinstated_at is null
     and a.user_id = v_anon
     and a.reinstated_at is null
     and a.scope = t.scope;
  insert into public.processing_withdrawals (user_id, scope, requested_at, requested_by, note)
  select v_uid, a.scope, a.requested_at, a.requested_by, a.note
    from public.processing_withdrawals a
   where a.user_id = v_anon
     and a.reinstated_at is null
     and not exists (select 1 from public.processing_withdrawals t
                      where t.user_id = v_uid and t.scope = a.scope and t.reinstated_at is null);
  delete from public.processing_withdrawals
   where user_id = v_anon
     and reinstated_at is null;
  update public.processing_withdrawals set user_id = v_uid where user_id = v_anon;
  update public.processing_withdrawals
     set effective_at = null,
         unerased_vendor_copies = null
   where user_id = v_uid
     and reinstated_at is null
     and (effective_at is not null or unerased_vendor_copies is not null);

  -- Queued pipeline messages still name the anonymous uid, and this transaction is about
  -- to delete it. The entry rows moved in step 3; their queued work has to move with them.
  --
  -- The worker no longer BILLS the payload uid -- processEntry resolves the owner from the
  -- entry row before building the stage context and re-reads it before the post-completion
  -- effects -- so this rewrite is no longer what keeps trial accounting and cost telemetry
  -- honest. It still matters for the consumers that have no entry row to fall back on:
  --
  --   * grouping. worker.ts groups a batch by the CURRENT owner, but falls back to the
  --     payload uid when that lookup fails, and a stale payload then lets a re-owned
  --     message run alongside the destination's own work on the shared per-user rows.
  --   * the poison guard, which compares the payload uid against the current owner to tell
  --     a re-owned entry from a genuinely stuck one.
  --   * q_seed_prompts, which is account-scoped and carries no entry_id at all, so nothing
  --     downstream can re-derive its owner. That one needs a replacement message rather
  --     than a rewrite -- see below.
  --
  -- A message pgmq.read has already LEASED is left alone (GOO-748). The worker holding it
  -- resolves the current owner from the entry row and hands the message over itself, in one
  -- transaction that archives its msg_id and sends the replacement (db.ts handOffMessage).
  -- This used to say the sweep "cannot reach" a leased message, but a DELETE ignores the
  -- visibility timeout, so it did: it deleted the leased row and re-sent it at the OLD
  -- generation. The worker's handoff then found its msg_id gone and reported retry on a
  -- message that no longer existed, and the replacement was refused by claimJob because the
  -- in-flight run had already advanced the generation, so nothing drove the entry until a
  -- recovery sweep. `vt <= clock_timestamp()` is exactly "not currently leased". A leased
  -- message whose worker dies becomes visible again later, still naming the anonymous uid,
  -- and the same handoff takes it then.
  --
  -- Every predicate below normalizes the payload first, because not all of these rows hold
  -- a jsonb OBJECT. The worker's enqueue sent `$1::jsonb` with a bound string, which makes
  -- the driver store a jsonb *string* -- a quoted document -- and `message->>'user_id'` on
  -- one of those returns NULL. So a plain predicate matched nothing for exactly the
  -- messages the worker enqueued, which is most of q_post_enrichment. db.ts now casts via
  -- text so new rows are objects, but rows already queued when this deploys are not, and
  -- they are precisely the ones a claim needs to carry. Normalizing here covers both, and
  -- writes the result back as an object so each row is fixed as it is claimed.
  -- DELETE AND RE-SEND, never an in-place rewrite. An UPDATE preserves read_ct, and a
  -- message that has accumulated deliveries near the ceiling then arrives carrying the
  -- DESTINATION uid: the worker's re-own check sees the payload and the entry row agree,
  -- takes the ordinary path, and the max-attempts guard fails and archives perfectly
  -- healthy claimed work. The re-own handoff cannot save it, because from the worker's
  -- side nothing was re-owned. A fresh message starts at read_ct 0, which is the same
  -- reason the handoff sends one rather than rewriting the leased row.
  with taken as (
    delete from pgmq.q_entry_pipeline
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
       and vt <= clock_timestamp()
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('entry_pipeline', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;

  with taken as (
    delete from pgmq.q_post_enrichment
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
       and vt <= clock_timestamp()
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('post_enrichment', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;

  with taken as (
    delete from pgmq.q_transcription
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
       and vt <= clock_timestamp()
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('transcription', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;
  -- seed_prompts needs a REPLACEMENT message, not a rewrite in place, and it is the one queue
  -- whose LEASED messages are still taken (GOO-748 kept this on purpose): the seed drain has
  -- no owner check and no handoff, so leaving a leased seed to its worker would seed the dead
  -- uid and never the destination.
  --
  -- The entry queues above are re-sent for the read_ct reason; this one has a second,
  -- independent reason. A seed message has no entry_id and nothing to re-read:
  -- drainSeedPrompts calls
  -- processSeed(m.userId, ...) straight from the payload it parsed at lease time, then
  -- archives unconditionally. Rewriting the row under a leased message therefore changes
  -- nothing the worker will look at, and that archive deletes the rewritten row -- so the
  -- prompts are generated under the dead uid and the destination never gets any.
  --
  -- Deleting and re-sending gives the destination a message with a NEW msg_id, which that
  -- archive cannot reach. It is also correct when nothing is leased: the original row is
  -- gone either way, so exactly one message survives and nobody is seeded twice. Every
  -- other field is carried over, since the payload holds the onboarding answers.
  -- Counted into a variable purely to give the statement a destination: plpgsql rejects a
  -- bare SELECT, and PERFORM cannot take a leading WITH. The count itself is not used.
  with taken as (
    delete from pgmq.q_seed_prompts
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('seed_prompts', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_seeded from resent;


  -- ---------------------------------------------------------------------------
  -- 5. Consume the claim, then remove the now-empty anonymous account.
  --
  -- Since GOO-545 the claim row SURVIVES a successful merge. anon_user_id is ON DELETE
  -- SET NULL, so deleting the anonymous user below leaves the row with consumed_at set
  -- and no anonymous uid. Before, the cascade removed it, and zero rows could mean either
  -- "never minted" or "always succeeded": there was no way to tell whether the merge path
  -- had ever run. A consumed row is now that record.
  --
  -- consumed_at is also still the guard: it makes the claim dead the moment this
  -- transaction commits, and it is what the double-redeem test observes.
  -- ---------------------------------------------------------------------------
  update public.account_merge_claims
     set consumed_at = now()
   where token = p_token;

  delete from auth.users where id = v_anon;
end;
$function$;

-- The security-definer privilege pair, repeated in every migration that redefines the function
-- (patterns/security-definer-rpc.md). CREATE OR REPLACE keeps the grants already in place; this
-- restates them so the migration does not depend on that.
revoke all     on function public.claim_anonymous_data(uuid) from public, anon;
grant  execute on function public.claim_anonymous_data(uuid) to authenticated;

reset lock_timeout;
reset statement_timeout;
