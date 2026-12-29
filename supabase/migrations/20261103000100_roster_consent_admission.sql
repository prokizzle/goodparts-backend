-- The Roster joins the consent ledger's app registry and delete_app_data (goodparts-uxd, epic
-- goodparts-3gt, decision 038).
--
-- WHY. consent_disclosures_app_check is the schema's one app registry: delete_app_data's p_app list
-- and the deletion-scope manifest are held equal to it (delete_app_data_covers_every_account_table
-- _test.sql, account-deletion-scope.test.mjs). goodparts-hvp let a Roster token past the account RPCs'
-- guard, but their own p_app checks still refused 'roster'. This admits it to the consent ledger and
-- to delete_app_data, so a Roster session can revoke a consent and delete its app data.
--
-- WHAT CHANGES. All of it is additive:
--   1. The registry's five app CHECKs gain 'roster': public.consent_disclosures, public.consents,
--      public.security_notices, public.processing_withdrawals and
--      public.rights_request_withdrawal_history. withdrawals_by_app_test.sql holds all five equal, so
--      they move together. The last three only admit the value: their RPCs still refuse 'roster'
--      until goodparts-3gt.1.
--   2. public.revoke_consent, public.revoke_analytics_consent and public.delete_app_data accept
--      p_app 'roster'. Each body is rewritten in place: only its app list changes.
--   3. public.delete_app_data_roster, and a 'roster' branch in delete_app_data that calls it. The
--      Roster keeps its journal on the phone (goodparts-068) and owns no server table, so the
--      function deletes nothing and returns empty rows. A Roster table added later is assigned in
--      the deletion-scope manifest and deleted here; the coverage tests fail until it is.
--
-- NOT CHANGED. No disclosure rows are seeded: The Roster shows no consent prompt yet (no analytics
-- until goodparts-t2z), as Simple Rituals has none. grant_consent and grant_analytics_consent look
-- the disclosure up, so a 'roster' grant is still refused until a later bead seeds its wording, with
-- Nick's approval. The processing-withdrawal and security-notice RPCs' p_app lists still name four
-- apps (goodparts-3gt.1).
--
-- HOW. Step 2 rewrites each function's current body, as 20261102000100 did: CREATE OR REPLACE from
-- pg_get_functiondef keeps the oid, owner, SECURITY DEFINER, settings, grants and comment. Each
-- anchor must appear exactly once, or the block raises and the migration fails. A body that already
-- admits roster is skipped.
--
-- IDEMPOTENT. Each CHECK is dropped if present and added again NOT VALID, then validated. The DO
-- blocks skip what is done, and the new function is CREATE OR REPLACE.
--
-- LOCKS. Replacing a CHECK takes ACCESS EXCLUSIVE on its table. All five are small. The worker
-- reads processing_withdrawals before analysis, so lock_timeout is 1 s: a busy table fails the
-- apply, and the fix is to re-run it.
--
-- ROLLOUT. No client sends 'roster' to these RPCs yet. Rollback is forward only.

set lock_timeout = '1s';
set statement_timeout = '60s';

-- 1. The consent ledger's app CHECKs ------------------------------------------------------------

alter table public.consent_disclosures
  drop constraint if exists consent_disclosures_app_check,
  add constraint consent_disclosures_app_check check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster'))
  not valid;
alter table public.consent_disclosures
  -- squawk-ignore constraint-missing-not-valid
  validate constraint consent_disclosures_app_check;

alter table public.consents
  drop constraint if exists consents_app_check,
  add constraint consents_app_check check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster'))
  not valid;
alter table public.consents
  -- squawk-ignore constraint-missing-not-valid
  validate constraint consents_app_check;

alter table public.security_notices
  drop constraint if exists security_notices_app_check,
  add constraint security_notices_app_check check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster'))
  not valid;
alter table public.security_notices
  -- squawk-ignore constraint-missing-not-valid
  validate constraint security_notices_app_check;

alter table public.processing_withdrawals
  drop constraint if exists processing_withdrawals_app_check,
  add constraint processing_withdrawals_app_check check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster'))
  not valid;
alter table public.processing_withdrawals
  -- squawk-ignore constraint-missing-not-valid
  validate constraint processing_withdrawals_app_check;

alter table public.rights_request_withdrawal_history
  drop constraint if exists rights_request_withdrawal_history_app_check,
  add constraint rights_request_withdrawal_history_app_check check (app in ('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster'))
  not valid;
alter table public.rights_request_withdrawal_history
  -- squawk-ignore constraint-missing-not-valid
  validate constraint rights_request_withdrawal_history_app_check;

-- 3a. The Roster's per-app delete. Before step 2, which makes delete_app_data call it. -------------

create or replace function public.delete_app_data_roster(p_uid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- No Roster table exists (goodparts-068: the journal stays on the phone). p_uid is unused until
  -- one does.
  perform p_uid;
  return jsonb_build_object('rows', '{}'::jsonb, 'residue', 0);
end;
$$;

-- Callable only through delete_app_data, which runs as its owner, like the other four.
revoke all on function public.delete_app_data_roster(uuid) from public, anon, authenticated, service_role;

-- 2. The p_app lists, rewritten in place -----------------------------------------------------------

do $rewrite$
declare
  c_old constant text := $q$p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals')$q$;
  c_new constant text := $q$p_app not in ('goodparts', 'becomingone', 'meditation', 'simplerituals', 'roster')$q$;
  c_case_old constant text := $q$    when 'simplerituals' then public.delete_app_data_simplerituals(v_uid)
$q$;
  c_case_new constant text := $q$    when 'simplerituals' then public.delete_app_data_simplerituals(v_uid)
    when 'roster'        then public.delete_app_data_roster(v_uid)
$q$;
  v_fn regprocedure;
  v_def text;
begin
  foreach v_fn in array array[
    'public.revoke_consent(text, text)'::regprocedure,
    'public.revoke_analytics_consent(text, text)'::regprocedure,
    'public.delete_app_data(text)'::regprocedure
  ] loop
    v_def := pg_get_functiondef(v_fn);
    if position(c_new in v_def) > 0 then
      continue;
    end if;
    if (length(v_def) - length(replace(v_def, c_old, ''))) / length(c_old) <> 1 then
      raise exception 'goodparts-uxd: % does not carry the four-app p_app list exactly once', v_fn;
    end if;
    v_def := replace(v_def, c_old, c_new);

    if v_fn = 'public.delete_app_data(text)'::regprocedure then
      if (length(v_def) - length(replace(v_def, c_case_old, ''))) / length(c_case_old) <> 1 then
        raise exception 'goodparts-uxd: delete_app_data does not carry the simplerituals branch exactly once';
      end if;
      v_def := replace(v_def, c_case_old, c_case_new);
    end if;

    execute v_def;
  end loop;
end;
$rewrite$;

reset statement_timeout;
reset lock_timeout;
