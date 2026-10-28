-- SIM-230 — private.legacy_identities, the record of which Firebase account a Simple Rituals
-- account was claimed from (ADR 021 D12, §5 "How the claim works", step 4).
--
-- WHY
--   Stage 2's claim-legacy-firebase edge function (SIM-231) verifies a device's Firebase ID token
--   and copies users/{uid} into app_simplerituals.*. It records the Firebase uid it consumed here,
--   so the first claim wins and a second goes down the merge-claim path. app_simplerituals itself
--   was already captured as a migration with owner RLS (20261007000020, GOO-848); production
--   matched it on 2026-10-24 (read-only drift check: no drift, 0 rows, schema not exposed).
--
-- WHAT THIS DOES (Nick, 2026-10-24)
--   1. private.legacy_identities(firebase_uid primary key, user_id, app, claimed_at,
--      source_provider). RLS on with no policies; no grant to anon or authenticated. service_role
--      gets select and insert for SIM-231. It has no USAGE on schema private, so that grant is
--      inert until SIM-231 chooses its path.
--   2. Deleting the account cascades its rows away. The Firestore "migrated" marker, not this
--      row, is what stops a second copy after a deletion.
--   3. claim_anonymous_data re-owns them: the identity follows the account. user_id is not
--      unique (the key is firebase_uid), so a plain re-own cannot conflict. An anchored splice.
--   4. delete_app_data('simplerituals') deletes them and counts them as rows.legacy_identities.
--   5. export_account_data's Simple Rituals section carries them as legacy_identities, the
--      firebase_uid included (Art. 15).
--   delete_app_data_simplerituals and export_account_data_simplerituals are restated from their
--   live bodies with the new table added; their app_simplerituals reads keep the to_regclass
--   guard. The ACL is restated as 20261002000006, 20261002000009 and 20261002000018 left it.
--
-- SAFE BEFORE ANY CLIENT CHANGES
--   Additive: a new empty table no client can reach, one more statement in the claim, and one
--   more key in two JSON results. No shipped app reads rows.legacy_identities or the export's
--   Simple Rituals keys, and no release build of Simple Rituals runs on Supabase.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

-- 1. The table -----------------------------------------------------------------------------------
create table if not exists private.legacy_identities (
  firebase_uid    text primary key check (length(firebase_uid) between 1 and 128),
  user_id         uuid not null references auth.users (id) on delete cascade,
  app             text not null check (app in ('simplerituals')),
  claimed_at      timestamptz not null default now(),
  source_provider text not null check (source_provider in ('anonymous', 'apple'))
);

create index if not exists legacy_identities_user_id_idx on private.legacy_identities (user_id);

alter table private.legacy_identities enable row level security;

revoke all on table private.legacy_identities from public, anon, authenticated, service_role;
grant select, insert on table private.legacy_identities to service_role;

comment on table private.legacy_identities is
  'SIM-230 / ADR 021 D12: the Firebase uid a Simple Rituals account was claimed from, written by '
  'claim-legacy-firebase (SIM-231). The first claim of a firebase_uid wins. RLS on with no policies, '
  'no client grants. Cascades with the account, re-owned by claim_anonymous_data, deleted by '
  'delete_app_data(''simplerituals''), exported in export_account_data''s Simple Rituals section.';

-- 2. The claim re-owns them ------------------------------------------------------------------------
do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_anchor constant text :=
    E'  -- GOO-1040: a resynthesis queued by a single-entry delete follows the parts and persons it\n';
  v_splice constant text :=
       E'  -- SIM-230: a Simple Rituals account''s legacy Firebase identity follows the account.\n'
    || E'  update private.legacy_identities set user_id = v_uid where user_id = v_anon;\n'
    || v_anchor;
begin
  if position('update private.legacy_identities set user_id = v_uid' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'claim_anonymous_data: the resynthesis anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_splice);
end
$$;

-- 3. delete_app_data('simplerituals') deletes them -------------------------------------------------
create or replace function public.delete_app_data_simplerituals(p_uid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows jsonb := jsonb_build_object('completions', 0, 'rituals', 0, 'profile', 0, 'legacy_identities', 0);
  v_n bigint;
begin
  -- SIM-230: created by the migration that adds it, so it is there on every stack.
  delete from private.legacy_identities where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('legacy_identities', v_n);

  if to_regclass('app_simplerituals.rituals') is null
     or to_regclass('app_simplerituals.completions') is null
     or to_regclass('app_simplerituals.profile') is null then
    return jsonb_build_object('rows', v_rows, 'residue', 0);
  end if;

  execute 'delete from app_simplerituals.completions where user_id = $1' using p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('completions', v_n);
  execute 'delete from app_simplerituals.rituals where user_id = $1' using p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('rituals', v_n);
  execute 'delete from app_simplerituals.profile where user_id = $1' using p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('profile', v_n);
  return jsonb_build_object('rows', v_rows, 'residue', 0);
end;
$$;
revoke all on function public.delete_app_data_simplerituals(uuid) from public, anon, authenticated, service_role;

-- 4. export_account_data carries them ----------------------------------------------------------------
create or replace function public.export_account_data_simplerituals(p_uid uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_rituals jsonb := '[]'::jsonb;
  v_completions jsonb := '[]'::jsonb;
  v_profile jsonb;
  v_legacy jsonb;
begin
  -- SIM-230: which Firebase account this one was claimed from, the uid included (Art. 15).
  select coalesce(jsonb_agg(jsonb_build_object(
           'firebase_uid', l.firebase_uid, 'app', l.app, 'claimed_at', l.claimed_at,
           'source_provider', l.source_provider) order by l.claimed_at, l.firebase_uid), '[]'::jsonb)
    into v_legacy
    from private.legacy_identities l where l.user_id = p_uid;

  if to_regclass('app_simplerituals.rituals') is null
     or to_regclass('app_simplerituals.completions') is null
     or to_regclass('app_simplerituals.profile') is null then
    return jsonb_build_object('rituals', v_rituals, 'completions', v_completions, 'profile', null,
                              'legacy_identities', v_legacy);
  end if;

  execute 'select coalesce(jsonb_agg(to_jsonb(t) order by t.created_at, t.id), ''[]''::jsonb) '
          'from app_simplerituals.rituals t where t.user_id = $1'
     into v_rituals using p_uid;
  execute 'select coalesce(jsonb_agg(to_jsonb(t) order by t.date_id, t.time_of_day), ''[]''::jsonb) '
          'from app_simplerituals.completions t where t.user_id = $1'
     into v_completions using p_uid;
  execute 'select to_jsonb(t) from app_simplerituals.profile t where t.user_id = $1'
     into v_profile using p_uid;
  return jsonb_build_object('rituals', v_rituals, 'completions', v_completions, 'profile', v_profile,
                            'legacy_identities', v_legacy);
end;
$$;
revoke all on function public.export_account_data_simplerituals(uuid) from public, anon, authenticated, service_role;

reset lock_timeout;
reset statement_timeout;
