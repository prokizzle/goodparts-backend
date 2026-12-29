-- The complete client grant surface, asserted exactly (GOO-656, GOO-657).
--
-- WHY EXACT. Supabase's default privileges grant anon and authenticated every table verb
-- (`arwdDxtm`) and EXECUTE on every function created in schema public. So the hole this
-- closes is not a one-off: every future `create table` or `create function` is born with
-- it, and a migration that forgets its revoke re-opens it silently. The earlier guards
-- asserted one verb at a time and so could not see the verbs nobody thought to name --
-- TRUNCATE, which RLS does not govern, and MAINTAIN, which information_schema does not
-- report. These read aclexplode(relacl) directly and compare against the whole intended
-- surface, in both directions:
--
--   * a privilege the clients hold that is not listed below fails the build, whoever added
--     it -- including Supabase's default grant on a table a new migration forgot to revoke;
--   * a privilege listed below that the clients no longer hold fails the build too, because
--     an over-revoke breaks every shipped app bundle at once with no per-client rollback.
--
-- WHEN THIS FAILS on a new table or function: decide what the client roles should hold,
-- write the revokes/grants in the migration that creates it, and add exactly those rows
-- here. Every row is a claim about the product, so each block says why it exists.
--
-- WHAT THIS CANNOT SEE: production. It runs on a stack built from these migrations, and the
-- four owner policies GOO-656 dropped were created out of band -- they never existed on such a
-- stack. scripts/check-grant-drift.mjs covers that side (GOO-658): it extracts this file's
-- set_eq queries and expected rows, and section 3b's sequence view (expected: no rows), runs
-- the queries against production through the read-only Management API endpoint every day, and
-- fails on any difference. So the rows below are the expected state for BOTH checks, and
-- changing one changes the other. Keep every
-- actual-side query schema-agnostic: it runs as supabase_read_only_user in production.
--
-- Extension-owned objects are excluded by pg_depend, not by name: the test runner installs
-- pgTAP into public, and its views arrive carrying the same default grants.
begin;
select plan(27);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now()),
  ('b2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'bob@test.dev', now(), now());

-- ---------------------------------------------------------------------------
-- 1. Table-level privileges.
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select c.relname::text,
            (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end)::text,
            a.privilege_type::text
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      cross join lateral aclexplode(c.relacl) a
      where n.nspname = 'public'
        and c.relkind in ('r', 'p', 'v', 'm')
        -- grantee 0 is PUBLIC, which every role inherits, anon and authenticated included.
        -- A GRANT ... TO PUBLIC reopens the client surface as surely as a named grant.
        and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated'))
        and not exists (select 1 from pg_depend d
                         where d.classid = 'pg_class'::regclass and d.objid = c.oid
                           and d.deptype = 'e') $$,
  $$ values
       -- GoodParts user tables: SELECT only, for reads, embeds and Realtime. Every write is
       -- a SECURITY DEFINER RPC. authenticated's SELECT is also read by callers that are not
       -- the app: search_entries_1024 is SECURITY INVOKER, and the suggest-part-names edge
       -- function reads parts and entry_parts with the caller's JWT.
       ('entries',            'authenticated', 'SELECT'),
       ('parts',              'authenticated', 'SELECT'),
       ('persons',            'authenticated', 'SELECT'),
       ('entry_parts',        'authenticated', 'SELECT'),
       ('entry_persons',      'authenticated', 'SELECT'),
       ('forecasts',          'authenticated', 'SELECT'),
       ('memory',             'authenticated', 'SELECT'),
       ('part_relationships', 'authenticated', 'SELECT'),
       ('part_relationship_evidence', 'authenticated', 'SELECT'),
       ('insights',           'authenticated', 'SELECT'),
       ('insight_parts',      'authenticated', 'SELECT'),
       ('insight_entries',    'authenticated', 'SELECT'),
       ('prompts',            'authenticated', 'SELECT'),
       ('profiles',           'authenticated', 'SELECT'),
       -- GOO-785: part suggestions from a journal export. Written by the worker only; the user
       -- confirms and dismisses through the RPCs below. The status view is security_invoker, so
       -- the three tables' owner policies govern what it returns.
       ('part_suggestion_runs',        'authenticated', 'SELECT'),
       ('part_suggestion_run_entries', 'authenticated', 'SELECT'),
       ('part_suggestions',            'authenticated', 'SELECT'),
       ('part_suggestion_run_status',  'authenticated', 'SELECT'),
       -- anon holds nothing on the app tables. Its SELECT stayed only for auth.ts
       -- currentSessionEntryCount, which ran without a session; once that stopped sending the
       -- request, 20260926000001 revoked it (GOO-660). Because this list is exact, a returning
       -- anon grant fails here.
       -- BecomingOne and App B: shared catalogs are read-only. BecomingOne's per-user tables
       -- take direct client DML by design (20260622000001): DELETE is table-level, INSERT and
       -- UPDATE column-scoped (asserted below). App B's keep SELECT and DELETE only, for export,
       -- counts, delete and claim; …_meditation_practice_writes_revoked.sql revoked INSERT and UPDATE.
       ('meditations',                'authenticated', 'SELECT'),
       ('chunks',                     'authenticated', 'SELECT'),
       ('courses',                    'authenticated', 'SELECT'),
       ('reflections',                'authenticated', 'SELECT'),
       ('reflections',                'authenticated', 'DELETE'),
       ('meditation_sessions',        'authenticated', 'SELECT'),
       ('meditation_sessions',        'authenticated', 'DELETE'),
       ('meditation_meditations',         'authenticated', 'SELECT'),
       ('meditation_chunks',              'authenticated', 'SELECT'),
       ('meditation_courses',             'authenticated', 'SELECT'),
       ('meditation_course_sessions',     'authenticated', 'SELECT'),
       ('meditation_talks',               'authenticated', 'SELECT'),
       ('meditation_reflections',         'authenticated', 'SELECT'),
       ('meditation_reflections',         'authenticated', 'DELETE'),
       ('meditation_meditation_sessions', 'authenticated', 'SELECT'),
       ('meditation_meditation_sessions', 'authenticated', 'DELETE')
       -- Deliberately absent, and the reason this file exists: every verb on rate_limits,
       -- parts_knowledge_base, pipeline_jobs, rc_webhook_events, llm_calls,
       -- worker_job_runs and its worker_job_stats view (GOO-971),
       -- worker_host_samples and its worker_host_daily view (GOO-995),
       -- account_merge_claims, part_merge_history and entry_imports, which are server-only
       -- (entry_imports is reachable only through import_entries, GOO-620, and holds nothing
       -- for anon either); and INSERT, TRUNCATE and MAINTAIN on everything.
  $$,
  'the client roles hold exactly the table privileges the product needs, and no others'
);

-- ---------------------------------------------------------------------------
-- 2. Column-level privileges. Invisible in the table-level view, and removed along with a
--    table-level revoke of the same verb -- which is why GOO-656 never names UPDATE on
--    insights or profiles.
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select c.relname::text, att.attname::text,
            (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end)::text,
            a.privilege_type::text
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       join pg_attribute att on att.attrelid = c.oid and att.attnum > 0
                            and not att.attisdropped and att.attacl is not null
      cross join lateral aclexplode(att.attacl) a
      where n.nspname = 'public'
        and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated'))
        and not exists (select 1 from pg_depend d
                         where d.classid = 'pg_class'::regclass and d.objid = c.oid
                           and d.deptype = 'e') $$,
  $$ values
       -- The app's only direct write, in every version since the first Supabase commit.
       ('insights', 'is_read', 'authenticated', 'UPDATE'),
       -- The billing lock: these four and no others, so trial_entries_used and
       -- subscription_status stay server-owned (rls_test.sql).
       ('profiles', 'display_name',          'authenticated', 'UPDATE'),
       ('profiles', 'fcm_token',             'authenticated', 'UPDATE'),
       ('profiles', 'notifications_enabled', 'authenticated', 'UPDATE'),
       ('profiles', 'time_zone',             'authenticated', 'UPDATE')
       -- BecomingOne and App B hold none. Their practice data stays on the phone: App B since the practice-writes revoke
       -- (…_meditation_practice_writes_revoked.sql), BecomingOne since goodparts-eg0
       -- (…_becomingone_practice_writes_revoked.sql). No client inserts or updates reflections,
       -- meditation_sessions, meditation_reflections or meditation_meditation_sessions.
  $$,
  'the client roles hold exactly the column privileges the product needs, and no others'
);

-- ---------------------------------------------------------------------------
-- 3. SECURITY DEFINER functions the clients can execute. A definer function bypasses RLS,
--    so its own auth.uid() check IS the access control; one that takes the account from an
--    argument instead is a cross-account door (GOO-657).
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select p.oid::regprocedure::text, r.role::text
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      -- One row per (function, role), so each client role is compared on its own. The
      -- effective-privilege check already counts EXECUTE held through PUBLIC.
      cross join (values ('anon'), ('authenticated')) as r(role)
      where n.nspname = 'public'
        and p.prosecdef
        and has_function_privilege(r.role, p.oid, 'execute')
        and not exists (select 1 from pg_depend d
                         where d.classid = 'pg_proc'::regclass and d.objid = p.oid
                           and d.deptype = 'e') $$,
  $$ values
       -- Every one is authenticated-only. None is callable by anon: the merge-claim pair is
       -- called only after requireSupabaseSession(), and an anonymous SESSION runs as
       -- `authenticated` -- the `anon` role is a request with no JWT at all.
       -- GOO-867: the caller's own random PostHog distinct id, from auth.uid(), pinned.
       ('analytics_identity()',                              'authenticated'),
       ('claim_anonymous_data(uuid)',                        'authenticated'),
       ('create_merge_claim()',                              'authenticated'),
       ('consume_mcp_entry_read()',                          'authenticated'),
       ('delete_account()',                                  'authenticated'),
       ('delete_account(boolean)',                           'authenticated'),  -- GOO-1046: answers the provider statuses
       -- GOO-835: one app's data, keyed on auth.uid(), pinned, under the account lock. Its four
       -- per-app functions and the residue helper hold no client grant.
       ('delete_app_data(text)',                             'authenticated'),
       -- Authorised by the claim token, not by ownership: the claim row records anon_user_id
       -- and nothing about its destination, so only the device knows which anonymous accounts
       -- were owed to the caller (GOO-580). Same authenticated-only reach as its sibling
       -- claim_anonymous_data, and it refuses any token whose account is not still anonymous.
       ('delete_claimed_anonymous_accounts(uuid[])',          'authenticated'),
       ('delete_part(uuid)',                                 'authenticated'),
       -- GOO-1041: the user deletes one of their people and its mention rows.
       ('delete_person(uuid)',                               'authenticated'),
       ('get_undoable_merge(uuid)',                          'authenticated'),
       ('merge_parts(uuid,uuid,text,text)',                  'authenticated'),
       ('merge_persons(uuid,uuid,text)',                     'authenticated'),
       ('reanalyze_entry(uuid)',                             'authenticated'),
       -- GOO-1040: single-entry delete. Each takes the account from auth.uid(), asserts the
       -- expected caller, refuses a connector token and takes the account lock.
       -- begin_entry_delete's grant is PR3's own migration, merged only after the PR2 worker
       -- is deployed and verified (decision 032, rollout).
       ('begin_entry_delete(uuid)',                          'authenticated'),
       ('cancel_entry_delete(uuid)',                         'authenticated'),
       ('delete_entry(uuid)',                                'authenticated'),
       -- GOO-1050: the stamp-token forms, so a delete clears only a stamp its own begin set.
       ('begin_entry_delete(uuid,uuid)',                     'authenticated'),
       ('cancel_entry_delete(uuid,uuid)',                    'authenticated'),
       -- GOO-1052: when each stamp was last begun, for the launch sweep's grace. Ids and times only.
       ('entry_delete_latest_begins()',                      'authenticated'),
       ('verify_entry_deleted(uuid)',                        'authenticated'),
       -- GOO-596: an entry's provenance facts. Ids, booleans and times; GoodParts only.
       ('entry_provenance(uuid)',                            'authenticated'),
       -- GOO-596: the phone's report of how a take was transcribed. Own entries, null route only.
       ('record_entry_audio_route(uuid,text)',               'authenticated'),
       -- GOO-894: the connector's disclosure log. Connector sessions only; writes auth.uid().
       ('record_mcp_disclosure(text,uuid[],timestamp with time zone)', 'authenticated'),
       -- GOO-683. The account holder's own withdrawal controls. All three take the account
       -- from auth.uid(); the operator and drain siblings
       -- (operator_withdraw_account_processing, record_withdrawal_effective) and the shared
       -- predicate has_withdrawn_processing take a uid argument instead and so are
       -- deliberately absent here -- they hold no client grant at all.
       ('current_processing_withdrawals()',                  'authenticated'),
       ('active_processing_withdrawals(uuid)',                'authenticated'),
       -- The zero-argument form is COMPATIBILITY (20260923000007), not a second door. It
       -- derives the caller from auth.uid() and delegates to the parameterized one, so it is
       -- no weaker; it exists because web and app bundles deploy independently of the
       -- migrations and 20260923000004's bare drop would have 42883'd every already-shipped
       -- caller. Delete this line when the signature goes.
       ('active_processing_withdrawals()',                    'authenticated'),
       ('reinstate_account_processing(text)',                'authenticated'),
       ('withdraw_account_processing(text)',                 'authenticated'),
       -- GOO-836: the same doors per app. The one-argument forms above are GoodParts'. Each takes
       -- the account from auth.uid(); the three-argument has_withdrawn_processing and the
       -- five-argument operator path take a uid and hold no client grant.
       ('active_processing_withdrawals(uuid,text)',          'authenticated'),
       ('current_processing_withdrawals(text)',              'authenticated'),
       ('reinstate_account_processing(text,text)',           'authenticated'),
       ('withdraw_account_processing(text,text)',            'authenticated'),
       ('withdraw_processing_all_apps(text)',                'authenticated'),
       -- The predicate of the BecomingOne and App B *_collection_withdrawn policies. It answers
       -- only about auth.uid(), so a client can ask only about itself.
       ('processing_withdrawn_for_me(text,text)',            'authenticated'),
       -- GOO-668 C3: the requester's own door to the rights record. Both take the account from
       -- auth.uid() and assert the expected caller; the table and the operator RPCs stay closed.
       ('my_rights_requests()',                              'authenticated'),
       ('submit_rights_request(text)',                       'authenticated'),
       -- GOO-900: the same door from goodparts-web (channel web), and the web export's answer,
       -- which marks only the caller's own pending web export.
       ('submit_rights_request(text,text)',                  'authenticated'),
       ('complete_web_export(text,boolean)',                 'authenticated'),
       -- GOO-893: the consent ledger's three doors. Each takes the account from auth.uid() and
       -- asserts the expected caller; the tables, the registry and both trigger functions stay
       -- closed. revoke_consent's collection and sharing kinds go through
       -- withdraw_account_processing, so it opens no second withdrawal door.
       ('grant_consent(text,text,text,text,text,text,timestamp with time zone,timestamp with time zone)', 'authenticated'),
       ('my_consents(uuid)',                                 'authenticated'),
       ('revoke_consent(text,text)',                         'authenticated'),
       -- GOO-914: where legal notices go. Each takes the account from auth.uid(), asserts the
       -- expected caller, binds p_app to the claim and refuses a connector token; the contact
       -- table stays in private.
       ('set_notice_contact(text,text,text,text,text,timestamp with time zone)', 'authenticated'),
       ('my_notice_contact(text)',                           'authenticated'),
       ('clear_notice_contact(text)',                        'authenticated'),
       -- GOO-969: turning analytics off, with its answer. Takes the account from auth.uid(),
       -- asserts the expected caller, refuses a connector token and files no withdrawal.
       ('revoke_analytics_consent(text,text)',               'authenticated'),
       -- GOO-901: records an in-app ChatGPT disconnect. Stamps only the caller's own
       -- web_oauth_consent sharing rows, asserts the expected caller and refuses a connector
       -- token; it is not a withdrawal door.
       ('revoke_connector_sharing(text)',                  'authenticated'),
       -- GOO-892: the account export. Reads by auth.uid() alone, asserts the expected caller and
       -- refuses a connector token; it writes nothing.
       ('export_account_data()',                             'authenticated'),
       -- GOO-1153: the same export with each sealed sibling kept, for the vault to open under
       -- the caller's key. Made from export_account_data()'s body: the same reads and refusals.
       ('export_account_data_sealed()',                      'authenticated'),
       -- GOO-935: the liveness predicate the *_connector_session_live policies call. It answers
       -- only about the caller's own token (auth.jwt(), auth.uid()) and returns a boolean.
       ('connector_session_live()',                          'authenticated'),
       -- GOO-1170: the liveness predicate objects_session_live calls for every token. It answers
       -- only about the caller's own token (auth.jwt(), auth.uid()) and returns a boolean.
       ('app_session_live()',                                'authenticated'),
       -- GOO-913: the in-app security notice's two doors. Both take the account from auth.uid()
       -- and assert the expected caller; both tables and the operator RPCs stay closed.
       ('ack_security_notice(bigint)',                       'authenticated'),
       ('current_security_notice(text)',                     'authenticated'),
       -- GOO-1019: the kill switches' read. Takes no account; auth.uid() only gates the call, and the
       -- table itself stays closed to clients.
       ('current_kill_switches(text)',                       'authenticated'),
       ('register_live_activity_token(text)',                'authenticated'),
       ('register_push_token(text,text)',                    'authenticated'),
       ('related_parts_for_mention(uuid,integer)',           'authenticated'),
       -- GOO-603: the look-back push opt-in.
       ('set_part_month_push(boolean,text)',                 'authenticated'),
       ('set_part_overrides(uuid,role_category,text)',            'authenticated'),
       -- GOO-953: owner-scoped system relationship reads and corrections.
       ('system_edges()',                                  'authenticated'),
       ('system_edges_for_part(uuid)',                     'authenticated'),
       ('set_part_relationship_verdict(uuid,text)',        'authenticated'),
       -- GOO-745: the read half of go-deeper consent, so the part screen can show the state.
       ('get_part_depth_consent(uuid)',                           'authenticated'),
       ('set_part_depth_consent(uuid,text)',                      'authenticated'),
       -- GOO-607: part_visits has no client table privileges; these are its only doors. The
       -- create is gated on collection withdrawal, the list is a read and stays open.
       ('create_visit(text,uuid,text,timestamp with time zone,timestamp with time zone,text,text,text,text,uuid)', 'authenticated'),
       -- GOO-1121 11b-3: the sealed forms of the Visit and the relationship edit, for the vault's routes (11b-4).
       ('create_visit_sealed(text,uuid,text,timestamp with time zone,timestamp with time zone,text,text,text,text,uuid,integer,bytea,bytea)', 'authenticated'),
       ('update_person_relationship_sealed(uuid,text,integer,bytea)', 'authenticated'),
       -- GOO-706: p_kind (20260926000011) replaced the two-argument list_visits; no overload.
       ('list_visits(uuid,integer,text)',                         'authenticated'),
       ('rename_part(uuid,text)',                            'authenticated'),
       -- GOO-1145: the sealed forms of the part name edits, for the vault's routes (PR4c).
       ('rename_part_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],text[])', 'authenticated'),
       ('merge_parts_sealed(uuid,uuid,text,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,bytea,text[],text)', 'authenticated'),
       ('confirm_part_suggestion_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea)', 'authenticated'),
       -- GOO-1034 PR0: the reads the vault needs that RLS cannot serve; called by the vault's routes (PR1).
       ('vault_insights(integer,timestamp with time zone,uuid)', 'authenticated'),
       ('vault_insight(uuid)',                               'authenticated'),
       ('vault_system_edges(uuid)',                          'authenticated'),
       ('vault_undoable_merge(uuid)',                        'authenticated'),
       ('vault_related_parts_for_mention(uuid,integer)',     'authenticated'),
       ('vault_list_visits(uuid,integer,text)',              'authenticated'),
       -- GOO-1165: the findings route's insight references, sealed-only insights included.
       ('vault_entry_insight_refs(uuid)',                    'authenticated'),
       -- GOO-785: the only door from a part suggestion to a parts row, and the two ways to decline.
       ('confirm_part_suggestion(uuid,text)',                'authenticated'),
       ('dismiss_part_suggestion(uuid)',                     'authenticated'),
       ('dismiss_part_suggestion_run(uuid)',                 'authenticated'),
       ('rename_person(uuid,text)',                          'authenticated'),
       -- GOO-1145: the sealed forms of the person name edits, for the vault's routes (PR4c).
       ('rename_person_sealed(uuid,text,integer,bytea,bytea,bytea[],bytea,bytea[],bytea,text[])', 'authenticated'),
       ('merge_persons_sealed(uuid,uuid,text,integer,bytea,bytea[],bytea,bytea,text[],text)', 'authenticated'),
       ('resolve_prompt(uuid,text)',                         'authenticated'),
       ('seed_prompts(text,text)',                           'authenticated'),
       -- GOO-620 PR 3: the Day-Zero import, one per account. Granted only once the worker
       -- revision with the import lane was serving; an older worker runs an import through the
       -- whole take pipeline. An anonymous session imports as authenticated (017's main flow).
       ('import_entries(text,jsonb,text)',                   'authenticated'),
       -- GOO-1121 11b-2: the sealed form of the import, for the vault's route (11b-4).
       ('import_entries_sealed(text,jsonb,text,integer,bytea[],text[])', 'authenticated'),
       ('submit_audio_entry(text,numeric,uuid,text,uuid)',   'authenticated'),
       -- GOO-786: the letter doors. Each calls the admit above it unchanged, then stamps the
       -- addressee after validating it against the caller's own roster.
       ('submit_audio_letter_entry(text,numeric,uuid,text,uuid,text,uuid,uuid,text)', 'authenticated'),
       ('submit_entry(text,numeric,uuid,text,text,uuid)',    'authenticated'),
       ('submit_entry(text,numeric,uuid)',                   'authenticated'),
       ('submit_letter_entry(text,numeric,uuid,text,text,uuid,text,uuid,uuid,text)', 'authenticated'),
       -- GOO-1121: the sealed forms of the entry submits, for the vault's routes (11b-4).
       ('submit_entry_sealed(text,numeric,uuid,text,text,uuid,integer,bytea)', 'authenticated'),
       ('submit_letter_entry_sealed(text,numeric,uuid,text,text,uuid,text,uuid,uuid,text,integer,bytea,bytea,text)', 'authenticated'),
       ('submit_audio_letter_entry_sealed(text,numeric,uuid,text,uuid,text,uuid,uuid,text,integer,bytea,text)', 'authenticated'),
       ('undo_merge(uuid)',                                  'authenticated'),
       ('update_person_relationship(uuid,text)',             'authenticated')
  $$,
  'the clients can execute exactly the SECURITY DEFINER functions they call, and no others'
);

-- A HEURISTIC BACKSTOP, NOT THE GATE. No assertion can prove statically that a function uses
-- auth.uid() for ownership rather than merely mentioning it; a dead branch would satisfy this.
-- The gate is the exact allowlist above: a new client-callable definer function fails the build
-- until someone adds it there by hand, which is the moment its ownership check gets read.
-- Per-RPC cross-account behaviour is proven in each RPC's own test file. What this catches is
-- the GOO-657 shape -- a definer function whose body never consults auth.uid() at all -- and
-- it strips comments first, so a mention in a comment does not count.
select is_empty(
  $$ select p.oid::regprocedure::text
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
        and p.prosecdef
        and has_function_privilege('authenticated', p.oid, 'execute')
        and regexp_replace(regexp_replace(p.prosrc, '/\*.*?\*/', '', 'g'), '--[^\n]*', '', 'g')
            not ilike '%auth.uid()%'
        -- The three-argument submit_entry is a SQL wrapper that delegates to the
        -- six-argument one, which checks auth.uid() and charges quota itself.
        and p.oid::regprocedure::text <> 'submit_entry(text,numeric,uuid)' $$,
  'every client-callable SECURITY DEFINER function references auth.uid() in code, not only in a comment'
);

-- ---------------------------------------------------------------------------
-- 3b. Sequences (GOO-995, GOO-1001). Supabase's default privileges also grant the client roles
--     SELECT, USAGE and UPDATE on every new sequence, and section 1 does not look at sequences:
--     a client could read a counter (a row count of a table it cannot see) or advance it (burn
--     ids) with no right on the table at all. No client needs any of them: an insert into a
--     GENERATED identity column draws its value without the inserting role holding USAGE on the
--     sequence (proved in section 5), and every client write goes through a SECURITY DEFINER RPC
--     anyway. So the rule is not a list of names but EVERY sequence in public, found from the
--     catalog, so a new table whose migration forgets the revoke fails here.
--
--     service_role is held to the same rule (GOO-1001 review). The default privileges grant it
--     the same three privileges, and no server writer needs them: the worker connects as postgres
--     (the owner), the server-side writers are SECURITY DEFINER functions owned by postgres, and
--     an identity insert as service_role works without USAGE (section 5a). So a leaked service
--     key gets no counter to read or burn either.
--
--     scripts/check-grant-drift.mjs runs this view's query, inlined, against production every
--     day and reports every row it returns, so the role list and the ALLOWLIST below are its
--     expectation too: change them here and the drift check follows. Keep the view's shape
--     (one statement, the ALLOWLIST as `c.relname <> all (array[...])`); the script refuses to
--     run rather than guess if it cannot find either.
--
--     The query lives in a temporary view so the probe below can run the very same text against
--     a sequence that does carry the default grant. A temporary view is dropped at rollback.
-- ---------------------------------------------------------------------------
create temporary view client_sequence_grants as
select c.relname::text as relname,
       (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end)::text as grantee,
       a.privilege_type::text as privilege_type
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
 cross join lateral aclexplode(c.relacl) a
 where n.nspname = 'public'
   and c.relkind = 'S'
   and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated', 'service_role'))
   -- Extension members are not ours to grant (the pgTAP install lands in public).
   and not exists (select 1 from pg_depend d
                    where d.classid = 'pg_class'::regclass and d.objid = c.oid
                      and d.deptype = 'e')
   -- ALLOWLIST: a sequence one of these roles legitimately needs, each with its reason. None does,
   -- and none should; add a name here only with a comment saying why.
   and c.relname <> all (array[]::text[]);

select is_empty(
  $$ select relname, grantee, privilege_type from client_sequence_grants $$,
  'PUBLIC and the API roles hold nothing on any sequence in public (GOO-995, GOO-1001)'
);

-- The guard is not vacuous: it sees every sequence in public, not a list of names. A table
-- created the way a forgetful migration would create one is born with the default grant, and the
-- same query finds it. Dropped at once; the whole file rolls back regardless.
create table public.goo1001_sequence_probe (id bigint generated always as identity primary key);
select ok(
  exists (select 1 from client_sequence_grants
           where relname = 'goo1001_sequence_probe_id_seq' and grantee in ('anon', 'authenticated')),
  'the sequence guard finds a new identity sequence that kept the default client grant'
);
select ok(
  exists (select 1 from client_sequence_grants
           where relname = 'goo1001_sequence_probe_id_seq' and grantee = 'service_role'),
  'the sequence guard finds the default service_role grant on a new identity sequence'
);
drop table public.goo1001_sequence_probe;

-- ---------------------------------------------------------------------------
-- 4. The server-only tables carry no client policy. part_merge_history_owner is versioned
--    and deliberate, and inert once its grants are gone.
-- ---------------------------------------------------------------------------
select is_empty(
  $$ select policyname::text from pg_policies
      where schemaname = 'public'
        and tablename in ('rate_limits', 'parts_knowledge_base', 'pipeline_jobs',
                          'rc_webhook_events', 'llm_calls', 'account_merge_claims',
                          'entry_imports', 'worker_job_runs',
                          'worker_host_samples') $$,
  'the server-only tables carry no policy a client could match'
);

-- ---------------------------------------------------------------------------
-- 4b. Every policy in public, exactly (GOO-658). A policy is half of what a client can reach: the
--     four FOR ALL owner policies GOO-656 dropped existed in production and in no migration, and
--     a grant only became a live quota reset because one of them matched. Asserted by name,
--     table, command, roles and permissiveness -- not by predicate text, which renders
--     differently across PostgreSQL versions. scripts/check-grant-drift.mjs runs this same query
--     against production daily and diffs it against these rows, so a policy created out of
--     band is caught within a day rather than in the next audit. The four RESTRICTIVE ALL rows are
--     GOO-834's: they AND onto owner_all and refuse the ChatGPT connector's token (client_id). The
--     seventeen RESTRICTIVE ALL *_connector_session_live rows are GOO-935's: they refuse a connector
--     token whose OAuth session is gone (connector_session_liveness_test.sql). The
--     eight RESTRICTIVE INSERT/UPDATE rows are GOO-836's: they refuse new BecomingOne and App B
--     records while the caller has withdrawn collection in that app. The twenty-two RESTRICTIVE
--     ALL *_app_scope rows (and storage's objects_entry_audio_app_scope) are GOO-854's report-only
--     app policies: a token whose app claim is set must be the table's owner app
--     (app_scope_policies_test.sql).
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select tablename::text, policyname::text, cmd::text, array_to_string(roles, ',')::text, permissive::text
       from pg_policies
      where schemaname = 'public' $$,
  $$ values
       ('chunks',                     'chunks_read',                          'SELECT', 'authenticated', 'PERMISSIVE'),
       ('courses',                    'courses_read',                         'SELECT', 'authenticated', 'PERMISSIVE'),
       ('entries',                    'entries_owner_all',                    'ALL', 'authenticated', 'PERMISSIVE'),
       ('entries',                    'entries_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('entries',                    'entries_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('entry_parts',                'entry_parts_owner_all',                'ALL', 'authenticated', 'PERMISSIVE'),
       ('entry_parts',                'entry_parts_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('entry_parts',                'entry_parts_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('entry_persons',              'entry_persons_owner_all',              'ALL', 'authenticated', 'PERMISSIVE'),
       ('entry_persons',              'entry_persons_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('entry_persons',              'entry_persons_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('forecasts',                  'forecasts_owner_all',                  'ALL', 'authenticated', 'PERMISSIVE'),
       ('forecasts',                  'forecasts_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('forecasts',                  'forecasts_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('insight_entries',            'insight_entries_select_own',           'SELECT', 'authenticated', 'PERMISSIVE'),
       ('insight_entries',            'insight_entries_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('insight_entries',            'insight_entries_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('insight_parts',              'insight_parts_select_own',             'SELECT', 'authenticated', 'PERMISSIVE'),
       ('insight_parts',              'insight_parts_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('insight_parts',              'insight_parts_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('insights',                   'insights_select_own',                  'SELECT', 'authenticated', 'PERMISSIVE'),
       ('insights',                   'insights_update_isread',               'UPDATE', 'authenticated', 'PERMISSIVE'),
       ('insights',                   'insights_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('insights',                   'insights_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_sessions',        'meditation_sessions_owner_all',        'ALL', 'authenticated', 'PERMISSIVE'),
       ('meditation_sessions',        'meditation_sessions_no_oauth_client',  'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_sessions',        'meditation_sessions_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_sessions',        'meditation_sessions_insert_collection_withdrawn', 'INSERT', 'authenticated', 'RESTRICTIVE'),
       ('meditation_sessions',        'meditation_sessions_update_collection_withdrawn', 'UPDATE', 'authenticated', 'RESTRICTIVE'),
       ('meditations',                'meditations_read',                     'SELECT', 'authenticated', 'PERMISSIVE'),
       ('memory',                     'memory_owner_all',                     'ALL', 'authenticated', 'PERMISSIVE'),
       ('memory',                     'memory_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('memory',                     'memory_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_merge_history',         'part_merge_history_owner',             'ALL', 'public', 'PERMISSIVE'),
       ('part_merge_history',         'part_merge_history_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_merge_history',         'part_merge_history_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_suggestion_run_entries', 'part_suggestion_run_entries_select_own', 'SELECT', 'authenticated', 'PERMISSIVE'),
       ('part_suggestion_run_entries', 'part_suggestion_run_entries_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_suggestion_run_entries', 'part_suggestion_run_entries_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_suggestion_runs',       'part_suggestion_runs_select_own',      'SELECT', 'authenticated', 'PERMISSIVE'),
       ('part_suggestion_runs',       'part_suggestion_runs_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_suggestion_runs',       'part_suggestion_runs_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_suggestions',           'part_suggestions_select_own',          'SELECT', 'authenticated', 'PERMISSIVE'),
       ('part_suggestions',           'part_suggestions_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_suggestions',           'part_suggestions_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_relationships',         'part_relationships_owner_all',         'ALL', 'authenticated', 'PERMISSIVE'),
       ('part_relationships',         'part_relationships_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_relationships',         'part_relationships_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_relationship_evidence', 'part_relationship_evidence_select_own',      'SELECT', 'authenticated', 'PERMISSIVE'),
       ('part_relationship_evidence', 'part_relationship_evidence_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('part_relationship_evidence', 'part_relationship_evidence_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('parts',                      'parts_owner_all',                      'ALL', 'authenticated', 'PERMISSIVE'),
       ('parts',                      'parts_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('parts',                      'parts_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('persons',                    'persons_owner_all',                    'ALL', 'authenticated', 'PERMISSIVE'),
       ('persons',                    'persons_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('persons',                    'persons_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('profiles',                   'profiles_insert_own',                  'INSERT', 'authenticated', 'PERMISSIVE'),
       ('profiles',                   'profiles_select_own',                  'SELECT', 'authenticated', 'PERMISSIVE'),
       ('profiles',                   'profiles_update_own',                  'UPDATE', 'authenticated', 'PERMISSIVE'),
       ('profiles',                   'profiles_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('profiles',                   'profiles_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('prompts',                    'prompts_select_own',                   'SELECT', 'authenticated', 'PERMISSIVE'),
       ('prompts',                    'prompts_connector_session_live', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('prompts',                    'prompts_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('reflections',                'reflections_owner_all',                'ALL', 'authenticated', 'PERMISSIVE'),
       ('reflections',                'reflections_no_oauth_client',          'ALL', 'authenticated', 'RESTRICTIVE'),
       ('reflections',                'reflections_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('reflections',                'reflections_insert_collection_withdrawn', 'INSERT', 'authenticated', 'RESTRICTIVE'),
       ('reflections',                'reflections_update_collection_withdrawn', 'UPDATE', 'authenticated', 'RESTRICTIVE'),
       ('meditation_chunks',              'chunks_read',                          'SELECT', 'authenticated', 'PERMISSIVE'),
       ('meditation_chunks', 'meditation_chunks_no_oauth_client', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_chunks', 'meditation_chunks_tenant_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_courses',             'courses_read',                         'SELECT', 'authenticated', 'PERMISSIVE'),
       ('meditation_courses', 'meditation_courses_no_oauth_client', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_courses', 'meditation_courses_tenant_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_course_sessions',     'course_sessions_read',                 'SELECT', 'authenticated', 'PERMISSIVE'),
       ('meditation_course_sessions', 'meditation_course_sessions_no_oauth_client', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_course_sessions', 'meditation_course_sessions_tenant_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_talks',               'talks_read',                           'SELECT', 'authenticated', 'PERMISSIVE'),
       ('meditation_talks', 'meditation_talks_no_oauth_client', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_talks', 'meditation_talks_tenant_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_meditation_sessions', 'meditation_meditation_sessions_owner_all', 'ALL', 'authenticated', 'PERMISSIVE'),
       ('meditation_meditation_sessions', 'meditation_meditation_sessions_no_oauth_client', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_meditation_sessions', 'meditation_meditation_sessions_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_meditation_sessions', 'meditation_meditation_sessions_insert_collection_withdrawn', 'INSERT', 'authenticated', 'RESTRICTIVE'),
       ('meditation_meditation_sessions', 'meditation_meditation_sessions_update_collection_withdrawn', 'UPDATE', 'authenticated', 'RESTRICTIVE'),
       ('meditation_meditations',         'meditations_read',                     'SELECT', 'authenticated', 'PERMISSIVE'),
       ('meditation_meditations', 'meditation_meditations_no_oauth_client', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_meditations', 'meditation_meditations_tenant_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_reflections',         'meditation_reflections_owner_all',         'ALL', 'authenticated', 'PERMISSIVE'),
       ('meditation_reflections',         'meditation_reflections_no_oauth_client',   'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_reflections',         'meditation_reflections_app_scope', 'ALL', 'authenticated', 'RESTRICTIVE'),
       ('meditation_reflections',         'meditation_reflections_insert_collection_withdrawn', 'INSERT', 'authenticated', 'RESTRICTIVE'),
       ('meditation_reflections',         'meditation_reflections_update_collection_withdrawn', 'UPDATE', 'authenticated', 'RESTRICTIVE')
  $$,
  'public carries exactly the policies the migrations create, and no others'
);

-- ---------------------------------------------------------------------------
-- 4c. Every policy on storage, exactly (GOO-935). The four entry-audio rows scope a client to its
--     own folder; the RESTRICTIVE row refuses a ChatGPT connector token whose OAuth session is
--     gone. Kept out of 4b's query so its rows stay one schema; the daily drift check runs both.
-- ---------------------------------------------------------------------------
select set_eq(
  $$ select tablename::text, policyname::text, cmd::text, array_to_string(roles, ',')::text, permissive::text
       from pg_policies
      where schemaname = 'storage' $$,
  $$ values
       ('objects', 'entry-audio: insert own prefix', 'INSERT', 'authenticated', 'PERMISSIVE'),
       ('objects', 'entry-audio: read own prefix',   'SELECT', 'authenticated', 'PERMISSIVE'),
       ('objects', 'entry-audio: update own prefix', 'UPDATE', 'authenticated', 'PERMISSIVE'),
       ('objects', 'entry-audio: delete own prefix', 'DELETE', 'authenticated', 'PERMISSIVE'),
       -- App B audio is readable where a catalog row the reader can read names it.
       ('objects', 'meditation-content: read catalog audio', 'SELECT', 'authenticated', 'PERMISSIVE'),
       ('objects', 'objects_connector_session_live', 'ALL',    'authenticated', 'RESTRICTIVE'),
       -- GOO-1170: a token whose auth.sessions row is gone (signed out, account deleted) is refused
       -- on every bucket (storage_session_live_test.sql).
       ('objects', 'objects_session_live',           'ALL',    'authenticated', 'RESTRICTIVE'),
       ('objects', 'objects_entry_audio_app_scope', 'ALL',    'authenticated', 'RESTRICTIVE'),
       -- GOO-1040 / GOO-629: a connector token cannot delete, move or overwrite entry audio.
       ('objects', 'objects_entry_audio_delete_no_connector', 'DELETE', 'authenticated', 'RESTRICTIVE'),
       ('objects', 'objects_entry_audio_update_no_connector', 'UPDATE', 'authenticated', 'RESTRICTIVE')
  $$,
  'storage carries exactly the policies the migrations create, and no others'
);

-- ---------------------------------------------------------------------------
-- 5a. The writers still insert (GOO-1001). An identity column draws its value without the
--     inserting role holding USAGE on the sequence; service_role, holding INSERT on these tables
--     but nothing on their sequences, stands in for any writer that is not the owner. Calling
--     the sequence directly is what the revoke refuses.
--
--     No migration grants service_role INSERT on these tables. Production has it from the
--     platform's default privileges at table creation, but those vary by image: on
--     supabase/postgres 17.6.1.158 (the CLI CI pins) postgres's defaults in public give the API
--     roles only DELETE, TRUNCATE, REFERENCES, TRIGGER and MAINTAIN, while newer images give all.
--     So the INSERT is granted here, inside this rolled-back transaction, and the test asserts
--     only the sequence property, on any image.
-- ---------------------------------------------------------------------------
grant insert on table public.worker_job_runs, public.vendor_erasure_inbox to service_role;
set local role service_role;

select lives_ok(
  $$ insert into public.worker_job_runs
       (queue, msg_id, read_ct, enqueued_at, started_at, finished_at, outcome, queue_length)
     values ('transcription', 1001, 1, now(), now(), now(), 'retired', 0) $$,
  'an identity insert into worker_job_runs works without USAGE on its sequence'
);

select lives_ok(
  $$ insert into public.vendor_erasure_inbox (user_id, artifact_kind, artifact_ref)
     values ('b2222222-2222-2222-2222-222222222222', 'posthog_person', 'goo1001-synthetic-ref') $$,
  'an identity insert into vendor_erasure_inbox works without USAGE on its sequence'
);

select throws_ok(
  $$ select nextval('public.worker_job_runs_id_seq') $$,
  '42501', null,
  'service_role cannot advance a server-only identity sequence directly'
);

reset role;

-- ---------------------------------------------------------------------------
-- 5. Behaviour, as a signed-in client. Each of these worked against production before
--    GOO-656; each is the concrete attack, not a restatement of the grant.
-- ---------------------------------------------------------------------------
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';

select throws_ok(
  $$ insert into public.entries (user_id, transcript)
     values ('a1111111-1111-1111-1111-111111111111', 'admitted without the gate') $$,
  '42501', null,
  'a client cannot insert its OWN entry directly, skipping the trial and quota in submit_entry'
);

select throws_ok(
  $$ truncate public.entries $$,
  '42501', null,
  'a client cannot truncate entries -- TRUNCATE is not governed by RLS, so this was cross-account'
);

select throws_ok(
  $$ delete from public.rate_limits where user_id = 'a1111111-1111-1111-1111-111111111111' $$,
  '42501', null,
  'a client cannot delete its own quota counter'
);

select throws_ok(
  $$ update public.rate_limits set count = 0 where user_id = 'a1111111-1111-1111-1111-111111111111' $$,
  '42501', null,
  'a client cannot zero its own quota counter'
);

select throws_ok(
  $$ select public.reconcile_stuck_transcriptions('-1 year'::interval) $$,
  '42501', null,
  'a client cannot fail every user''s in-flight transcription with a negative interval'
);

select throws_ok(
  $$ select public.expire_insights_naming('b2222222-2222-2222-2222-222222222222', 'e') $$,
  '42501', null,
  'a client cannot expire another account''s insights by uuid'
);

select throws_ok(
  $$ select public.lock_account_for_write('b2222222-2222-2222-2222-222222222222') $$,
  '42501', null,
  'a client cannot hold another account''s write lock'
);

-- GOO-855: the session bind is service_role's (the bind-session edge function, which takes the uid
-- and session from a verified JWT). A client calling it directly could name any session.
select throws_ok(
  $$ select public.bind_session_app('b2222222-2222-2222-2222-222222222222',
                                    '00000000-0000-0000-0000-000000000855', 'goodparts', 'asserted') $$,
  '42501', null,
  'a client cannot bind a session to an app through PostgREST, its own or another account''s'
);

select throws_ok(
  $$ select private.custom_access_token_hook('{"claims":{}}'::jsonb) $$,
  '42501', null,
  'a client cannot call the access token hook'
);

-- GOO-1001: no client can read or advance a server-only counter, so row counts do not leak and
-- ids cannot be burned.
select throws_ok(
  $$ select nextval('public.worker_job_runs_id_seq') $$,
  '42501', null,
  'a client cannot advance worker_job_runs_id_seq'
);

select throws_ok(
  $$ select last_value from public.deletion_register_id_seq $$,
  '42501', null,
  'a client cannot read deletion_register_id_seq'
);

select throws_ok(
  $$ select nextval('public.processing_withdrawals_id_seq') $$,
  '42501', null,
  'a client cannot advance processing_withdrawals_id_seq'
);

select throws_ok(
  $$ select setval('public.vendor_erasure_inbox_id_seq', 1) $$,
  '42501', null,
  'a client cannot reset vendor_erasure_inbox_id_seq'
);

-- And the metered path still works: the budget is reachable through its RPC and nowhere else.
select is(
  (select public.consume_mcp_entry_read() ->> 'allowed'),
  'true',
  'the GOO-632 transcript budget is still consumable through its own RPC'
);

select * from finish();
rollback;
