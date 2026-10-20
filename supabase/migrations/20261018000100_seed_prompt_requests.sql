-- GOO-1137 — the onboarding hints leave the seed_prompts queue, PR1: the table the worker reads.
--
-- WHY
--   seed_prompts sends {user_id, first_part, focus} on pgmq, the two onboarding hints as the text
--   the app sent (left 200 characters). Queues hold no content (decision 031, data map §1), and
--   moving that text into a table would only move it. The app offers a closed set of answers, so
--   the hints become keys from one list: supabase/manifests/seed-prompt-hints.json, which the
--   CHECKs below restate (backend/scripts/seed-prompt-hints.test.mjs pins them to it). A null key
--   is no hint: "Someone else", no focus, or text that is not one of the answers.
--
-- WHAT THIS PR DOES, AND DOES NOT
--   * Creates the table, and has delete_app_data_goodparts delete the user's row (anchored splice
--     below). Nothing writes the table yet: seed_prompts still sends the old message.
--   * The worker that ships with this reads both shapes. A message with first_part or focus keys
--     is read as before; a {user_id} message reads its hints from this row, and the row is
--     deleted in the transaction that retires the message.
--   * PR2, after that worker is deployed: seed_prompts maps its arguments onto keys, writes the
--     row and sends {user_id}; the claim re-owns the row.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   The deployed worker never reads the table, and nothing writes it until PR2. An account
--   delete cascades.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

create table if not exists private.seed_prompt_requests (
  user_id uuid primary key references auth.users (id) on delete cascade,
  archetype_key text,
  focus_key text,
  created_at timestamptz not null default now(),
  constraint seed_prompt_requests_archetype_key_check
    check (archetype_key in ('inner-critic', 'perfectionist', 'people-pleaser', 'withdrawer')),
  constraint seed_prompt_requests_focus_key_check
    check (focus_key in ('stress', 'relationships', 'self', 'habits'))
);

alter table private.seed_prompt_requests enable row level security;
revoke all on table private.seed_prompt_requests from public, anon, authenticated, service_role;

comment on table private.seed_prompt_requests is
  'The onboarding hints of a seed_prompts request, as keys from supabase/manifests/seed-prompt-hints.json '
  '(GOO-1137, decision 031): the queue message carries only user_id. Read by the worker and deleted '
  'when it retires the message, by delete_app_data_goodparts, and by the account delete. No client role.';

-- delete_app_data_goodparts deletes the user's request ---------------------------------------------
-- An anchored splice of the live body (pg_get_functiondef), as name_events' was: the function has
-- been rewritten in place, so the newest CREATE OR REPLACE text is stale. Raises unless the anchor
-- occurs exactly once; a re-run finds the splice already there and does nothing.
do $$
declare
  v_def text := pg_get_functiondef('public.delete_app_data_goodparts(uuid)'::regprocedure);
  v_anchor constant text := E'  delete from private.name_events where key_user_id = p_uid;\n';
  v_splice constant text := v_anchor
    || E'  -- GOO-1137: the onboarding hint keys of a seed_prompts request, for the worker.\n'
    || E'  delete from private.seed_prompt_requests where user_id = p_uid;\n';
begin
  if position('delete from private.seed_prompt_requests where user_id = p_uid' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'delete_app_data_goodparts: the name_events delete anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;
