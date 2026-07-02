-- Onboarding-seeded personalized prompts (GOO onboarding seed).
-- A brand-new user's onboarding answers (first_part archetype + focus) seed
-- tailored `serverPrompts` before any entry exists. The client fires this RPC
-- once, fire-and-forget, on first authenticated launch after onboarding; the
-- worker's `seeding_prompts` stage picks up the job and writes the prompts.
--
-- Double-seed protection has two layers. (1) ENQUEUE boundary: a new
-- `profiles.prompts_seeded_at` marker is flipped null->now() atomically here, so
-- only the first RPC call (across same-user races / retries) enqueues a message.
-- (2) The marker does NOT cover pgmq REDELIVERY of an already-enqueued message
-- (archive failure after insert, or visibility-timeout expiry) — that idempotency
-- is enforced worker-side in the seeding_prompts stage, which guard-and-inserts
-- against existing seed prompts inside the insert transaction.

-- Idempotency marker. Nullable, no default, no backfill (safe, no table rewrite):
-- null = never seeded; a timestamp = the seed was claimed + enqueued.
-- Adding a nullable column with no default is metadata-only, but the ALTER still
-- grabs an ACCESS EXCLUSIVE lock; bound the wait so a busy table can't stall the
-- migration (satisfies squawk's require-timeout-settings). SET LOCAL scopes both
-- bounds to this migration's transaction so they revert at COMMIT and never leak
-- onto the pooled connection (a plain SET would persist for the whole session).
set local lock_timeout = '5s';
set local statement_timeout = '30s';
alter table public.profiles add column if not exists prompts_seeded_at timestamptz;

-- pgmq queue drained by the worker's seeding_prompts stage.
select pgmq.create('seed_prompts');

-- seed_prompts — claim + enqueue the onboarding prompt seed for the current
-- user. Returns true when this call claimed the seed and enqueued the job;
-- false on any no-op (already seeded, or a returning user with entries).
create or replace function public.seed_prompts(
  p_first_part text default null,
  p_focus      text default null
) returns boolean
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  insert into public.profiles (user_id) values (v_uid)
    on conflict (user_id) do nothing;

  -- Returning user: they already have entries, so entry-derived prompts will
  -- personalize the app — nothing to seed.
  if exists (select 1 from public.entries where user_id = v_uid) then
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

  -- Bound the free-text inputs before they ride the queue into an LLM call:
  -- client values come from fixed option sets, so 200 chars is generous and caps
  -- both payload size and downstream token cost from a hostile authenticated call.
  perform pgmq.send('seed_prompts',
    jsonb_build_object('user_id', v_uid,
      'first_part', left(p_first_part, 200), 'focus', left(p_focus, 200)));

  return true;
end;
$$;

revoke all     on function public.seed_prompts(text, text) from public, anon;
grant  execute on function public.seed_prompts(text, text) to authenticated;
