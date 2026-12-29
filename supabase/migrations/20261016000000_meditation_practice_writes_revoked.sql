-- no client writes Meditation practice data to the server any more.
--
-- WHY. The anonymous-only change (merged 2026-10-13) moved Meditation reflections and session history onto the
-- phone, made Meditation anonymous-only. Since then no Meditation build writes
-- meditation_reflections or meditation_meditation_sessions: the app's practice-log router sends every
-- write to the device store (apps/becomingone/src/practiceLog/router.ts, practiceStoreFor ->
-- 'device'). Holding INSERT and UPDATE open would only let a client put practice data on the
-- server that the privacy pages say stays on the phone.
--
-- ORDERING (critic #16). A revoke breaks any build that still writes, with 42501 on save.
-- Checked 2026-10-16 in App Store Connect: the only build in an external TestFlight group is 58,
-- which contains that change (59 too, internal). Builds 56 and 57 were only ever internal (Team Nick).
-- Meditation is not on the App Store.
--
-- WHAT CHANGES.
--   - authenticated loses INSERT and UPDATE on both tables. The grants were column-scoped
--     (20260913000002); a table-level REVOKE removes every column grant of that verb too.
--     anon never held either.
--   - SELECT and DELETE stay: export_account_data, the counts, "Delete my data", the anonymous
--     claim and the retention sweep still read or delete what earlier builds wrote.
--   - Both tables leave the supabase_realtime publication. Nothing writes them, so no change event
--     can fire, and a subscription from an old internal build just stays quiet.
--   - The owner and *_collection_withdrawn policies stay as they are. Without the privilege they
--     no longer admit anything; they are kept as a second lock should a grant ever come back.
--
-- client_grant_surface_test.sql's expected rows change with this (and scripts/check-grant-drift.mjs
-- reads them, so production is held to the same state the day after this applies).

revoke insert, update on table public.meditation_reflections from anon, authenticated;
revoke insert, update on table public.meditation_meditation_sessions from anon, authenticated;

do $$
declare tbl text;
begin
  foreach tbl in array array['meditation_reflections', 'meditation_meditation_sessions'] loop
    if exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime drop table public.%I', tbl);
    end if;
  end loop;
end $$;
