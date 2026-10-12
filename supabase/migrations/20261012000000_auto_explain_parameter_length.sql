-- GOO-1029: auto_explain logs slow statements without their parameters (Nick, 2026-10-12).
--
-- Supabase logs the plan of any statement slower than auto_explain.log_min_duration (10 s on prod)
-- with its parameters in full (log_parameter_max_length = -1). An RPC that writes content passes
-- plaintext as a parameter, so a slow one would put it in the database log. At 0, slow plans are
-- still logged, without parameters. supautils lets postgres set this on a role (Supabase support,
-- SU-502715), so it is set here rather than by a support request.
--
-- Role settings apply at login, so they go on the two roles that log in:
--   authenticator   PostgREST, so every client RPC (it then SET ROLEs to anon or authenticated)
--   postgres        the worker, migrations and the SQL editor
-- Setting it on authenticated or service_role would do nothing: SET ROLE does not load a role's
-- settings. Sessions opened before this applies keep the old value until they reconnect.

set lock_timeout = '5s';
set statement_timeout = '60s';

alter role authenticator set auto_explain.log_parameter_max_length = 0;
alter role postgres set auto_explain.log_parameter_max_length = 0;

reset statement_timeout;
reset lock_timeout;
