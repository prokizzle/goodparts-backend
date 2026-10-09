import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newestCheckValues, newestFunctionBody, quoted } from './sql-definitions.mjs';

// The drift tests read the definition in effect through these. Each style a migration here uses
// must be read, and a newest definition that cannot be read must fail rather than be skipped.

const lower = {
  name: '20260101000001_lower.sql',
  sql: `create or replace function public.pick(p text) returns text language plpgsql as $$
begin
  if p not in ('a', 'b') then raise exception 'bad'; end if;
  return p;
end;
$$;
create table public.things (
  id uuid primary key,
  stance text check (stance in ('a', 'b')),
  kind text not null check (kind in ('x'))
);`,
};

const upper = {
  name: '20260101000002_upper.sql',
  sql: `CREATE OR REPLACE FUNCTION public.pick(p text)
 RETURNS text
 LANGUAGE plpgsql
AS $function$
begin
  if p not in ('a', 'c') then raise exception 'bad'; end if;
  return p;
end;
$function$;
ALTER TABLE public.things ADD CONSTRAINT things_stance CHECK (stance = ANY (ARRAY['a'::text, 'c'::text]));`,
};

test('reads a lower-case definition quoted with $$', () => {
  assert.match(newestFunctionBody([lower], 'pick'), /'a', 'b'/);
  assert.deepEqual(newestCheckValues([lower], 'things', 'stance'), ['a', 'b']);
});

test('reads a newer upper-case definition quoted with $function$, over an older one', () => {
  assert.match(newestFunctionBody([lower, upper], 'pick'), /'a', 'c'/);
  assert.deepEqual(newestCheckValues([lower, upper], 'things', 'stance'), ['a', 'c']);
});

test('ignores a function that is only dropped, and a table statement with no CHECK on the column', () => {
  const later = { name: '20260101000003_later.sql', sql: 'drop function public.pick(text);\nalter table public.things add column note text;' };
  assert.match(newestFunctionBody([lower, later], 'pick'), /'a', 'b'/);
  assert.deepEqual(newestCheckValues([lower, later], 'things', 'stance'), ['a', 'b']);
});

test('fails, rather than falling back, when the newest definition cannot be read', () => {
  const broken = { name: '20260101000004_broken.sql', sql: 'create function public.pick(p text) returns text language sql immutable begin atomic select p; end;\nalter table public.things add constraint s check (stance ~ \'^[a-z]+$\');' };
  assert.throws(() => newestFunctionBody([lower, broken], 'pick'), /20260101000004_broken\.sql defines public\.pick/);
  assert.throws(() => newestCheckValues([lower, broken], 'things', 'stance'), /20260101000004_broken\.sql checks things\.stance/);
});

test('skips a CHECK that names the column only to require it null or not null', () => {
  // GOO-1045: part_visits_kind_shape says a self-finding Visit has no stance. That limits when a
  // stance may be set, not which stances exist, so it is not the stance list.
  const shape = { name: '20260101000005_shape.sql', sql: "alter table public.things add constraint shape check ((kind = 'x' and stance is null) or (kind = 'y' and stance is not null));" };
  assert.deepEqual(newestCheckValues([lower, shape], 'things', 'stance'), ['a', 'b']);
});

test('fails when nothing defines it', () => {
  assert.throws(() => newestFunctionBody([], 'pick'), /no migration defines public\.pick/);
  assert.throws(() => newestCheckValues([], 'things', 'stance'), /no migration adds a stance CHECK/);
});

test('quoted reads cast values and sorts them', () => {
  assert.deepEqual(quoted(`'b'::text, 'a'::text`), ['a', 'b']);
});
