-- An app's sign-in exports the account plus that app only (goodparts-lyu, decision 037 amendment).
-- This file guarantees, for export_account_data() and export_account_data_sealed():
--   * every section a full export carries has a class (private.export_section_class), so no
--     section reaches an app-scoped export unclassified;
--   * no app claim, and a goodparts-web session (evidence web_exchange), get the whole account;
--   * a token of each of becomingone, meditation, simplerituals and roster gets no GoodParts section,
--     and a goodparts token gets no other app's section;
--   * each app keeps its own sections, the account sections whole, and only its own rows of the
--     app-tagged ones (consents, analytics_ids, processing_withdrawals, notice_contact);
--   * the filter drops an unclassified section and another app's 'unreadable' entries, and the
--     helpers are not callable by any API role.
-- Synthetic ids only.
begin;
select plan(34);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('1e700000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'lyu-alice@test.dev', now(), now(), false);

insert into auth.sessions (id, user_id, created_at, updated_at, not_after)
values
  ('1e700000-0000-0000-0000-0000000005a1', '1e700000-0000-0000-0000-0000000000a1', now(), now(), null),
  ('1e700000-0000-0000-0000-0000000005a2', '1e700000-0000-0000-0000-0000000000a1', now(), now(), null);
-- The GoodParts app's session, and goodparts-web's.
insert into private.session_apps (session_id, user_id, app, evidence)
values ('1e700000-0000-0000-0000-0000000005a1', '1e700000-0000-0000-0000-0000000000a1', 'goodparts', 'id_token_aud'),
       ('1e700000-0000-0000-0000-0000000005a2', '1e700000-0000-0000-0000-0000000000a1', 'goodparts', 'web_exchange');

-- One row per app, and app-tagged account rows for several apps.
insert into public.profiles (user_id, display_name) values ('1e700000-0000-0000-0000-0000000000a1', 'lyu profile');
insert into public.entries (id, user_id, transcript)
values ('1e700000-0000-0000-0000-0000000000e1', '1e700000-0000-0000-0000-0000000000a1', 'a synthetic entry');
insert into public.reflections (user_id, lesson_id, body)
values ('1e700000-0000-0000-0000-0000000000a1', 'lyu-lesson', 'synthetic');
insert into public.meditation_reflections (user_id, lesson_id, body)
values ('1e700000-0000-0000-0000-0000000000a1', 'lyu-lesson', 'synthetic');
insert into app_simplerituals.rituals (id, user_id, title, tier, time_of_day, list_id)
values ('lyu-r1', '1e700000-0000-0000-0000-0000000000a1', 'synthetic', 'must', 'morning', 'l1');
-- Disclosures for the meditation apps' consents, which the seed does not carry.
insert into public.consent_disclosures (kind, app, version, text_sha256)
values ('collection', 'becomingone', '2026-10-01', repeat('b', 64)),
       ('collection', 'meditation', '2026-10-01', repeat('c', 64))
on conflict do nothing;
insert into public.consents (user_id, kind, app, version, channel, client_key, granted_at)
values ('1e700000-0000-0000-0000-0000000000a1', 'collection', 'goodparts', '2026-10-01', 'app_settings', 'lyu-gp', now()),
       ('1e700000-0000-0000-0000-0000000000a1', 'collection', 'becomingone', '2026-10-01', 'app_settings', 'lyu-bo', now()),
       ('1e700000-0000-0000-0000-0000000000a1', 'collection', 'meditation', '2026-10-01', 'app_settings', 'lyu-sh', now());
insert into public.app_analytics_ids (user_id, app)
values ('1e700000-0000-0000-0000-0000000000a1', 'becomingone'),
       ('1e700000-0000-0000-0000-0000000000a1', 'roster');

-- The export under a claim: role authenticated, the given app (null: none) and session.
create function pg_temp.export_as(p_app text, p_session text, p_sealed boolean default false)
returns jsonb language plpgsql as $$
declare
  v_doc jsonb;
begin
  perform set_config('request.jwt.claims', jsonb_strip_nulls(jsonb_build_object(
    'sub', '1e700000-0000-0000-0000-0000000000a1', 'role', 'authenticated', 'app', p_app,
    'session_id', p_session))::text, true);
  set local role authenticated;
  if p_sealed then
    v_doc := public.export_account_data_sealed();
  else
    v_doc := public.export_account_data();
  end if;
  reset role;
  return v_doc;
end;
$$;

-- The sections of a document that belong to a class.
create function pg_temp.sections_of(p_doc jsonb, p_class text) returns text[] language sql as $$
  select coalesce(array_agg(k order by k), '{}')
    from jsonb_object_keys(p_doc) k
   where private.export_section_class(k) is not distinct from p_class
$$;

create function pg_temp.apps_in(p_doc jsonb, p_section text) returns text[] language sql as $$
  select coalesce(array_agg(distinct r ->> 'app' order by r ->> 'app'), '{}')
    from jsonb_array_elements(p_doc -> p_section) r
$$;

create temporary table docs (label text primary key, doc jsonb);
insert into docs values
  ('none',        pg_temp.export_as(null, null)),
  ('none_sealed', pg_temp.export_as(null, null, true)),
  ('web',         pg_temp.export_as('goodparts', '1e700000-0000-0000-0000-0000000005a2')),
  ('web_sealed',  pg_temp.export_as('goodparts', '1e700000-0000-0000-0000-0000000005a2', true)),
  ('goodparts',   pg_temp.export_as('goodparts', '1e700000-0000-0000-0000-0000000005a1')),
  ('goodparts_sealed', pg_temp.export_as('goodparts', '1e700000-0000-0000-0000-0000000005a1', true)),
  ('becomingone', pg_temp.export_as('becomingone', '1e700000-0000-0000-0000-0000000005a1')),
  ('meditation',      pg_temp.export_as('meditation', '1e700000-0000-0000-0000-0000000005a1')),
  ('simplerituals', pg_temp.export_as('simplerituals', '1e700000-0000-0000-0000-0000000005a1')),
  ('roster',      pg_temp.export_as('roster', '1e700000-0000-0000-0000-0000000005a1')),
  ('roster_sealed', pg_temp.export_as('roster', '1e700000-0000-0000-0000-0000000005a1', true));

create function pg_temp.d(p_label text) returns jsonb language sql as $$
  select doc from docs where label = p_label
$$;

-- ---- A. Every section is classified -------------------------------------------------------------
select is(pg_temp.sections_of(pg_temp.d('none'), null), '{}'::text[],
  'every section of a full export_account_data() has a class');
select is(pg_temp.sections_of(pg_temp.d('none_sealed'), null), '{}'::text[],
  'every section of a full export_account_data_sealed() has a class');

-- ---- B. The whole account -----------------------------------------------------------------------
select ok(pg_temp.d('none') ?& array['entries', 'reflections', 'meditation_reflections', 'simplerituals']
          and not pg_temp.d('none') ? 'scope',
  'no app claim: the whole account, every app''s sections, no scope (until GOO-857)');
select is(pg_temp.apps_in(pg_temp.d('none'), 'consents'), array['becomingone', 'goodparts', 'meditation'],
  'no app claim: every app''s consents');
select is(pg_temp.d('web') - 'exported_at', pg_temp.d('none') - 'exported_at',
  'a goodparts-web session (web_exchange): the same whole-account export');
select is(pg_temp.d('web_sealed') - 'exported_at', pg_temp.d('none_sealed') - 'exported_at',
  'and the same for export_account_data_sealed(), the vault''s web export');

-- ---- C. GoodParts' own sign-in --------------------------------------------------------------------
select is(pg_temp.d('goodparts') ->> 'scope', 'goodparts', 'a goodparts app session is scoped to goodparts');
select ok(jsonb_array_length(pg_temp.d('goodparts') -> 'entries') = 1, 'and keeps its entries');
select is(array(select k from jsonb_object_keys(pg_temp.d('goodparts')) k
                 where private.export_section_class(k) in ('becomingone', 'meditation', 'simplerituals', 'roster')),
  '{}'::text[], 'a goodparts token receives no other app''s section');
select is(pg_temp.apps_in(pg_temp.d('goodparts'), 'consents'), array['goodparts'],
  'and only its own consents');
select is(pg_temp.apps_in(pg_temp.d('goodparts'), 'analytics_ids'), '{}'::text[],
  'and no other app''s analytics id (GoodParts'' own is profile.analytics_id)');
select ok(pg_temp.d('goodparts') ?& array['account', 'profile', 'rights_requests', 'format', 'format_version'],
  'the account sections stay whole');
select is(array(select k from jsonb_object_keys(pg_temp.d('goodparts_sealed')) k
                 where private.export_section_class(k) in ('becomingone', 'meditation', 'simplerituals')),
  '{}'::text[], 'export_account_data_sealed(): a goodparts token receives no other app''s section');
select ok(jsonb_array_length(pg_temp.d('goodparts_sealed') -> 'entries') = 1
          and pg_temp.d('goodparts_sealed') ->> 'scope' = 'goodparts',
  'and keeps its entries, scoped to goodparts');

-- ---- D. The other apps ----------------------------------------------------------------------------
select is(
  (select coalesce(array_agg(l || ':' || k order by l, k), '{}')
     from unnest(array['becomingone', 'meditation', 'simplerituals', 'roster', 'roster_sealed']) l,
          jsonb_object_keys(pg_temp.d(l)) k
    where private.export_section_class(k) = 'goodparts'),
  '{}'::text[],
  'a becomingone, meditation, simplerituals or roster token receives no GoodParts section (both exports)');
select is(
  (select coalesce(array_agg(l || ':' || (pg_temp.d(l) ->> 'scope') order by l), '{}')
     from unnest(array['becomingone', 'meditation', 'simplerituals', 'roster']) l
    where pg_temp.d(l) ->> 'scope' is distinct from l),
  '{}'::text[], 'each export says which app it is scoped to');
select is(pg_temp.sections_of(pg_temp.d('becomingone'), 'becomingone'), array['meditation_sessions', 'reflections'],
  'becomingone keeps its own sections');
select is(pg_temp.sections_of(pg_temp.d('becomingone'), 'meditation') || pg_temp.sections_of(pg_temp.d('becomingone'), 'simplerituals'),
  '{}'::text[], 'and no App B or Simple Rituals section');
select is(pg_temp.sections_of(pg_temp.d('meditation'), 'meditation'), array['meditation_meditation_sessions', 'meditation_reflections'],
  'meditation keeps its own sections');
select is(pg_temp.sections_of(pg_temp.d('meditation'), 'becomingone'), '{}'::text[], 'and no BecomingOne section');
select is(pg_temp.sections_of(pg_temp.d('simplerituals'), 'simplerituals'), array['simplerituals'],
  'simplerituals keeps its section');
select is(jsonb_array_length(pg_temp.d('simplerituals') -> 'simplerituals' -> 'rituals'), 1,
  'with its rituals');
select is(pg_temp.apps_in(pg_temp.d('becomingone'), 'consents'), array['becomingone'],
  'becomingone gets only its own consents');
select is(pg_temp.apps_in(pg_temp.d('meditation'), 'consents'), array['meditation'],
  'meditation gets only its own consents');
select is(pg_temp.apps_in(pg_temp.d('roster'), 'consents'), '{}'::text[],
  'roster gets no other app''s consent');
select is(pg_temp.apps_in(pg_temp.d('roster'), 'analytics_ids'), array['roster'],
  'roster gets only its own analytics id');
select is(pg_temp.apps_in(pg_temp.d('becomingone'), 'analytics_ids'), array['becomingone'],
  'becomingone gets only its own analytics id');
select is(pg_temp.d('roster') -> 'account' ->> 'email', 'lyu-alice@test.dev',
  'roster still gets the account section whole');

-- ---- E. The filter itself -------------------------------------------------------------------------
select is(private.export_scope_doc('{"account":{},"brand_new_section":[1]}'::jsonb, 'roster'),
  '{"account":{},"scope":"roster"}'::jsonb, 'an unclassified section is dropped from an app-scoped export');
select is(private.export_scope_doc('{"account":{},"brand_new_section":[1]}'::jsonb, null),
  '{"account":{},"brand_new_section":[1]}'::jsonb, 'and kept in the whole-account export');
select is(private.export_scope_doc(
    '{"unreadable":[{"section":"entries","id":"e1"},{"section":"reflections","id":"r1"}],"note":"n"}'::jsonb, 'becomingone'),
  '{"unreadable":[{"section":"reflections","id":"r1"}],"note":"n","scope":"becomingone"}'::jsonb,
  'unreadable keeps only the app''s own entries, with the note');
select is(private.export_scope_doc('{"unreadable":[{"section":"entries","id":"e1"}],"note":"n"}'::jsonb, 'roster'),
  '{"scope":"roster"}'::jsonb, 'and drops both when none of the app''s is left');
-- A malformed session_id claim is not a web session, and does not fail the export.
select is((select pg_temp.export_as('goodparts', 'not-a-uuid') ->> 'scope'), 'goodparts',
  'a malformed session_id claim gets the app''s own export, not an error');
select is(
  (select count(*)::int
     from (values ('private.export_app_scope()'::regprocedure), ('private.export_section_class(text)'::regprocedure),
                  ('private.export_scope_doc(jsonb,text)'::regprocedure)) h(f),
          (values ('anon'), ('authenticated'), ('service_role')) r(role)
    where has_function_privilege(r.role, h.f, 'execute')),
  0, 'no API role may execute the export scope helpers');

select * from finish();
rollback;
