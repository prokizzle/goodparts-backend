-- The residue an account deletion reports counts only what a provider still owes the user, never
-- the content-key kinds (GOO-1125, follow-up to GOO-1035).
--
-- Once a worker admits content_key and claim_rekey, a claim destination's pending claim_rekey rows
-- and content_key rows sit in deletion_register under the user's id. Content-key shredding does
-- not gate a delete's fulfilment (decided 2026-10-16), so the residue that delete_account() and
-- operator_delete_account's receipt report leaves those kinds out.
-- Synthetic ids only (GOO-943).
begin;
select plan(5);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('d1125000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'u-1125@test.dev', now() - interval '30 days', now(), false),
  ('d1125000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'v-1125@test.dev', now() - interval '30 days', now(), false);

insert into public.profiles (user_id)
values ('d1125000-0000-0000-0000-000000000001'),
       ('d1125000-0000-0000-0000-000000000002');

-- U: a claim destination with an admitted claim_rekey and content_key outstanding, and one storage
-- object a provider still owes.
insert into public.deletion_register (user_id, artifact_kind, artifact_ref) values
  ('d1125000-0000-0000-0000-000000000001', 'claim_rekey', 'a1125000-0000-0000-0000-000000000003'),
  ('d1125000-0000-0000-0000-000000000001', 'content_key', 'a1125000-0000-0000-0000-000000000004'),
  ('d1125000-0000-0000-0000-000000000001', 'storage_object', 'audio/d1125000/one.m4a');

-- V: only the key kinds outstanding, user_rekey (GOO-1136) among them.
insert into public.deletion_register (user_id, artifact_kind, artifact_ref) values
  ('d1125000-0000-0000-0000-000000000002', 'claim_rekey', 'a1125000-0000-0000-0000-000000000005'),
  ('d1125000-0000-0000-0000-000000000002', 'content_key', 'a1125000-0000-0000-0000-000000000006'),
  ('d1125000-0000-0000-0000-000000000002', 'user_rekey', 'd1125000-0000-0000-0000-000000000002:1');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d1125000-0000-0000-0000-000000000001","role":"authenticated"}';
create temp table u_residue as select public.delete_account() as residue;
set local role postgres;

select is((select residue from u_residue), 1,
  'the residue counts the storage object and not the claim_rekey or content_key rows');
select is(
  (select count(*)::int from public.deletion_register
    where user_id = 'd1125000-0000-0000-0000-000000000001'
      and artifact_kind in ('claim_rekey', 'content_key') and erased_at is null),
  2, 'the key rows stay registered for the worker');

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"d1125000-0000-0000-0000-000000000002","role":"authenticated"}';
create temp table v_residue as select public.delete_account() as residue;
set local role postgres;

select is((select residue from v_residue), 0, 'an account owing only key kinds reports no residue');

select ok(
  position('artifact_kind not in (''content_key'', ''claim_rekey'', ''user_rekey'')' in
           pg_get_functiondef('public.delete_account_core(uuid)'::regprocedure)) > 0
  and position('register_goodparts_residue' in
               pg_get_functiondef('public.delete_account_core(uuid)'::regprocedure)) > 0
  and position('operator_only' in
               pg_get_functiondef('public.delete_account_core(uuid)'::regprocedure)) > 0,
  'delete_account_core filters the key kinds and keeps the rest of its live body');

select ok(
  not has_function_privilege('anon', 'public.delete_account_core(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'public.delete_account_core(uuid)', 'execute')
  and not has_function_privilege('service_role', 'public.delete_account_core(uuid)', 'execute'),
  'no client role and no service_role can call delete_account_core directly');

select * from finish();
rollback;
