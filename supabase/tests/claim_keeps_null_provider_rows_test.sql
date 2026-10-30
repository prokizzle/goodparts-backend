-- claim_anonymous_data still moves an llm_calls row with no provider (GOO-894). 20261030000300
-- refuses a new row without a provider, and the 10 rows from 2026-08-10..14 stay null. The claim's
-- `set user_id` on such a row must not trip that rule and roll the whole claim back, which a
-- CHECK ... NOT VALID would do: it is checked on every update of the row.
-- Synthetic ids only.
begin;
select plan(4);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values
  ('0b894000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', null, now(), now(), true),
  ('0b894000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'dest894@test.dev', now(), now(), false);

-- A row from before the rule: written with the trigger off, as the old rows were written before it.
alter table public.llm_calls disable trigger llm_calls_provider_present;
insert into public.llm_calls (user_id, stage, model, provider, latency_ms, created_at)
values ('0b894000-0000-0000-0000-0000000000a1', 'analyzing', 'deepseek.v3.2', null, 900,
        '2026-08-12T12:00:00Z');
alter table public.llm_calls enable trigger llm_calls_provider_present;

set local role authenticated;
set local "request.jwt.claims" = '{"sub":"0b894000-0000-0000-0000-0000000000a1","role":"authenticated","app":"goodparts"}';
create temporary table _claim on commit drop as select public.create_merge_claim() as token;
set local "request.jwt.claims" = '{"sub":"0b894000-0000-0000-0000-0000000000d1","role":"authenticated","app":"goodparts"}';
select lives_ok($$ select public.claim_anonymous_data((select token from _claim)) $$,
  'the claim succeeds when the anonymous account owns a null-provider llm_calls row');
reset role;

select is(
  (select count(*)::int from public.llm_calls
    where user_id = '0b894000-0000-0000-0000-0000000000d1' and provider is null), 1,
  'the row moved to the destination, provider still null');
select is(
  (select count(*)::int from public.llm_calls where user_id = '0b894000-0000-0000-0000-0000000000a1'), 0,
  'and none is left on the anonymous account');

select throws_ok(
  $$ insert into public.llm_calls (stage, model, latency_ms) values ('analyzing', 'm', 1) $$,
  '23514', null,
  'a new row without a provider is still refused after the claim');

select * from finish();
rollback;
