-- GOO-1001: take every API role off the identity sequences of four server-only tables.
--
-- Supabase's default privileges grant anon, authenticated and service_role SELECT, USAGE and
-- UPDATE on every sequence created in public. These four tables revoked their TABLE grants from
-- the clients when they were created, but not their sequences', so a client with no right on the
-- table could still read the counter (the table's row count, which RLS cannot hide) or advance it
-- (burning ids). Found in the #895 (GOO-995) review; worker_host_samples was fixed there and
-- security_notices was born closed (20261002000003). These four follow the same line:
--
--   worker_job_runs_id_seq         (20261007000005)
--   deletion_register_id_seq       (20260920000002)
--   processing_withdrawals_id_seq  (20260920000020)
--   vendor_erasure_inbox_id_seq    (20261001000004)
--
-- service_role goes too. Each writer was checked: the worker inserts worker_job_runs and
-- deletion_register directly, connected as postgres (the owner); every other insert into these
-- tables is a SECURITY DEFINER function owned by postgres, which runs as its owner. No edge
-- function or service-key client writes any of them. And none would need the sequence if it did:
-- all four ids are GENERATED ALWAYS AS IDENTITY, and PostgreSQL draws an identity value without
-- checking the inserting role's USAGE on the sequence (client_grant_surface_test.sql proves it with
-- an insert as service_role after this revoke). Only a direct nextval/setval/SELECT on the
-- sequence is refused, and nothing legitimate does that.
--
-- client_grant_surface_test.sql now asserts that PUBLIC, anon, authenticated and service_role hold
-- nothing on EVERY sequence in public, found from the catalog, so a new server-only table that
-- forgets this revoke fails the build; scripts/check-grant-drift.mjs runs the same query against
-- production daily.
--
-- Additive and re-runnable: REVOKE of a privilege not held is a no-op. Each statement stands on
-- its own; the Supabase CLI applies migrations statement by statement, not in one transaction.
set lock_timeout = '5s';
set statement_timeout = '30s';

revoke all on sequence public.worker_job_runs_id_seq        from public, anon, authenticated, service_role;
revoke all on sequence public.deletion_register_id_seq      from public, anon, authenticated, service_role;
revoke all on sequence public.processing_withdrawals_id_seq from public, anon, authenticated, service_role;
revoke all on sequence public.vendor_erasure_inbox_id_seq   from public, anon, authenticated, service_role;

reset statement_timeout;
reset lock_timeout;
