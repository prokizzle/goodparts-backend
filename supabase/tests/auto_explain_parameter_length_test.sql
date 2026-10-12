-- GOO-1029: auto_explain logs slow statements without their parameters, for both login roles.
-- authenticator (PostgREST) and postgres (worker, migrations) each carry
-- auto_explain.log_parameter_max_length = 0 as a role setting, which Postgres applies at login.
-- No per-database setting for either role may say otherwise: a (role, database) setting beats
-- the role's own.
begin;
select plan(3);

select ok(
  exists (select 1 from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
           where r.rolname = 'authenticator' and s.setdatabase = 0
             and 'auto_explain.log_parameter_max_length=0' = any (s.setconfig)),
  'authenticator logs slow plans without their parameters');

select ok(
  exists (select 1 from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
           where r.rolname = 'postgres' and s.setdatabase = 0
             and 'auto_explain.log_parameter_max_length=0' = any (s.setconfig)),
  'postgres logs slow plans without their parameters');

select is_empty(
  $$ select r.rolname, c
       from pg_db_role_setting s join pg_roles r on r.oid = s.setrole, unnest(s.setconfig) c
      where r.rolname in ('authenticator', 'postgres') and s.setdatabase <> 0
        and c like 'auto_explain.log_parameter_max_length=%' $$,
  'no per-database setting overrides either role''s');

select * from finish();
rollback;
