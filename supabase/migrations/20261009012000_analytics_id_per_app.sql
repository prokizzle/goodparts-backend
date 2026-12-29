-- GOO-1017 — the PostHog analytics id is per (account, app).
--
-- The GOO-850 decision (2026-10-08) keeps one sign-in shared by GoodParts, BecomingOne, Meditation and
-- Simple Rituals, with no data used across apps. profiles.analytics_id (GOO-867, 032) is one id
-- per ACCOUNT: the day a second app adopts PostHog, its events would carry the same distinct id
-- as GoodParts' and join across apps. So each app gets its own id.
--
-- WHAT CHANGES
--   * GoodParts keeps profiles.analytics_id, unchanged. Nothing is copied, so nothing drifts, and
--     every GoodParts person already in PostHog keeps its id.
--   * app_analytics_ids holds one random id per (account, app) for every other app. Server-only:
--     RLS on, no client privilege. A client reaches its id through analytics_identity() alone.
--   * analytics_identity() keeps its zero-argument signature and reads the app from the token's
--     claim. A goodparts claim, and no claim at all, return profiles.analytics_id: every GoodParts
--     build before its session bind runs unbound, and the ChatGPT connector is bound to goodparts.
--     Any other app gets its own row, created on first use. Old bundles call the same function
--     and get the same answer. An unbound BecomingOne or Meditation session would also get the
--     GoodParts id, but neither calls this function, and GOO-857 ends unbound sessions.
--   * Erasure covers every id: register_vendor_erasure_on_user_delete registers each per-app id
--     exactly where it registers the GoodParts one (posthog_person, or posthog_person_if_orphan
--     for an operator sweep). The worker drains rows by artifact_ref, so it needs no change.
--   * A claimed or erased-on-behalf anonymous source's per-app ids go to claimed_analytics_ids
--     against the destination, like its GoodParts id, and so do the ids it held as the
--     destination of an earlier claim (an erase-on-behalf used to drop those). They are recorded in the auth.users
--     trigger, while the rows still exist: on the claim path the claim is already consumed when
--     the source user is deleted, so a trigger on app_analytics_ids itself could not tell a claim
--     from a self-delete.
--   * analytics_ids_owned() counts a live per-app id, so the orphan drain never deletes a person
--     a live account still uses.
--   * export_account_data() returns the caller's per-app ids as 'analytics_ids'.
--
-- delete_app_data(p_app) is unchanged: like the GoodParts id (20261002000006), the per-app ids
-- go with the account, not with one app's data, until a per-app erasure UI exists.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The table ------------------------------------------------------------------------------------

create table if not exists public.app_analytics_ids (
  user_id uuid not null references auth.users (id) on delete cascade,
  app text not null constraint app_analytics_ids_app_check
    check (app in ('becomingone', 'meditation', 'simplerituals')),
  analytics_id uuid not null default gen_random_uuid() constraint app_analytics_ids_analytics_id_key unique,
  created_at timestamptz not null default now(),
  primary key (user_id, app)
);

comment on table public.app_analytics_ids is
  'GOO-1017: the PostHog distinct id per (account, app) for every app but GoodParts, whose id is '
  'profiles.analytics_id. Random, server-issued; returned by analytics_identity(); registered for '
  'PostHog erasure when the account is deleted. Server-only.';

alter table public.app_analytics_ids enable row level security;
revoke all on table public.app_analytics_ids from public, anon, authenticated;

-- 2. The id for the caller's app ------------------------------------------------------------------

create or replace function public.analytics_identity()
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  goo856_app constant boolean := private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  -- No claim is GoodParts: every GoodParts build before its session bind runs unbound.
  v_app text := coalesce((select auth.jwt() ->> 'app'), 'goodparts');
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  perform public.assert_expected_caller(v_uid);

  if v_app = 'goodparts' then
    insert into public.profiles (user_id)
    values (v_uid)
    on conflict (user_id) do nothing;

    select p.analytics_id into v_id
      from public.profiles p
     where p.user_id = v_uid;
  else
    insert into public.app_analytics_ids (user_id, app)
    values (v_uid, v_app)
    on conflict (user_id, app) do nothing;

    select a.analytics_id into v_id
      from public.app_analytics_ids a
     where a.user_id = v_uid and a.app = v_app;
  end if;

  return v_id;
end;
$$;

revoke all     on function public.analytics_identity() from public, anon;
grant  execute on function public.analytics_identity() to authenticated;

-- 3. Who owns a PostHog person: a live per-app id counts too ---------------------------------------

create or replace function public.analytics_ids_owned(p_ids text[])
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with ids as (
    select lower(btrim(x))::uuid as id
      from unnest(coalesce(p_ids, array[]::text[])) as x
     where lower(btrim(x)) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  )
  select exists (select 1 from public.profiles p join ids on p.analytics_id = ids.id)
      or exists (select 1 from public.app_analytics_ids a join ids on a.analytics_id = ids.id)
      or exists (select 1 from public.claimed_analytics_ids c join ids on c.analytics_id = ids.id);
$$;

revoke all     on function public.analytics_ids_owned(text[]) from public, anon, authenticated;
grant  execute on function public.analytics_ids_owned(text[]) to service_role;

-- 4. The vendor trigger, restated from 20261002000013 --------------------------------------------

-- Two changes, both marked GOO-1017: a claim's source keeps its per-app ids against the
-- destination, and every branch that registers the GoodParts id registers the per-app ids too.
create or replace function public.register_vendor_erasure_on_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_analytics_id uuid;
  v_destination uuid := auth.uid();
begin
  begin
    -- GOO-1017: an anonymous source folded into another account, by claim_anonymous_data
    -- (claim consumed) or delete_claimed_anonymous_accounts (claim unconsumed, run by the
    -- destination). Its GoodParts id was kept by record_claimed_analytics_id when its profile
    -- went; its per-app ids are kept here, before they cascade away. Ids it holds as the
    -- destination of an earlier claim are handed on too: the consumed branch below always did
    -- that, but an erase-on-behalf skipped it and lost them with the source. A self-delete
    -- (auth.uid() = old.id) and an operator removal (no JWT) never match.
    if v_destination is not null
       and v_destination <> old.id
       and exists (select 1 from public.account_merge_claims c where c.anon_user_id = old.id)
    then
      begin
        update public.claimed_analytics_ids
           set destination_user_id = v_destination
         where destination_user_id = old.id;

        insert into public.claimed_analytics_ids (analytics_id, destination_user_id)
        select a.analytics_id, v_destination
          from public.app_analytics_ids a
         where a.user_id = old.id
        on conflict (analytics_id) do nothing;
      exception
        when others then
          raise warning 'claimed analytics id not recorded (%)', sqlstate;
      end;
    end if;

    if exists (
      select 1
        from public.account_merge_claims c
       where c.anon_user_id = old.id
         and c.consumed_at is not null
    ) then
      -- GOO-881: the claim handoff. Record the source's customer against the destination
      -- instead of registering it now; the destination's own deletion registers it below.
      -- auth.uid() is the destination: claim_anonymous_data runs as the account that redeems
      -- the claim. Without a JWT, or as the source itself, there is no destination to name, so
      -- nothing is recorded and the customer is left as it was before this migration.
      if v_destination is not null and v_destination <> old.id then
        begin
          -- A source that was itself the destination of an earlier claim hands those records
          -- on, RevenueCat customers and PostHog ids alike, or they would cascade away with it
          -- and outlive the journal they followed.
          update public.claimed_revenuecat_customers
             set destination_user_id = v_destination
           where destination_user_id = old.id;

          update public.claimed_analytics_ids
             set destination_user_id = v_destination
           where destination_user_id = old.id;

          insert into public.claimed_revenuecat_customers (app_user_id, destination_user_id)
          values (old.id, v_destination)
          on conflict (app_user_id) do nothing;
        exception
          -- Its own message, so a lost record can be told apart from a failed registration.
          -- Still no uid: warnings reach the database log.
          when others then
            raise warning 'claimed revenuecat customer not recorded (%)', sqlstate;
        end;
      end if;
      return old;
    end if;

    insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
    values (old.id, 'revenuecat_subscriber', old.id::text)
    on conflict (artifact_kind, artifact_ref) do nothing;

    -- GOO-881: every customer claimed into this account goes with it, on every removal path.
    -- Not under the PostHog condition below: a RevenueCat customer is not shared with a live
    -- person the way a merged PostHog person is, and once the destination is gone nothing
    -- holds access through the source. The rows cascade away after this trigger.
    insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
    select old.id, 'revenuecat_subscriber', c.app_user_id::text
      from public.claimed_revenuecat_customers c
     where c.destination_user_id = old.id
    on conflict (artifact_kind, artifact_ref) do nothing;

    if old.is_anonymous is not true or auth.uid() = old.id then
      select p.analytics_id into v_analytics_id
        from public.profiles p
       where p.user_id = old.id;

      if v_analytics_id is not null then
        insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
        values (old.id, 'posthog_person', v_analytics_id::text)
        on conflict (artifact_kind, artifact_ref) do nothing;
      end if;

      -- GOO-1017: each app's own id.
      insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
      select old.id, 'posthog_person', a.analytics_id::text
        from public.app_analytics_ids a
       where a.user_id = old.id
      on conflict (artifact_kind, artifact_ref) do nothing;

      insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
      select old.id, 'posthog_person', c.analytics_id::text
        from public.claimed_analytics_ids c
       where c.destination_user_id = old.id
      on conflict (artifact_kind, artifact_ref) do nothing;
    elsif auth.uid() is null
      and not exists (
        select 1
          from public.account_merge_claims c
         where c.anon_user_id = old.id
           and (c.consumed_at is not null
                or c.created_at > now() - public.merge_claim_ttl())
      )
    then
      -- GOO-882: an operator sweep of an anonymous account with no live claim behind it (GOO-890:
      -- an expired, unconsumed claim is an abandoned sign-in and does not count). The id may
      -- still resolve to a live account's merged person, so the drain decides at erase time
      -- (analytics_ids_owned) whether deleting the person is safe.
      select p.analytics_id into v_analytics_id
        from public.profiles p
       where p.user_id = old.id;

      if v_analytics_id is not null then
        insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
        values (old.id, 'posthog_person_if_orphan', v_analytics_id::text)
        on conflict (artifact_kind, artifact_ref) do nothing;
      end if;

      -- GOO-1017: each app's own id, decided the same way.
      insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
      select old.id, 'posthog_person_if_orphan', a.analytics_id::text
        from public.app_analytics_ids a
       where a.user_id = old.id
      on conflict (artifact_kind, artifact_ref) do nothing;

      insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
      select old.id, 'posthog_person_if_orphan', c.analytics_id::text
        from public.claimed_analytics_ids c
       where c.destination_user_id = old.id
      on conflict (artifact_kind, artifact_ref) do nothing;
    end if;
  exception
    -- Account deletion must not be held hostage by vendor bookkeeping. No uid in the message:
    -- warnings reach the database log, which is not where account identifiers belong.
    when others then
      raise warning 'vendor erasure registration failed during account deletion (%)', sqlstate;
  end;
  -- A BEFORE ROW trigger that returns NULL silently cancels the delete, and delete_account
  -- never checks its row count: it would report success for an account that survived.
  return old;
end;
$$;

revoke all on function public.register_vendor_erasure_on_user_delete() from public, anon, authenticated;

-- 5. The export carries the per-app ids -----------------------------------------------------------

-- Rewritten in place from the live definition (20261008000700 and every guard since), adding one
-- key after 'profile'. CREATE OR REPLACE keeps the oid, owner, grants and comment.
do $$
declare
  c_anchor constant text :=
    E'''profile'', (select to_jsonb(t) - c_dropped from public.profiles t where t.user_id = v_uid),\n';
  c_added constant text :=
    E'    ''analytics_ids'', coalesce((\n'
    || E'      select jsonb_agg(jsonb_build_object(''app'', a.app, ''analytics_id'', a.analytics_id) order by a.app)\n'
    || E'        from public.app_analytics_ids a where a.user_id = v_uid), ''[]''::jsonb),\n';
  v_def text := pg_get_functiondef('public.export_account_data()'::regprocedure);
begin
  if position('app_analytics_ids' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, c_anchor, ''))) / length(c_anchor) <> 1 then
    raise exception 'GOO-1017: export_account_data() does not carry its profile key exactly once';
  end if;
  execute replace(v_def, c_anchor, c_anchor || c_added);
end $$;

reset statement_timeout;
reset lock_timeout;
