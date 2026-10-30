-- SIM-248 — claim_anonymous_data merges Simple Rituals' rows into the destination instead of
-- leaving them to the source's deletion.
--
-- WHY
--   Since GOO-848 the claim has left app_simplerituals out (claim_covers_every_account_fk_test's
--   _excluded list): Simple Rituals merged an account switch on the client (accountMerge.ts) and
--   never called the claim. That exclusion held only while Simple Rituals runs on Firebase in
--   release builds. Before it runs on Supabase, a claim must carry the rows rather than let the
--   source's delete cascade them away. rituals (user_id, id) and completions (user_id, date_id,
--   time_of_day) have composite primary keys, so a plain re-own hits 23505 whenever the
--   destination already holds the row. Each table is merged instead.
--
-- WHAT THIS DOES (Nick, 2026-10-24 and 2026-10-30, on SIM-248)
--   1. rituals: the destination wins an id clash, as the client merge (mergeAccountData.ts) does.
--      The source's other rituals move after the destination's last position in their
--      time_of_day, in their own order.
--   2. completions: on a shared (date_id, time_of_day) the destination's row keeps its
--      completed_ids, in order, with the source's new ids appended, deduped. When that changes the
--      destination's ids, updated_at moves to greatest(both, clock_timestamp()), so a device's
--      compare-and-swap on updated_at (writes.ts applyCompletionChangeSupabase) fails on a read
--      from before the claim; otherwise it is the later of the two. The source's other rows move
--      as they are. The source's rows are locked first and the merge is one INSERT ... ON
--      CONFLICT, so neither a source write nor a destination insert racing the claim is lost.
--   3. profile: the destination's row stays; the source's moves only when the destination has none.
--   4. Then the source's remaining rows are deleted. The claim deletes the source account right
--      after, which would cascade them anyway; the delete makes the merge's end explicit.
--   An anchored splice before step 5 ("Consume the claim"), so the merge runs after every other
--   carry and before the source's deletion. No new function, grant or raise.
--
-- NOT HERE
--   The client-merge path (accountMerge.ts) keeps its residue under the anonymous uid. Stage 2
--   removes it with the existing pair, not a new RPC (Nick, 2026-10-30): the anonymous session
--   mints create_merge_claim() before the switch, and the destination redeems it with
--   delete_claimed_anonymous_accounts() once the merge lands. Both already admit a Simple Rituals
--   session (require_app 'all', 20261008000130). A token older than merge_claim_ttl() leaves the
--   source to the 12-month orphaned-anonymous sweep (20261002000013, 20261007000021). The client
--   wiring is a separate bead.
--
-- SAFE BEFORE ANY CLIENT CHANGES
--   No release build writes app_simplerituals (apps/simplerituals/src/backend/flags.ts turns
--   Supabase off when NODE_ENV is production; eas.json production sets
--   EXPO_PUBLIC_USE_SUPABASE=false), the schema is not exposed through PostgREST, and production
--   holds 0 rows (2026-10-24). On today's data the new statements match nothing.
--
-- Safe to re-run: the splice returns when its statements are already there.
set lock_timeout = '5s';
set statement_timeout = '60s';

do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_anchor constant text :=
       E'  -- ---------------------------------------------------------------------------\n'
    || E'  -- 5. Consume the claim, then remove the now-empty anonymous account.\n';
  -- The shared window's ids: the destination's in order, then the source's new ones, deduped.
  v_union constant text :=
       E'array(select u.id from (select distinct on (e.id) e.id, e.ord\n'
    || E'                                from unnest(d.completed_ids || excluded.completed_ids)\n'
    || E'                                     with ordinality as e(id, ord)\n'
    || E'                               order by e.id, e.ord) u\n'
    || E'                        order by u.ord)';
  v_splice constant text :=
       E'  -- SIM-248: Simple Rituals. Composite keys, so each table is merged rather than re-owned.\n'
    || E'  -- rituals: the destination wins an id clash; the source''s others go after the\n'
    || E'  -- destination''s last position in their time_of_day, in their own order.\n'
    || E'  update app_simplerituals.rituals s\n'
    || E'     set user_id = v_uid,\n'
    || E'         position = coalesce((select max(d.position) from app_simplerituals.rituals d\n'
    || E'                               where d.user_id = v_uid and d.time_of_day = s.time_of_day), -1)\n'
    || E'                    + o.rn\n'
    || E'    from (select r.id,\n'
    || E'                 row_number() over (partition by r.time_of_day\n'
    || E'                                    order by r.position, r.created_at, r.id) as rn\n'
    || E'            from app_simplerituals.rituals r\n'
    || E'           where r.user_id = v_anon\n'
    || E'             and not exists (select 1 from app_simplerituals.rituals d\n'
    || E'                              where d.user_id = v_uid and d.id = r.id)) o\n'
    || E'   where s.user_id = v_anon and s.id = o.id;\n'
    || E'  -- completions: lock the source''s windows first, so a write from its session waits for the\n'
    || E'  -- merge instead of landing after the read and going with the cleanup.\n'
    || E'  perform 1 from app_simplerituals.completions where user_id = v_anon for update;\n'
    || E'  -- One statement, so a destination insert racing the claim is merged, not skipped: ON CONFLICT\n'
    || E'  -- waits for it. A shared window keeps the destination''s ids first, then the source''s new ones,\n'
    || E'  -- deduped. When that changes the destination''s ids, updated_at moves past now, so a device''s\n'
    || E'  -- compare-and-swap on a read from before the claim fails; otherwise it is the later of the two.\n'
    || E'  insert into app_simplerituals.completions as d\n'
    || E'         (user_id, date_id, time_of_day, completed_ids, updated_at)\n'
    || E'  select v_uid, s.date_id, s.time_of_day, s.completed_ids, s.updated_at\n'
    || E'    from app_simplerituals.completions s\n'
    || E'   where s.user_id = v_anon\n'
    || E'  on conflict (user_id, date_id, time_of_day) do update\n'
    || E'     set completed_ids = ' || v_union || E',\n'
    || E'         updated_at = case when ' || v_union || E' = d.completed_ids\n'
    || E'                           then greatest(d.updated_at, excluded.updated_at)\n'
    || E'                           else greatest(d.updated_at, excluded.updated_at, clock_timestamp())\n'
    || E'                      end;\n'
    || E'  -- profile: the destination''s row stays; the source''s moves only when there is none.\n'
    || E'  update app_simplerituals.profile s set user_id = v_uid\n'
    || E'   where s.user_id = v_anon\n'
    || E'     and not exists (select 1 from app_simplerituals.profile d where d.user_id = v_uid);\n'
    || E'  -- What the merge did not carry goes now, not with the account below.\n'
    || E'  delete from app_simplerituals.completions where user_id = v_anon;\n'
    || E'  delete from app_simplerituals.rituals where user_id = v_anon;\n'
    || E'  delete from app_simplerituals.profile where user_id = v_anon;\n'
    || E'\n'
    || v_anchor;
begin
  if position('update app_simplerituals.rituals s' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'claim_anonymous_data: the step 5 anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

reset lock_timeout;
reset statement_timeout;
