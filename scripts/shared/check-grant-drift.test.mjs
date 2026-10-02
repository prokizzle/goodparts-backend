import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  PLATFORM_ROWS,
  SURFACE_TEST,
  checkDrift,
  diffRows,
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
