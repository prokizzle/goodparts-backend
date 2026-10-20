-- GOO-1137 — the onboarding hints leave the seed_prompts queue, PR2: seed_prompts sends keys.
--
-- WHY
--   seed_prompts sent {user_id, first_part, focus} on pgmq, the two hints as the text the app sent.
--   Queues hold no content (decision 031, data map §4.19). PR1 (20261018000100) made the table the
--   worker reads, private.seed_prompt_requests, with keys from supabase/manifests/seed-prompt-hints.json,
--   and a worker that reads both message shapes. That worker is deployed (2026-10-20 18:29Z,
--   main 3d38611e6), so the producer can switch.
--
-- WHAT THIS DOES
--   1. private.seed_archetype_key(text) and private.seed_focus_key(text): an answer onto its key,
--      anything else onto null. The first part matches a key or its label (the app sends the
--      label); the focus matches a key (the app sends the key). Matching is exact. The lists
--      restate the manifest; backend/scripts/seed-prompt-hints.test.mjs pins them to it.
--   2. seed_prompts stores the keys in private.seed_prompt_requests (no row when both are null)
--      and sends {user_id}. Nothing else in it changes: restated from its live body.
--   3. The claim gives the destination the request with the re-sent message. The source's row
--      becomes the destination's when the destination has none; when both asked, the
--      destination's is kept and the source's deleted (Nick, 2026-10-19). An anchored splice of
--      the live body, AFTER the seed_prompts re-send: the claim takes the source's message, then
--      its request, the order the worker's retire takes them (retireSeedRequest). The other
--      order deadlocks against a retire in flight, and Postgres may abort the claim.
--   4. export_account_data() carries the pending request as `seed_prompt_request`
--      ({archetype_key, focus_key, created_at}, or null), and so does export_account_data_sealed()
--      where it exists (GOO-1153), so the two stay equal. Anchored splices of the live bodies.
--   5. private.purge_seed_prompt_requests(), hourly by pg_cron: a request older than a day that
--      no queued seed_prompts message names. The worker deletes a row in the transaction that
--      retires its message, so this is a backstop, as purge_pgmq_orphans is for the queues.
--
-- DEPLOY ORDER
--   The worker that reads {user_id} messages is already serving (PR1). Merging applies this
--   file; from then on seed_prompts sends the new shape. A message already queued in the old
--   shape is still read as before. The worker in this PR keeps a request while another message
--   for the user is queued; until it is deployed, the deployed worker deletes the request at the
--   first retire, which costs the hints only when a claim leaves two messages and the first seeds
--   nothing. Either order is safe.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. Answers onto keys -----------------------------------------------------------------------------
create or replace function private.seed_archetype_key(p_answer text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select v.key
    from (values ('inner-critic', 'Inner Critic'),
                 ('perfectionist', 'The Perfectionist'),
                 ('people-pleaser', 'The People-Pleaser'),
                 ('withdrawer', 'The Withdrawer')) v(key, label)
   where p_answer in (v.key, v.label)
$$;

create or replace function private.seed_focus_key(p_answer text)
returns text
language sql
immutable
parallel safe
set search_path = ''
as $$
  select v.key
    from (values ('stress'), ('relationships'), ('self'), ('habits')) v(key)
   where p_answer = v.key
$$;

revoke all on function private.seed_archetype_key(text) from public, anon, authenticated, service_role;
revoke all on function private.seed_focus_key(text) from public, anon, authenticated, service_role;

-- 2. seed_prompts stores keys and sends {user_id} ---------------------------------------------------
create or replace function public.seed_prompts(
  p_first_part text default null,
  p_focus      text default null
) returns boolean
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_archetype_key text := private.seed_archetype_key(p_first_part);
  v_focus_key text := private.seed_focus_key(p_focus);
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);

  -- Before the first write, so the claim cannot interleave between the enqueue below and
  -- its own queue transfer.
  perform public.lock_account_for_write(v_uid);

  -- GOO-684: refuse new collection once this account has withdrawn it. Placed immediately after
  -- the account lock, for the same reason the claim check is: the lock serialises this against a
  -- withdrawal landing mid-flight, so the check cannot race an in-flight submit and answer for a
  -- state that has already moved.
  --
  -- At the DATABASE rather than in the client because that is the only layer old builds reach. A
  -- store build on an older runtime version never receives an OTA, so a client-side check alone
  -- could never satisfy GOO-669's "mobile devices and old builds" requirement.
  --
  -- Gated on 'collection' ALONE. Withdrawing optional sharing is a separate scope in GOO-669 and
  -- must not stop a plain submit; collapsing the two here would silently widen the withdrawal the
  -- user actually asked for.
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;

  insert into public.profiles (user_id) values (v_uid)
    on conflict (user_id) do nothing;

  -- Returning user: they already have a TAKE, so entry-derived prompts will personalize the
  -- app — nothing to seed. GOO-620: imported entries do not count. An import runs no
  -- suggest-prompts stage, so an account whose only writing is imported would otherwise get
  -- no prompts at all. Same check as the worker's seed-prompts stage.
  if exists (select 1 from public.entries where user_id = v_uid and source = 'take') then
    return false;
  end if;

  -- Atomic claim: only the first caller flips null->now() and matches a row.
  -- Any repeat call finds prompts_seeded_at already set (0 rows updated) and
  -- returns false without enqueuing a second message.
  update public.profiles
    set prompts_seeded_at = now()
    where user_id = v_uid and prompts_seeded_at is null;
  if not found then
    return false;
  end if;

  -- GOO-1137: the hints are keys in a row the worker reads, never text on the queue (decision
  -- 031). An answer that is not one of the app's maps onto null and is dropped here; with no key
  -- at all there is no row, and the worker seeds from universal prompts. The worker deletes the
  -- row in the transaction that retires the message.
  if v_archetype_key is not null or v_focus_key is not null then
    insert into private.seed_prompt_requests (user_id, archetype_key, focus_key)
    values (v_uid, v_archetype_key, v_focus_key)
    on conflict (user_id) do update
      set archetype_key = excluded.archetype_key,
          focus_key = excluded.focus_key,
          created_at = now();
  end if;
  perform pgmq.send('seed_prompts', jsonb_build_object('user_id', v_uid));

  return true;
end;
$$;
revoke all     on function public.seed_prompts(text, text) from public, anon;
grant  execute on function public.seed_prompts(text, text) to authenticated;

-- 3. The claim moves the request with the message ----------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_anchor constant text :=
    E'  -- GOO-1040: a resynthesis queued by a single-entry delete follows the parts and persons it\n';
  v_splice constant text :=
       E'  -- GOO-1137: the seed_prompts message re-sent above reads its hints from the destination''s\n'
    || E'  -- request. The source''s becomes the destination''s, unless the destination asked too: its own\n'
    || E'  -- is kept and the source''s deleted (Nick, 2026-10-19). After the re-send, not before: the\n'
    || E'  -- worker''s retire takes the message, then the request (retireSeedRequest), and so must this,\n'
    || E'  -- or a retire in flight and this claim deadlock.\n'
    || E'  update private.seed_prompt_requests set user_id = v_uid\n'
    || E'   where user_id = v_anon\n'
    || E'     and not exists (select 1 from private.seed_prompt_requests d where d.user_id = v_uid);\n'
    || E'  delete from private.seed_prompt_requests where user_id = v_anon;\n'
    || v_anchor;
begin
  if position('update private.seed_prompt_requests set user_id = v_uid' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'claim_anonymous_data: the resynthesis re-send anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 4. The export carries the pending request ---------------------------------------------------------
-- Both exports, when export_account_data_sealed() exists (GOO-1153): its test holds the two equal.
do $$
declare
  v_fn regprocedure;
  v_def text;
  v_anchor constant text := E'    ''simplerituals'', public.export_account_data_simplerituals(v_uid),\n';
  v_splice constant text :=
       E'    -- GOO-1137: a seed_prompts request the worker has not drained yet, as its hint keys.\n'
    || E'    ''seed_prompt_request'', (\n'
    || E'      select jsonb_build_object(''archetype_key'', t.archetype_key, ''focus_key'', t.focus_key,\n'
    || E'                                ''created_at'', t.created_at)\n'
    || E'        from private.seed_prompt_requests t where t.user_id = v_uid),\n'
    || v_anchor;
begin
  foreach v_fn in array array[to_regprocedure('public.export_account_data()'),
                              to_regprocedure('public.export_account_data_sealed()')] loop
    continue when v_fn is null;
    v_def := pg_get_functiondef(v_fn);
    continue when position('''seed_prompt_request''' in v_def) > 0;
    if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
      raise exception '%: the simplerituals anchor is not there exactly once', v_fn;
    end if;
    execute replace(v_def, v_anchor, v_splice);
  end loop;
end
$$;

-- 5. The backstop purge --------------------------------------------------------------------------
create or replace function private.purge_seed_prompt_requests(p_min_age interval default interval '1 day')
returns bigint
language plpgsql
set search_path = ''
as $$
declare
  v_rows bigint;
begin
  delete from private.seed_prompt_requests r
   where r.created_at < clock_timestamp() - p_min_age
     and not exists (
           select 1 from pgmq.q_seed_prompts q
            where public.pgmq_payload_or_null(q.message) ->> 'user_id' = r.user_id::text);
  get diagnostics v_rows = row_count;
  return v_rows;
end;
$$;
revoke all on function private.purge_seed_prompt_requests(interval) from public, anon, authenticated, service_role;

comment on function private.purge_seed_prompt_requests(interval) is
  'GOO-1137: deletes a seed_prompts request older than p_min_age that no queued seed_prompts message '
  'names. The worker deletes a request when it retires the message; this is the backstop. Hourly by '
  'pg_cron as purge-seed-prompt-requests.';

-- cron.schedule with an existing name updates that job, so this is safe to re-run.
select cron.schedule('purge-seed-prompt-requests', '41 * * * *',
                     'select private.purge_seed_prompt_requests()');

comment on table private.seed_prompt_requests is
  'The onboarding hints of a seed_prompts request, as keys from supabase/manifests/seed-prompt-hints.json '
  '(GOO-1137, decision 031): the queue message carries only user_id. Written by seed_prompts; read by '
  'the worker and deleted when it retires the message; moved by the claim; exported by '
  'export_account_data; deleted by delete_app_data_goodparts, the account delete and the hourly '
  'purge-seed-prompt-requests backstop. No client role.';

reset statement_timeout;
reset lock_timeout;
