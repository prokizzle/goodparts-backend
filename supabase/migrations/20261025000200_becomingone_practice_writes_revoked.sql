-- goodparts-eg0: no client writes BecomingOne practice data to the server any more. This is the
-- BecomingOne twin of (…_meditation_practice_writes_revoked.sql).
--
-- WHY. Since the anonymous-only change (#1039, merged 2026-10-13) BecomingOne is anonymous-only and keeps reflections
-- and session history on the phone. practiceStoreFor always answers 'device', so the
-- practice-log router (apps/becomingone/src/practiceLog/router.ts) never reaches
-- supabase/reflections.ts. Released BecomingOne builds are the Firebase build. Both tables sat in
-- supabase_realtime, so a Supabase-mode client that saved a reflection had its plaintext `body`
-- sent out over the websocket (found by goodparts-i7d). Holding INSERT and UPDATE open would only
-- let a client put practice data on the server that the privacy pages say stays on the phone.
--
-- ORDERING. A revoke breaks any build that still writes, with 42501 on save. Checked on 2026-10-25
-- in App Store Connect (app 6761143468): the only TestFlight group is the internal "Me", and the
-- only unexpired builds were 30 and 31.
--   - Build 30 (commit 81657d26a, from before the anonymous-only change) was built with EXPO_PUBLIC_USE_SUPABASE=true,
--     a Supabase-mode build that wrote these tables directly. It was expired on 2026-10-25 by the
--     coordinator, with Nick's approval.
--   - Build 31 (commit 089d97e7a) is device-mode.
--   - Every older build is expired. Version 1.0 has not been released on the App Store.
-- Production holds no row in either table, so no practice data was ever written here.
--
-- WHAT CHANGES. The same as the meditation app's revocation:
--   - authenticated loses INSERT and UPDATE on both tables. The grants were column-scoped; a
--     table-level REVOKE removes every column grant of that verb too. anon never held either.
--   - SELECT and DELETE stay: export_account_data, the counts, "Delete my data", the anonymous claim
--     and the retention sweep still read or delete what a build could have written.
--   - Both tables leave the supabase_realtime publication. Nothing writes them, so no change event
--     can fire.
--   - The owner and *_collection_withdrawn policies stay as they are. Without the privilege they no
--     longer admit anything; they are kept as a second lock should a grant ever come back.
--
-- client_grant_surface_test.sql's expected rows change with this, and scripts/check-grant-drift.mjs
-- reads them, so production is held to the same state the day after this applies.

revoke insert, update on table public.reflections from anon, authenticated;
revoke insert, update on table public.meditation_sessions from anon, authenticated;

do $$
declare tbl text;
begin
  foreach tbl in array array['reflections', 'meditation_sessions'] loop
    if exists (
      select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = tbl
    ) then
      execute format('alter publication supabase_realtime drop table public.%I', tbl);
    end if;
  end loop;
end $$;
