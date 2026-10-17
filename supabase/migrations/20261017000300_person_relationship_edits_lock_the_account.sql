-- GOO-1140 — the apply mode's class-holder decision holds through the write (GOO-1031 follow-up).
--
-- WHY
--   In apply mode (PERSON_RECONCILE_MODE=apply) the worker decides on the roster it reads under the
--   account lock. One branch of that decision depends on rows it does not act on: a relationship
--   word split off its guard source ("Stepmother" off Mom) goes to the ONE person holding the
--   incoming class (Robin, the user's stepmother), and the guard prompt is skipped because the two
--   are already two people. reconcile_person_sealed re-checked Robin's updated_at and Robin's class,
--   not that Robin is still the only holder.
--
--   update_person_relationship was the one writer of persons that took no account lock (GOO-1121's
--   exception in persons_writers_account_lock_test.sql). The user labelling a third person
--   stepmother between the worker's roster read and its write changes neither checked row, so the
--   mention still attached to Robin and the prompt stayed suppressed while the class was ambiguous.
--   reconcile_person (v1) counts the holders and then locks one, with the same gap.
--
-- WHAT THIS DOES
--   1. update_person_relationship takes lock_account_for_write before its UPDATE, as rename_person
--      and every other persons writer the app reaches do. A relationship edit now waits for a
--      worker write in progress and lands before or after it, never between its roster read and
--      its write. The guarantee covers v1 as well as apply mode, and every roster-wide rule the
--      decision may add later. persons_writers_account_lock_test.sql drops the exception.
--   2. reconcile_person_sealed also refuses a class hit unless the target is still the only holder
--      on the stored rows (status stale_probe, nothing written), the count reconcile_person makes.
--      The worker re-reads the roster and decides again: with two holders it splits to the derived
--      row and the guard prompt is asked.
--      The check reads the stored plaintext relationship, as the class check beside it already
--      does; both move to the worker's blind-indexed class at step 15 (GOO-1036).
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   No signature changes. The app's RPC keeps its arguments, result and errors. It can only wait
--   while a worker transaction holds the account, as rename_person and delete_person already do.
--   reconcile_person_sealed is called only in apply mode, which is off by default; the extra
--   refusal is a status the deployed worker already handles (one re-read, then v1).
--   Order: merge (auto-applies), no worker deploy needed.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. update_person_relationship takes the account lock ---------------------------------------------
-- Restated from the live body (pg_get_functiondef), with the lock added after the auth check.
create or replace function public.update_person_relationship(p_person_id uuid, p_relationship text)
 returns table(id uuid, relationship text, relationship_set_by text)
 language plpgsql
 security definer
 set search_path to 'public', 'pgmq', 'extensions'
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  -- Bounded before trim like rename_person: names and relationships are short,
  -- and a hostile multi-MB string should not burn CPU.
  v_rel text := nullif(btrim(left(coalesce(p_relationship, ''), 200)), '');
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- GOO-1140: serialize with the worker's person writes. Its apply mode decides on the whole
  -- roster (the one holder of a relationship class), so an edit to any row may not land between
  -- its roster read and its write.
  perform public.lock_account_for_write(v_uid);

  -- One atomic UPDATE ... RETURNING: a separate existence check would race a
  -- concurrent delete and let the function return zero rows without raising
  -- (review catch on #141). NOT FOUND covers both not-mine and just-deleted,
  -- without leaking which. Set: the user owns the field. Clear: back to model
  -- control — corrections are overrides, not freezes.
  return query
    update public.persons p
       set relationship        = v_rel,
           relationship_set_by = case when v_rel is null then 'model' else 'user' end,
           updated_at          = now()
     where p.id = p_person_id and p.user_id = v_uid
    returning p.id, p.relationship, p.relationship_set_by;

  if not found then
    raise exception 'person_not_found' using errcode = 'P0002';
  end if;
end;
$function$;

-- 2. reconcile_person_sealed: a class hit needs the target to be the one holder -------------------
-- An anchored splice of the live body (pg_get_functiondef), so the rest of the function stays
-- exactly as GOO-1031 PR2 wrote it. Raises unless the anchor occurs exactly once; a re-run finds the
-- splice already there and does nothing. CREATE OR REPLACE keeps the grants (service_role only).
do $$
declare
  v_def text := pg_get_functiondef(
    'public.reconcile_person_sealed(uuid, uuid, text, public.mention_kind, text, numeric, numeric, numeric, text, text[], uuid, timestamptz, boolean, uuid, timestamptz, text, boolean, bytea[], bytea[], integer, bytea, bytea, bytea, bytea, bytea, bytea)'::regprocedure);
  v_anchor constant text :=
       E'                          then v_mention_is_rel\n'
    || E'                               and (public.relationship_class(v_target.relationship) = public.relationship_class(v_rel)\n'
    || E'                                    or (v_target.relationship is null\n'
    || E'                                        and public.relationship_class(v_target.name) = public.relationship_class(v_rel)))\n';
  v_splice constant text := v_anchor
    || E'                               -- GOO-1140: and still the one holder, as reconcile_person counts.\n'
    || E'                               and not exists (\n'
    || E'                                 select 1 from public.persons o\n'
    || E'                                  where o.user_id = p_user_id and o.kind = ''person''\n'
    || E'                                    and o.id <> v_from.id and o.id <> v_target.id\n'
    || E'                                    and (public.relationship_class(o.relationship) = public.relationship_class(v_rel)\n'
    || E'                                         or (o.relationship is null\n'
    || E'                                             and public.relationship_class(o.name) = public.relationship_class(v_rel))))\n';
begin
  if position('GOO-1140: and still the one holder' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'reconcile_person_sealed: the class-hit anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;
