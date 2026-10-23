-- GOO-1020 part A: the collection-grant check the admit paths will call, and the switch that will
-- turn it on. Inert as merged: nothing calls the helper yet, and the switch is seeded off.
--
--   1. private.has_live_collection_grant(p_uid, p_app): whether the account holds its own live
--      collection grant at a disclosure version that is published and not retired. The same reading
--      goodparts-web makes for the connector (apps/goodparts-web/src/lib/collection-grant.ts,
--      GOO-1021) and the app makes in consentLedgerState.ts, done here over the ledger itself:
--        * the account's own row (user_id = p_uid). A row carried from a claimed anonymous account
--          (carried_to set) never counts: decision 003 gives the destination no copy of the grant,
--          and Nick's GOO-1020 decision (2026-10-23) is that merged takes need the destination's
--          own live row;
--        * kind collection, for p_app;
--        * not revoked (a withdrawal revokes through stamp_consents_on_withdrawal) and not stamped
--          by account deletion;
--        * at a version whose registry row is published and not retired. The registry holds exactly
--          one grantable GoodParts collection version (2026-10-08.2 today), so this is the "current
--          version only" rule of GOO-1020's backfill decision: a live grant of a retired version
--          (build 100's 2026-10-01, the 2026-10-07 and 2026-10-08 texts) is refused until the
--          person grants again. No grandfathering, no grace window (Nick, 2026-10-09).
--      SQL, not definer: its callers are the definer admit RPCs (part B), which read public.consents
--      as its owner. No client or service role may call it, as with private.feature_enabled.
--
--   2. kill_switches key collection_grant_gate, seeded for GoodParts with enabled = false. On means
--      the admit paths enforce the grant (part B). It stays off until build 100, whose only
--      collection version is the retired 2026-10-01, is gone from devices (Nick, 2026-10-09 and
--      2026-10-23). private.feature_enabled reads a MISSING row as on, so this row must never be
--      deleted: flip it, as backend/docs/kill-switches.md says for every switch.
--
-- The admit rejection code collection_grant_missing lands with part B, beside the raise:
-- check-migration-hygiene.mjs fails a manifest code that no admit RPC raises (`stale`).
--
-- Apps already installed are unaffected: current_kill_switches returns the new row, and the app's
-- parser (apps/goodparts/src/supabase/killSwitchRpc.ts, parseKillSwitchRows) skips a key it does
-- not know.
--
-- The Supabase CLI applies this file statement by statement. Every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- 1. The helper ----------------------------------------------------------------------------------

create or replace function private.has_live_collection_grant(p_uid uuid, p_app text)
returns boolean
language sql
stable
set search_path = ''
as $$
  -- consents_active (user_id, kind, app, version) where revoked_at is null serves the lookup.
  select p_uid is not null and exists (
    select 1
      from public.consents c
      join public.consent_disclosures d
        on d.kind = c.kind and d.app = c.app and d.version = c.version
     where c.user_id = p_uid
       and c.kind = 'collection'
       and c.app = p_app
       and c.revoked_at is null
       and c.carried_to is null
       and c.account_deleted_at is null
       and d.published_at <= now()
       and d.retired_at is null
  )
$$;

revoke all on function private.has_live_collection_grant(uuid, text)
  from public, anon, authenticated, service_role;

comment on function private.has_live_collection_grant(uuid, text) is
  'GOO-1020: whether the account holds its own (not carried), unrevoked collection grant for the '
  'app at a published, unretired disclosure version. For definer RPCs; no client may call it.';

-- 2. The switch ----------------------------------------------------------------------------------

alter table public.kill_switches drop constraint if exists kill_switches_key_check;
alter table public.kill_switches add constraint kill_switches_key_check
  check (key in ('paywall', 'recording', 'cloud_voice', 'vault_reads', 'vault_writes',
                 'collection_grant_gate')) not valid;
-- A handful of rows: validating here holds the table for no time anyone can measure.
-- squawk-ignore constraint-missing-not-valid
alter table public.kill_switches validate constraint kill_switches_key_check;

insert into public.kill_switches (app, key, enabled, reason)
values ('goodparts', 'collection_grant_gate', false,
        'GOO-1020: on makes the admit paths refuse journal text without a live collection grant. '
        'Off until build 100 (retired consent version 2026-10-01) is gone from devices.')
on conflict (app, key) do nothing;

reset statement_timeout;
reset lock_timeout;
