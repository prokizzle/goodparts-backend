-- delete_account() erases every row that references the account, in every app (GOO-849).
--
-- delete_account deletes the auth.users row and relies on ON DELETE CASCADE for the rest. The
-- GoodParts delete dialog promises exactly that: the whole Feeling Mindful account goes, with each
-- app's data (backend/supabase/manifests/account-deletion-scope.json, generated into the app).
-- claim_covers_every_account_fk_test.sql already holds GOO-827's lists equal to every foreign key
-- to auth.users; this file holds the other half of the promise, that each of those keys cascades.
-- A new key that does not cascade would leave that table's rows behind after a deletion the copy
-- calls complete. The one deliberate exception is listed below and, with the same reason, under
-- "retained" in account-deletion-scope.json; backend/scripts/account-deletion-scope.test.mjs
-- requires the two to agree.
begin;
select plan(2);

create temporary table _retained (col text primary key) on commit drop;
insert into _retained values
  ('public.account_merge_claims.anon_user_id');

-- Every FK column to auth.users outside the auth schema, with its ON DELETE action.
create function pg_temp.account_fk_actions() returns table (col text, action "char")
language sql stable as $$
  select distinct n.nspname || '.' || r.relname || '.' || a.attname, c.confdeltype
    from pg_constraint c
    join pg_class r on r.oid = c.conrelid
    join pg_namespace n on n.oid = r.relnamespace
    cross join lateral unnest(c.conkey) as k(attnum)
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
   where c.contype = 'f'
     and c.confrelid = 'auth.users'::regclass
     and c.connamespace <> 'auth'::regnamespace
$$;

select is_empty(
  $$ select col from pg_temp.account_fk_actions()
      where action <> 'c' and col not in (select col from _retained) $$,
  'every foreign key to auth.users cascades, so delete_account erases its rows');

select set_eq(
  $$ select col from pg_temp.account_fk_actions() where action <> 'c' $$,
  $$ select col from _retained $$,
  'the retained list names exactly the keys that do not cascade');

select * from finish();
rollback;
