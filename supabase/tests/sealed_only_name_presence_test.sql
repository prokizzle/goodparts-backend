-- The plaintext columns a sealed-only row leaves null (GOO-1036, before P4) are no longer NOT NULL;
-- each is replaced by a CHECK that the value exists in some form. A sealed-only name carries its
-- blind index, so the name_bidx unique keys still hold one name per account (and kind), now that
-- canonical_name is null for such a row and NULLs never collide.
--
-- The sealed bytes are only shaped like a field (format 1, a key version). Synthetic names only.
begin;
select plan(14);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at, is_anonymous)
values ('c1036f00-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-000000000000',
        'authenticated', 'authenticated', null, now(), now(), true);
insert into public.entries (id, user_id, transcript, status)
values ('c1036f00-0000-0000-0000-000000000e01', 'c1036f00-0000-0000-0000-0000000000a1', 'a take', 'enriched');

create function pg_temp.sealed(tag int) returns bytea language sql immutable as $$
  select decode('010001' || lpad(to_hex(tag), 4, '0') || repeat('ab', 26), 'hex')
$$;
create function pg_temp.bidx(tag int) returns bytea language sql immutable as $$
  select decode(repeat(lpad(to_hex(tag), 2, '0'), 16), 'hex')
$$;

-- parts
select lives_ok(
  $$ insert into public.parts (user_id, role_category, name_enc, name_bidx, key_version)
     values ('c1036f00-0000-0000-0000-0000000000a1', 'MANAGER', pg_temp.sealed(1), pg_temp.bidx(1), 1) $$,
  'a sealed-only part, with its blind index, lands');
select throws_ok(
  $$ insert into public.parts (user_id, role_category, name_enc, name_bidx, key_version)
     values ('c1036f00-0000-0000-0000-0000000000a1', 'MANAGER', pg_temp.sealed(2), pg_temp.bidx(1), 1) $$,
  '23505', null, 'a second sealed-only part under the same blind index collides: one name per account');
select throws_ok(
  $$ insert into public.parts (user_id, role_category, name_enc, key_version)
     values ('c1036f00-0000-0000-0000-0000000000a1', 'MANAGER', pg_temp.sealed(3), 1) $$,
  '23514', 'new row for relation "parts" violates check constraint "parts_name_present"',
  'a sealed name without its blind index is refused: it could not dedupe');
select throws_ok(
  $$ insert into public.parts (user_id, role_category) values ('c1036f00-0000-0000-0000-0000000000a1', 'MANAGER') $$,
  '23514', 'new row for relation "parts" violates check constraint "parts_name_present"',
  'a part with no name in either form is refused');
select lives_ok(
  $$ insert into public.parts (user_id, role_category, name, canonical_name)
     values ('c1036f00-0000-0000-0000-0000000000a1', 'MANAGER', 'Plain Critic', 'plain_critic') $$,
  'a plaintext part lands as before');

-- persons, by kind
select lives_ok(
  $$ insert into public.persons (user_id, kind, name_enc, name_bidx, key_version)
     values ('c1036f00-0000-0000-0000-0000000000a1', 'person', pg_temp.sealed(4), pg_temp.bidx(4), 1) $$,
  'a sealed-only person lands');
select lives_ok(
  $$ insert into public.persons (user_id, kind, name_enc, name_bidx, key_version)
     values ('c1036f00-0000-0000-0000-0000000000a1', 'pet', pg_temp.sealed(5), pg_temp.bidx(4), 1) $$,
  'the same blind index under another kind is another row');
select throws_ok(
  $$ insert into public.persons (user_id, kind, name_enc, name_bidx, key_version)
     values ('c1036f00-0000-0000-0000-0000000000a1', 'person', pg_temp.sealed(6), pg_temp.bidx(4), 1) $$,
  '23505', null, 'under the same kind it collides');
select throws_ok(
  $$ insert into public.persons (user_id, kind) values ('c1036f00-0000-0000-0000-0000000000a1', 'person') $$,
  '23514', 'new row for relation "persons" violates check constraint "persons_name_present"',
  'a person with no name in either form is refused');

-- entry mentions and prompts
select lives_ok(
  $$ insert into public.entry_parts (user_id, entry_id, name_enc, key_version)
     values ('c1036f00-0000-0000-0000-0000000000a1', 'c1036f00-0000-0000-0000-000000000e01', pg_temp.sealed(7), 1) $$,
  'a sealed-only mention lands');
select throws_ok(
  $$ insert into public.entry_parts (user_id, entry_id) values ('c1036f00-0000-0000-0000-0000000000a1', 'c1036f00-0000-0000-0000-000000000e01') $$,
  '23514', 'new row for relation "entry_parts" violates check constraint "entry_parts_name_present"',
  'a mention with no name is refused');
select throws_ok(
  $$ insert into public.entry_persons (user_id, entry_id) values ('c1036f00-0000-0000-0000-0000000000a1', 'c1036f00-0000-0000-0000-000000000e01') $$,
  '23514', 'new row for relation "entry_persons" violates check constraint "entry_persons_name_present"',
  'so is a person mention with no name');
select lives_ok(
  $$ insert into public.prompts (user_id, type, status, text_enc, key_version)
     values ('c1036f00-0000-0000-0000-0000000000a1', 'reflect', 'open', pg_temp.sealed(8), 1) $$,
  'a sealed-only prompt lands');
select throws_ok(
  $$ insert into public.prompts (user_id, type, status) values ('c1036f00-0000-0000-0000-0000000000a1', 'reflect', 'open') $$,
  '23514', 'new row for relation "prompts" violates check constraint "prompts_text_present"',
  'a prompt with no text in either form is refused');

select * from finish();
rollback;
