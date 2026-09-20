-- GOO-659: the account claim must carry consumed quota across, and move queued work with
-- the entries it belongs to.
--
-- Two holes the reanalysis cap made visible, both in claim_anonymous_data:
--
-- 1. rate_limits rows for the anonymous account were DELETED. Spend the day's allowance
--    anonymously, claim, and the consumption vanished while the target's own counter
--    stood -- a fresh allowance for the same human on the same day. Now summed.
-- 2. pgmq messages enqueued under the anonymous uid kept naming it after the claim. The
--    worker reads the uid from the payload and uses it for trial accounting and cost
--    telemetry, so that work was attributed to a uid the claim had just deleted.
--
-- Carried forward VERBATIM from 20260917000001 apart from those two sections -- that is
-- the newest definition and the one holding the GOO-594 account lock. Rebuilding from
-- the older 20260913000001 body silently dropped that lock; claim_submit_race_test
-- caught it. If you replace this function again, diff against the newest definition,
-- and note that it is spelled in upper case there, so a case-sensitive grep misses it.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- pgmq_payload: read a queue message as an object whichever way it was encoded (GOO-659).
--
-- Not every row in pgmq.q_* holds a jsonb OBJECT. The worker enqueued with `$1::jsonb`
-- over a bound string, which makes postgres.js hand Postgres a jsonb parameter that
-- already contains a JSON *string*; the row then stores a quoted document, and
-- `jsonb_typeof(message)` is 'string' rather than 'object'.
--
-- Nothing surfaced it. The worker reads its own messages back through
-- parsePgmqMessage, which JSON.parses that case and carries on -- its docstring even
-- describes the shape as a driver quirk. SQL has no such fallback: `message->>'user_id'`
-- on a jsonb string returns NULL, so every server-side predicate over these queues
-- silently matched nothing for exactly the messages the worker enqueued. The account
-- claim's queue carry-over is the first thing to depend on such a predicate, which is how
-- this finally showed up.
--
-- db.ts now casts via text, so new rows are objects. Rows already queued when that ships
-- are not, and those are precisely the ones a claim has to carry, so the fix needs a
-- reader that accepts both. `#>> '{}'` extracts a jsonb string's text content; re-parsing
-- that yields the object it was always meant to be.
--
-- IMMUTABLE and STRICT so it can sit in a WHERE clause without costing a call per row more
-- than it must. No client role gets EXECUTE: this is an internal helper, and every function
-- in public is born with EXECUTE granted to anon and authenticated (GOO-656).

create or replace function public.pgmq_payload(p_message jsonb)
returns jsonb
language sql
immutable
strict
parallel safe
set search_path = ''
as $$
  select case
           when jsonb_typeof(p_message) = 'string' then (p_message #>> '{}')::jsonb
           else p_message
         end
$$;

revoke all on function public.pgmq_payload(jsonb) from public, anon, authenticated;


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
  perform public.lock_account_for_write(v_anon);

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
  create temporary table _part_fold on commit drop as
    select a.id as anon_id, t.id as target_id
      from public.parts a
      join public.parts t
        on t.user_id = v_uid
       and t.canonical_name = a.canonical_name
     where a.user_id = v_anon;

  update public.entry_parts ep
     set part_id = f.target_id
    from _part_fold f
   where ep.part_id = f.anon_id;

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
  -- Rewritten textually rather than with jsonb_set per path: the snapshot nests
  -- record sets ('entry_parts', 'relationships') as well as single records, so a
  -- path-by-path rewrite would have to know the shape and would silently miss a key
  -- added later. Substituting one uuid string for another is exact — the only
  -- occurrences of the anonymous uid in there ARE the ownership it is losing.
  update public.part_merge_history
     set snapshot = replace(snapshot::text, v_anon::text, v_uid::text)::jsonb
   where user_id = v_anon
     and snapshot::text like '%' || v_anon::text || '%';

  -- A folded part is now represented by the target's row.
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
  update public.entry_parts          set user_id = v_uid where user_id = v_anon;
  update public.entry_persons        set user_id = v_uid where user_id = v_anon;
  update public.insight_entries      set user_id = v_uid where user_id = v_anon;
  update public.insights             set user_id = v_uid where user_id = v_anon;
  update public.llm_calls            set user_id = v_uid where user_id = v_anon;
  update public.meditation_sessions  set user_id = v_uid where user_id = v_anon;
  update public.part_merge_history   set user_id = v_uid where user_id = v_anon;
  update public.part_relationships   set user_id = v_uid where user_id = v_anon;
  update public.parts                set user_id = v_uid where user_id = v_anon;
  update public.persons              set user_id = v_uid where user_id = v_anon;
  update public.pipeline_jobs        set user_id = v_uid where user_id = v_anon;
  update public.prompts              set user_id = v_uid where user_id = v_anon;
  update public.rc_webhook_events    set user_id = v_uid where user_id = v_anon;
  update public.reflections          set user_id = v_uid where user_id = v_anon;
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

  -- profiles: the target's row still wins for everything that describes the ACCOUNT
  -- (display name, subscription, notification settings). trial_entries_used is not that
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
  -- What this CANNOT reach is a message pgmq.read has already leased; the worker handles
  -- that case itself by resolving the current owner and handing the message over.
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
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('entry_pipeline', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;

  with taken as (
    delete from pgmq.q_post_enrichment
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('post_enrichment', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;

  with taken as (
    delete from pgmq.q_transcription
     where public.pgmq_payload(message)->>'user_id' = v_anon::text
    returning public.pgmq_payload(message) as message
  ), resent as (
    select pgmq.send('transcription', jsonb_set(message, '{user_id}', to_jsonb(v_uid::text)))
      from taken
  )
  select count(*) into v_moved from resent;
  -- seed_prompts needs a REPLACEMENT message, not a rewrite in place.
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
  -- On a successful merge the claim row does NOT survive: anon_user_id is
  -- ON DELETE CASCADE, so deleting the anonymous user takes it with them. That is
  -- fine — a token whose claim row is gone is unredeemable, which is the property
  -- that matters.
  --
  -- consumed_at is still set first, and still earns its place: it is what makes the
  -- claim dead the moment this transaction commits, in every path where the user
  -- delete does not happen or is rolled back independently, and it is what the
  -- double-redeem test observes. It is a guard, not an audit trail — do not read
  -- this table expecting a history of redemptions.
  -- ---------------------------------------------------------------------------
  update public.account_merge_claims
     set consumed_at = now()
   where token = p_token;

  delete from auth.users where id = v_anon;
end;
$function$;

revoke all     on function public.claim_anonymous_data(uuid) from public, anon;
grant  execute on function public.claim_anonymous_data(uuid) to authenticated;

reset lock_timeout;
reset statement_timeout;
