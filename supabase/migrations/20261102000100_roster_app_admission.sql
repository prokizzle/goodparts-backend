-- The Roster is the backend's fifth app: its sessions bind as 'roster' (goodparts-hvp, epic
-- goodparts-3gt, decision 038).
--
-- WHY. Four apps are named across the schema. A token stamped app=roster must pass only where The
-- Roster needs it: the account itself, consent, deletion, export, the kill switches and its
-- analytics id. Everywhere else it must be refused as any other app's token is.
--
-- WHAT CHANGES. All of it is additive:
--   1. The app CHECKs gain 'roster':
--      * private.session_apps, so a session can be bound to it;
--      * public.kill_switches, so a Roster row can be added later without a schema change. No row
--        is seeded. No Roster client reads the switches yet, and a row nobody reads is a trap: an
--        'off' recording switch would block capture on launch day if nobody flipped it. Until the
--        first Roster feature seeds its own row, current_kill_switches('roster') returns the empty
--        set, which clients read as their defaults.
--      * public.app_analytics_ids, so analytics_identity() can issue The Roster's id.
--   2. private.bind_session_app accepts p_app 'roster'. Its body is otherwise unchanged
--      (20261101000100). bind-session sends no 'roster' until goodparts-tqm maps its audiences.
--   3. The account-wide class of client-callable SECURITY DEFINER RPCs (GOO-856; 32 functions:
--      consents, processing withdrawals, rights requests, security notices, merge claims, export,
--      analytics identity, push tokens, kill switches, account and app deletion) admits 'roster'.
--      These are the account RPCs every app's token calls. The GoodParts-only class (the journal,
--      parts, persons, visits, the vault, submissions) is untouched and keeps refusing every other
--      app's token, a Roster token included.
--
-- NOT CHANGED. The per-app lists inside those RPCs (the consent ledger's app CHECK and the p_app
-- checks in grant_consent, the withdrawals, delete_app_data and revoke_analytics_consent) still name
-- four apps. A Roster token passes the guard and then gets those RPCs' own 'invalid app' answer
-- for p_app 'roster' until its consent rows (goodparts-uxd) and its delete and export sections
-- (goodparts-4q1) land. No table holds Roster data yet, and GOO-854's app-scope policies already
-- refuse a non-goodparts token on every GoodParts table.
--
-- HOW. Steps 2 and 3 rewrite each function's current body in place, as 20261008000130 placed the
-- guard: CREATE OR REPLACE from pg_get_functiondef keeps the oid, owner, SECURITY DEFINER,
-- settings, grants and comment, and nothing another migration changed in a body is rolled back.
-- Only the guard's app list changes. Every target must carry the four-app guard exactly once, or
-- the block raises and the migration fails. A function that already admits roster is skipped.
-- definer_require_app_coverage_test.sql pins the resulting classes.
--
-- IDEMPOTENT. The CLI applies this file statement by statement. Each CHECK is dropped if present
-- and added again NOT VALID in one statement, then validated. The DO blocks skip what is done.
--
-- LOCKS. Replacing a CHECK takes ACCESS EXCLUSIVE on its table. private.session_apps is read by
-- the access-token hook on every token GoTrue mints, so lock_timeout is 1 s: a busy table fails the
-- apply, and the fix is to re-run it. The hook waits at most 100 ms and then returns the token
-- unstamped, which changes nothing before GOO-857 enforces.
--
-- ROLLOUT. Nothing calls with 'roster' yet. Rollback is forward only.

set lock_timeout = '1s';
set statement_timeout = '60s';

-- 1. The app CHECKs ------------------------------------------------------------------------------

alter table private.session_apps
  drop constraint if exists session_apps_app_check,
  add constraint session_apps_app_check
  check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster'))
  not valid;
alter table private.session_apps
  -- squawk-ignore constraint-missing-not-valid
  validate constraint session_apps_app_check;

alter table public.kill_switches
  drop constraint if exists kill_switches_app_check,
  add constraint kill_switches_app_check
  check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster'))
  not valid;
alter table public.kill_switches
  -- squawk-ignore constraint-missing-not-valid
  validate constraint kill_switches_app_check;

-- GoodParts' id is profiles.analytics_id, so this list leaves it out, as before.
alter table public.app_analytics_ids
  drop constraint if exists app_analytics_ids_app_check,
  add constraint app_analytics_ids_app_check
  check (app in ('becomingone', 'meditation', 'simplerituals', 'roster'))
  not valid;
alter table public.app_analytics_ids
  -- squawk-ignore constraint-missing-not-valid
  validate constraint app_analytics_ids_app_check;

-- 2. bind_session_app accepts roster ---------------------------------------------------------------

do $$
declare
  c_old constant text := $q$p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals')$q$;
  c_new constant text := $q$p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster')$q$;
  v_oid regprocedure := to_regprocedure(
    'private.bind_session_app(uuid,uuid,text,text,text,text,timestamptz,bytea,timestamptz)');
  v_src text;
  v_def text;
begin
  if v_oid is null then
    raise exception 'goodparts-hvp: private.bind_session_app no longer has this signature; update this migration';
  end if;
  select p.prosrc into v_src from pg_proc p where p.oid = v_oid;
  if position(c_new in v_src) > 0 then
    return;
  end if;
  if (length(v_src) - length(replace(v_src, c_old, ''))) / length(c_old) <> 1 then
    raise exception 'goodparts-hvp: bind_session_app does not carry the four-app argument check exactly once';
  end if;
  v_def := pg_get_functiondef(v_oid);
  if position('$function$' || v_src || '$function$' in v_def) = 0 then
    raise exception 'goodparts-hvp: could not locate the body of bind_session_app in its definition';
  end if;
  execute replace(v_def, '$function$' || v_src || '$function$',
                  '$function$' || replace(v_src, c_old, c_new) || '$function$');
end;
$$;

-- 3. The account-wide RPCs admit roster ------------------------------------------------------------

do $$
declare
  c_old constant text := $q$private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals')$q$;
  c_new constant text := $q$private.require_app('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster')$q$;
  c_targets constant text[] := array[
    'public.ack_security_notice(bigint)',
    'public.active_processing_withdrawals()',
    'public.active_processing_withdrawals(uuid)',
    'public.active_processing_withdrawals(uuid,text)',
    'public.analytics_identity()',
    'public.claim_anonymous_data(uuid)',
    'public.create_merge_claim()',
    'public.current_kill_switches(text)',
    'public.current_processing_withdrawals()',
    'public.current_processing_withdrawals(text)',
    'public.current_security_notice(text)',
    'public.delete_account()',
    'public.delete_account(boolean)',
    'public.delete_app_data(text)',
    'public.delete_claimed_anonymous_accounts(uuid[])',
    'public.export_account_data()',
    'public.export_account_data_sealed()',
    'public.grant_consent(text,text,text,text,text,text,timestamptz,timestamptz)',
    'public.my_consents(uuid)',
    'public.my_rights_requests()',
    'public.processing_withdrawn_for_me(text,text)',
    'public.register_push_token(text,text)',
    'public.reinstate_account_processing(text)',
    'public.reinstate_account_processing(text,text)',
    'public.revoke_analytics_consent(text,text)',
    'public.revoke_connector_sharing(text)',
    'public.revoke_consent(text,text)',
    'public.submit_rights_request(text)',
    'public.submit_rights_request(text,text)',
    'public.withdraw_account_processing(text)',
    'public.withdraw_account_processing(text,text)',
    'public.withdraw_processing_all_apps(text)'
  ];
  v_sig text;
  v_oid regprocedure;
  v_src text;
  v_def text;
  v_left text;
begin
  foreach v_sig in array c_targets loop
    v_oid := to_regprocedure(v_sig);
    if v_oid is null then
      raise exception 'goodparts-hvp: % no longer exists; update this list', v_sig;
    end if;
    select p.prosrc into v_src from pg_proc p where p.oid = v_oid;
    if position(c_new in v_src) > 0 then
      continue;
    end if;
    if (length(v_src) - length(replace(v_src, c_old, ''))) / length(c_old) <> 1 then
      raise exception 'goodparts-hvp: % does not carry the four-app guard exactly once', v_sig;
    end if;
    v_def := pg_get_functiondef(v_oid);
    if position('$function$' || v_src || '$function$' in v_def) = 0 then
      raise exception 'goodparts-hvp: could not locate the body of % in its definition', v_sig;
    end if;
    -- CREATE OR REPLACE keeps the function's oid, owner, grants and comment.
    execute replace(v_def, '$function$' || v_src || '$function$',
                    '$function$' || replace(v_src, c_old, c_new) || '$function$');
  end loop;

  -- No client-callable definer function may be left on the four-app list: the account-wide class
  -- is exactly the list above.
  select string_agg(p.oid::regprocedure::text, ', ' order by p.oid::regprocedure::text)
    into v_left
    from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.prosecdef
     and position(c_old || ';' in p.prosrc) > 0;
  if v_left is not null then
    raise exception 'goodparts-hvp: definer functions still on the four-app guard: %', v_left;
  end if;
end;
$$;

reset statement_timeout;
reset lock_timeout;
