import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  PLATFORM_ROWS,
  SURFACE_TEST,
  checkDrift,
  diffRows,
  extractSequenceCheck,
  extractSurfaceChecks,
  parseValues,
  readOnlyQuery,
  wrapQuery,
} from './check-grant-drift.mjs';

// Run from backend/, as backend-scripts.yml does.
const surfaceSql = readFileSync(SURFACE_TEST, 'utf8');

describe('extractSurfaceChecks', () => {
  it('reads all five surfaces out of the real pgTAP file, each with its expected rows', () => {
    // Pinned so a reshaped test file fails HERE, loudly, rather than the daily check quietly
    // comparing production against fewer surfaces than it thinks it is.
    const checks = extractSurfaceChecks(surfaceSql);
    assert.deepEqual(
      checks.map((c) => [c.arity, c.rows.length > 0]),
      [
        [3, true],
        [4, true],
        [2, true],
        [5, true],
        [5, true],
      ],
    );
  });

  it('carries the query text the pgTAP assertion runs, so production is asked the same question', () => {
    for (const check of extractSurfaceChecks(surfaceSql)) {
      assert.match(check.query, /^select /);
      assert.ok(surfaceSql.includes(check.query), `query for "${check.description}" is not verbatim`);
    }
  });

  it('throws on a file with no set_eq, rather than reporting production in sync with nothing', () => {
    assert.throws(() => extractSurfaceChecks('select plan(1); select ok(true);'), /no set_eq assertions/);
  });

  it('throws on an assertion whose expected rows it cannot parse', () => {
    const sql = "select set_eq( $$ select 1 $$, $$ values $$, 'empty' );";
    assert.throws(() => extractSurfaceChecks(sql), /no expected rows parsed for: empty/);
  });
});

describe('parseValues', () => {
  it('keeps parentheses that sit inside a quoted value', () => {
    assert.deepEqual(parseValues("('claim_anonymous_data(uuid)', 'authenticated')"), [
      ['claim_anonymous_data(uuid)', 'authenticated'],
    ]);
  });

  it('drops comments, but not a -- inside a quoted value', () => {
    const values = `
       -- a comment with a (parenthesis) and 'quotes'
       ('a--b', 'x'), -- trailing comment
       ('c', 'y')`;
    assert.deepEqual(parseValues(values), [
      ['a--b', 'x'],
      ['c', 'y'],
    ]);
  });

  it('unescapes doubled quotes', () => {
    assert.deepEqual(parseValues("('it''s', 'x')"), [["it's", 'x']]);
  });
});

describe('wrapQuery', () => {
  it('renames the columns so row keys are known and cannot collide', () => {
    assert.equal(wrapQuery('select a::text, b::text', 2), 'select * from (select a::text, b::text) as q(c1, c2)');
  });
});

describe('diffRows', () => {
  it('reports a row only in production, which is what an out-of-band policy looks like', () => {
    const expected = [['rate_limits', 'x']];
    const actual = [['rate_limits', 'x'], ['rate_limits', 'rate_limits_owner_all']];
    assert.deepEqual(diffRows(expected, actual), { extra: ['rate_limits|rate_limits_owner_all'], missing: [] });
  });

  it('reports a row only in the migrations, which is a migration that did not apply', () => {
    assert.deepEqual(diffRows([['a'], ['b']], [['a']]), { extra: [], missing: ['b'] });
  });

  it('excuses only the platform rows it names', () => {
    const platform = { 'rls_auto_enable()|anon': 'reason' };
    const actual = [['rls_auto_enable()', 'anon'], ['something_else()', 'anon']];
    assert.deepEqual(diffRows([], actual, platform), { extra: ['something_else()|anon'], missing: [] });
  });

  it('never excuses a MISSING row, whatever the platform list says', () => {
    const platform = { 'a|b': 'reason' };
    assert.deepEqual(diffRows([['a', 'b']], [], platform), { extra: [], missing: ['a|b'] });
  });
});

describe('PLATFORM_ROWS', () => {
  it('names only assertions that exist, so an entry cannot outlive a renamed check unnoticed', () => {
    const descriptions = new Set(extractSurfaceChecks(surfaceSql).map((c) => c.description));
    for (const description of Object.keys(PLATFORM_ROWS)) {
      assert.ok(descriptions.has(description), `PLATFORM_ROWS names a missing assertion: ${description}`);
    }
  });

  it('gives a reason for every row it excuses', () => {
    for (const rows of Object.values(PLATFORM_ROWS)) {
      for (const [row, reason] of Object.entries(rows)) assert.ok(reason.length > 0, `${row} has no reason`);
    }
  });
});

describe('readOnlyQuery', () => {
  const respond = (status, body) => async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  });

  it('asks the READ-ONLY endpoint, never the one that can write', async () => {
    let url;
    await readOnlyQuery('ref', 'tok', 'select 1', async (u, init) => {
      url = u;
      assert.equal(init.headers.Authorization, 'Bearer tok');
      return { ok: true, status: 201, text: async () => '[]' };
    });
    assert.equal(url, 'https://api.supabase.com/v1/projects/ref/database/query/read-only');
  });

  it('throws on an HTTP error, so an unreachable production is never reported in sync', async () => {
    await assert.rejects(readOnlyQuery('ref', 'tok', 'select 1', respond(401, 'Unauthorized')), /HTTP 401/);
  });

  it('throws on a body that is not a rows array', async () => {
    await assert.rejects(readOnlyQuery('ref', 'tok', 'select 1', respond(201, { message: 'x' })), /no rows array/);
  });
});

describe('checkDrift', () => {
  it('reports each surface in sync when production returns exactly the expected rows', async () => {
    const checks = [{ description: 'd', query: 'select 1', rows: [['a', 'b']], arity: 2 }];
    const fetchImpl = async () => ({ ok: true, status: 201, text: async () => '[{"c1":"a","c2":"b"}]' });
    assert.deepEqual(await checkDrift(checks, 'ref', 'tok', fetchImpl), [{ description: 'd', extra: [], missing: [] }]);
  });

  it('reports the rows that differ', async () => {
    const checks = [{ description: 'd', query: 'select 1', rows: [['a', 'b']], arity: 2 }];
    const fetchImpl = async () => ({ ok: true, status: 201, text: async () => '[{"c1":"x","c2":"y"}]' });
    assert.deepEqual(await checkDrift(checks, 'ref', 'tok', fetchImpl), [
      { description: 'd', extra: ['x|y'], missing: ['a|b'] },
    ]);
  });
});


// A synthetic surface file shaped like section 3b, for the cases the real file cannot show.
const sequenceFixture = (allowlist) => `
create temporary view client_sequence_grants as
select c.relname::text as relname,
       (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end)::text as grantee,
       a.privilege_type::text as privilege_type
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
 cross join lateral aclexplode(c.relacl) a
 where n.nspname = 'public'
   and c.relkind = 'S'
   and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated', 'service_role'))
   -- Extension members are not ours; a comment with a semicolon; and (parens).
   and not exists (select 1 from pg_depend d
                    where d.classid = 'pg_class'::regclass and d.objid = c.oid
                      and d.deptype = 'e')
   -- ALLOWLIST: each with its reason.
   and c.relname <> all (array[${allowlist}]::text[]);

select is_empty(
  $$ select relname, grantee, privilege_type from client_sequence_grants $$,
  'no sequence grants'
);
`;

const rowsResponse = (rows) => async () => ({ ok: true, status: 201, text: async () => JSON.stringify(rows) });
const grantRow = (relname, grantee, privilege) => ({ c1: relname, c2: grantee, c3: privilege });

describe('extractSequenceCheck', () => {
  it('reads the real file: every public sequence, PUBLIC and all three API roles, no allowlisted names', () => {
    const check = extractSequenceCheck(surfaceSql);
    assert.equal(check.arity, 3);
    assert.deepEqual(check.rows, []);
    assert.deepEqual(check.allowlist, []);
    assert.match(check.description, /hold nothing on any sequence in public/);
    assert.match(check.query, /n\.nspname = 'public'/);
    assert.match(check.query, /c\.relkind = 'S'/);
    assert.match(check.query, /a\.grantee = 0/);
    assert.match(check.query, /\('anon', 'authenticated', 'service_role'\)/);
  });

  it('asks production the view query itself, extension-owned sequences excluded by pg_depend', () => {
    const { query } = extractSequenceCheck(surfaceSql);
    assert.match(query, /from \(select c\.relname::text as relname[\s\S]*\) as client_sequence_grants$/);
    assert.match(query, /d\.deptype = 'e'/);
    assert.doesNotMatch(query, /--/, 'comments are stripped, so none can swallow the wrapper');
    assert.doesNotMatch(query, /;/);
  });

  it('reads the allowlist names', () => {
    assert.deepEqual(extractSequenceCheck(sequenceFixture("'goo_synthetic_a_seq', 'goo_synthetic_b_seq'")).allowlist, [
      'goo_synthetic_a_seq',
      'goo_synthetic_b_seq',
    ]);
  });

  it('throws when the view is missing, rather than checking no sequences', () => {
    assert.throws(() => extractSequenceCheck('select plan(1);'), /client_sequence_grants view not found/);
  });

  it('throws when the is_empty assertion over the view is missing', () => {
    const sql = sequenceFixture('').replace(/select is_empty[\s\S]*$/, '');
    assert.throws(() => extractSequenceCheck(sql), /no is_empty assertion over client_sequence_grants/);
  });

  it('throws when the allowlist clause is missing, rather than guessing it is empty', () => {
    const sql = sequenceFixture('').replace(/and c\.relname <> all \(array\[\]::text\[\]\)/, 'and true');
    assert.throws(() => extractSequenceCheck(sql), /allowlist clause not found/);
  });
});

describe('checkDrift on the sequence check', () => {
  const check = extractSequenceCheck(sequenceFixture("'goo_synthetic_allowed_seq'"));

  it('passes when production returns no sequence grants', async () => {
    assert.deepEqual(await checkDrift([check], 'ref', 'tok', rowsResponse([])), [
      { description: 'no sequence grants', extra: [], missing: [] },
    ]);
  });

  it('reports a grant to anon, authenticated, service_role or PUBLIC as drift', async () => {
    const rows = [
      grantRow('goo_synthetic_seq', 'anon', 'USAGE'),
      grantRow('goo_synthetic_seq', 'authenticated', 'SELECT'),
      grantRow('goo_synthetic_seq', 'service_role', 'UPDATE'),
      grantRow('goo_synthetic_seq', 'PUBLIC', 'USAGE'),
    ];
    const [result] = await checkDrift([check], 'ref', 'tok', rowsResponse(rows));
    assert.deepEqual(result.extra, [
      'goo_synthetic_seq|PUBLIC|USAGE',
      'goo_synthetic_seq|anon|USAGE',
      'goo_synthetic_seq|authenticated|SELECT',
      'goo_synthetic_seq|service_role|UPDATE',
    ]);
    assert.deepEqual(result.missing, []);
  });

  it('sends the extension exclusion to production, so an extension-owned sequence never comes back', async () => {
    let sent;
    const fetchImpl = async (_url, init) => {
      sent = JSON.parse(init.body).query;
      return { ok: true, status: 201, text: async () => '[]' };
    };
    await checkDrift([check], 'ref', 'tok', fetchImpl);
    assert.match(sent, /d\.deptype = 'e'/);
    assert.match(sent, /as q\(c1, c2, c3\)$/);
  });

  it('honours the allowlist, and only for the sequences it names', async () => {
    const rows = [grantRow('goo_synthetic_allowed_seq', 'anon', 'USAGE'), grantRow('goo_synthetic_other_seq', 'anon', 'USAGE')];
    const [result] = await checkDrift([check], 'ref', 'tok', rowsResponse(rows));
    assert.deepEqual(result.extra, ['goo_synthetic_other_seq|anon|USAGE']);
  });
});
