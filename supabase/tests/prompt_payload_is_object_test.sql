-- prompts.payload is a JSON object or null (GOO-939, 20261003000003).
--
-- The constraint is what makes the next wrong bind fail at its insert. A worker writer that binds
-- `${JSON.stringify(x)}::jsonb` with postgres.js stores a jsonb string, exactly what
-- `to_jsonb('...'::text)` produces here.
begin;
select plan(6);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values ('0a939000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', 'goo939-alice@test.dev', now(), now());

select ok(
  (select convalidated from pg_constraint
    where conrelid = 'public.prompts'::regclass and conname = 'prompts_payload_is_object'),
  'the constraint exists and is validated');

select lives_ok($$
  insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority)
  values ('0a939000-0000-0000-0000-0000000000a1', 'gap_fill', 'object', null, null,
          '{"kind": "role_category_gap", "roleCategory": "EXILE"}'::jsonb, 4)
$$, 'an object payload is accepted');

select lives_ok($$
  insert into public.prompts (user_id, type, text, target_kind, target_id, priority)
  values ('0a939000-0000-0000-0000-0000000000a1', 'enrich', 'no payload', null, null, 3)
$$, 'a null payload is accepted');

select throws_ok($$
  insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority)
  values ('0a939000-0000-0000-0000-0000000000a1', 'gap_fill', 'string', null, null,
          to_jsonb('{"kind": "role_category_gap"}'::text), 4)
$$, '23514', null, 'a jsonb string holding a document, the old double-encoded shape, is refused');

select throws_ok($$
  insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority)
  values ('0a939000-0000-0000-0000-0000000000a1', 'gap_fill', 'array', null, null, '[1, 2]'::jsonb, 4)
$$, '23514', null, 'an array is refused');

select throws_ok($$
  update public.prompts set payload = to_jsonb('x'::text)
   where user_id = '0a939000-0000-0000-0000-0000000000a1' and text = 'object'
$$, '23514', null, 'an update to a non-object is refused too');

select * from finish();
rollback;
