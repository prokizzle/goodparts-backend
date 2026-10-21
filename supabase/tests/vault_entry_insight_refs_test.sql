-- GOO-1165: the vault's findings route reads an entry's insight references through
-- vault_entry_insight_refs, which returns the caller's sealed-only insights too, where the
-- insights_select_own embed hides them. Ids and expiry only, owner-scoped, connector refused.
-- Synthetic names only.
begin;
select plan(11);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1165a00-0000-0000-0000-0000000000ff', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true),
       ('c1165a00-0000-0000-0000-0000000000fe', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);

create function pg_temp.sealed(tag int, version int default 1) returns bytea language sql immutable as $$
  select decode('01' || lpad(to_hex(version), 4, '0') || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.id(tail text) returns uuid language sql immutable as $$
  select ('c1165a00-0000-0000-0000-0000000000' || tail)::uuid
$$;
create function pg_temp.as_user(tail text default 'ff', app text default 'goodparts') returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
                    '{"sub":"c1165a00-0000-0000-0000-0000000000' || tail || '","role":"authenticated","app":"' || app || '","is_anonymous":true}', true)
$$;
create function pg_temp.as_connector() returns void language sql as $$
  select set_config('role', 'authenticated', true),
         set_config('request.jwt.claims',
                    '{"sub":"c1165a00-0000-0000-0000-0000000000ff","role":"authenticated","app":"goodparts","client_id":"mcp"}', true)
$$;

-- ---- fixtures -----------------------------------------------------------------------------------
-- Two entries of the caller's and one of another user's.
insert into public.entries (id, user_id, status, transcript, created_at)
values (pg_temp.id('e1'), pg_temp.id('ff'), 'enriched', 'a plain take', now() - interval '3 hours'),
       (pg_temp.id('e2'), pg_temp.id('ff'), 'enriched', 'another plain take', now() - interval '2 hours'),
       (pg_temp.id('e3'), pg_temp.id('fe'), 'enriched', 'a plain take of theirs', now() - interval '1 hour');

-- Insights citing e1: a plain one, a sealed-only one, an expired one. One citing e2 only, and
-- another user's citing e3. Fixed timestamps so the order is known.
insert into public.insights (id, user_id, type, title, body, priority, created_at, expires_at)
values (pg_temp.id('11'), pg_temp.id('ff'), 'pattern', 'A plain insight', 'Its body.', 1, '2026-01-01 00:00:00+00', null),
       (pg_temp.id('13'), pg_temp.id('ff'), 'pattern', 'An expired insight', 'Gone.', 1, '2026-01-01 02:00:00+00', '2026-01-02 00:00:00+00'),
       (pg_temp.id('15'), pg_temp.id('ff'), 'pattern', 'An insight on e2', 'Its body.', 1, '2026-01-01 03:00:00+00', null),
       (pg_temp.id('14'), pg_temp.id('fe'), 'pattern', 'Another user''s insight', 'Theirs.', 1, '2026-01-01 04:00:00+00', null);
insert into public.insights (id, user_id, type, title, body, title_enc, body_enc, key_version, priority, created_at, expires_at)
values (pg_temp.id('12'), pg_temp.id('ff'), 'pattern', null, null, pg_temp.sealed(41), pg_temp.sealed(42), 1, 1,
        '2026-01-01 01:00:00+00', '2027-01-01 00:00:00+00');
insert into public.insight_entries (insight_id, entry_id, user_id)
values (pg_temp.id('11'), pg_temp.id('e1'), pg_temp.id('ff')),
       (pg_temp.id('12'), pg_temp.id('e1'), pg_temp.id('ff')),
       (pg_temp.id('13'), pg_temp.id('e1'), pg_temp.id('ff')),
       (pg_temp.id('15'), pg_temp.id('e2'), pg_temp.id('ff')),
       (pg_temp.id('14'), pg_temp.id('e3'), pg_temp.id('fe'));

-- ---- the read -------------------------------------------------------------------------------------
select pg_temp.as_user();
select is(
  (select array_agg(row(r.id, r.expires_at)::text order by r.ordinality)
     from public.vault_entry_insight_refs(pg_temp.id('e1')) with ordinality r),
  array[row(pg_temp.id('11'), null::timestamptz)::text,
        row(pg_temp.id('12'), '2027-01-01 00:00:00+00'::timestamptz)::text,
        row(pg_temp.id('13'), '2026-01-02 00:00:00+00'::timestamptz)::text],
  'the entry''s insights, oldest first: the sealed-only one with its expiry, the expired one too (the app filters on expires_at)');
select is(
  (select array_agg(i.id) from public.insight_entries ie
     left join public.insights i on i.id = ie.insight_id
    where ie.entry_id = pg_temp.id('e1') and i.id = pg_temp.id('12')),
  null,
  'while the direct embed still hides the sealed-only one from old bundles (insights_select_own unchanged)');
select is((select count(*)::int from public.vault_entry_insight_refs(pg_temp.id('e2'))), 1, 'only the insights citing the entry asked for');
select is((select count(*)::int from public.vault_entry_insight_refs(pg_temp.id('e3'))), 0, 'another user''s entry yields nothing');
select is((select count(*)::int from public.vault_entry_insight_refs(pg_temp.id('e0'))), 0, 'and so does an unknown entry');
reset role;

-- The other user sees their own and not the caller's.
select pg_temp.as_user('fe');
select is((select array_agg(r.id) from public.vault_entry_insight_refs(pg_temp.id('e3')) r), array[pg_temp.id('14')],
  'the other user reads their own entry''s insight');
select is((select count(*)::int from public.vault_entry_insight_refs(pg_temp.id('e1'))), 0, 'and none of the caller''s');
reset role;

-- ---- refusals -------------------------------------------------------------------------------------
select pg_temp.as_connector();
select throws_ok($$ select * from public.vault_entry_insight_refs('c1165a00-0000-0000-0000-0000000000e1') $$, '42501', null,
  'a connector token is refused: the connector keeps its filtered direct reads');
reset role;
select pg_temp.as_user('ff', 'becomingone');
select throws_ok($$ select * from public.vault_entry_insight_refs('c1165a00-0000-0000-0000-0000000000e1') $$, '42501', 'app_not_allowed',
  'another app''s token is refused by the app guard');
reset role;

-- ---- grants -----------------------------------------------------------------------------------------
select ok(has_function_privilege('authenticated', 'public.vault_entry_insight_refs(uuid)', 'execute'),
  'granted to authenticated');
select ok(
  not has_function_privilege('anon', 'public.vault_entry_insight_refs(uuid)', 'execute')
  and not has_function_privilege('service_role', 'public.vault_entry_insight_refs(uuid)', 'execute'),
  'and to no anonymous caller nor service_role');

select * from finish();
rollback;
