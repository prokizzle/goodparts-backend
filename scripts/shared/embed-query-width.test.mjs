import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

/**
 * embed-query's vector width and its consumers must agree.
 *
 * GOO-873 moved embed-query from the gateway's 1536-wide embedding to Amazon Titan Text
 * Embeddings V2 at 1024. The web MCP route checks the width it gets back and threw on
 * anything but 1536, so the move would have failed every ChatGPT semantic search, and no
 * suite on either side noticed: the two live in different surfaces and each passed alone.
 * This ties the route's accepted widths to the constant embed-query exports.
 *
 * GOO-874 added the other half: the route sends each width to the search RPC for that width
 * (SEARCH_RPC_BY_WIDTH in apps/goodparts-web/src/lib/mcp-journal-reads.ts), so every accepted
 * width must name an RPC, and that RPC's latest migration must declare the same width. A 1024
 * vector reaching the 1536 RPC would not be refused by the signature (PostgreSQL drops argument
 * type modifiers), only by pgvector at the first comparison, as a failed search.
 */

const EMBED_QUERY = new URL('../supabase/functions/embed-query/handler.ts', import.meta.url);
const MCP_ROUTE = new URL('../../apps/goodparts-web/src/app/mcp/route.ts', import.meta.url);
const JOURNAL_READS = new URL('../../apps/goodparts-web/src/lib/mcp-journal-reads.ts', import.meta.url);
const MIGRATIONS = new URL('../supabase/migrations/', import.meta.url);
const read = (url) => readFileSync(url, 'utf8');

/** The numeric literal embed-query exports as its width. */
export function embedDimensions(source) {
  const match = source.match(/export const EMBED_DIMENSIONS = (\d+);/);
  assert.ok(match, 'embed-query no longer exports EMBED_DIMENSIONS as a number literal');
  return Number(match[1]);
}

/** The widths the MCP route accepts, from its EMBED_QUERY_DIMENSIONS literal. */
export function acceptedDimensions(source) {
  const match = source.match(/const EMBED_QUERY_DIMENSIONS(?::[^=]+)? = \[([^\]]*)\]/);
  assert.ok(match, 'the MCP route no longer lists EMBED_QUERY_DIMENSIONS');
  return match[1].split(',').map((entry) => entry.trim()).filter(Boolean).map(Number);
}

test('the parsers read the declarations they are written for', () => {
  assert.equal(embedDimensions('export const EMBED_DIMENSIONS = 1024;'), 1024);
  assert.deepEqual(
    acceptedDimensions('const EMBED_QUERY_DIMENSIONS: readonly number[] = [1536, 1024];'),
    [1536, 1024],
  );
  assert.throws(() => embedDimensions('export const EMBED_DIMENSIONS = WIDTH;'));
});

test("the MCP route accepts embed-query's vector width", () => {
  const width = embedDimensions(read(EMBED_QUERY));
  const accepted = acceptedDimensions(read(MCP_ROUTE));
  assert.ok(accepted.every(Number.isInteger), `non-integer width in ${accepted}`);
  assert.ok(accepted.includes(width),
    `embed-query returns ${width}-wide vectors; apps/goodparts-web/src/app/mcp/route.ts accepts ${accepted}`);
});

test('the MCP route checks the width through the list, not a literal', () => {
  const route = read(MCP_ROUTE);
  assert.match(route, /EMBED_QUERY_DIMENSIONS\.includes\(vector\.length\)/);
  assert.doesNotMatch(route, /vector\.length\s*[!=]==?\s*\d/, 'a hard-coded width bypasses this check');
});

/** width -> RPC name, from SEARCH_RPC_BY_WIDTH's object literal. */
export function searchRpcs(source) {
  const match = source.match(/SEARCH_RPC_BY_WIDTH[^=]*=\s*Object\.freeze\(\{([^}]*)\}\)/);
  assert.ok(match, 'mcp-journal-reads.ts no longer declares SEARCH_RPC_BY_WIDTH as a frozen literal');
  return Object.fromEntries(
    [...match[1].matchAll(/(\d+)\s*:\s*"([a-z_0-9]+)"/g)].map(([, width, rpc]) => [Number(width), rpc]),
  );
}

/** The width the LATEST migration defining public.<rpc> declares for query_embedding, or null. */
export function declaredWidth(migrations, rpc) {
  const pattern = new RegExp(
    `create or replace function public\\.${rpc}\\(\\s*query_embedding extensions\\.halfvec\\((\\d+)\\)`,
    'i',
  );
  let width = null;
  for (const { text } of migrations) {
    const match = text.match(pattern);
    if (match) width = Number(match[1]);
  }
  return width;
}

const migrations = () =>
  readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, text: readFileSync(new URL(name, MIGRATIONS), 'utf8') }));

test('the search-RPC parsers read the declarations they are written for', () => {
  assert.deepEqual(
    searchRpcs('export const SEARCH_RPC_BY_WIDTH: Readonly<Record<number, string>> = Object.freeze({\n  1536: "search_entries",\n  1024: "search_entries_1024",\n});'),
    { 1536: 'search_entries', 1024: 'search_entries_1024' },
  );
  const sql = (w) => ({ text: `create or replace function public.search_entries(\n  query_embedding extensions.halfvec(${w}),` });
  assert.equal(declaredWidth([sql(1536), sql(1024)], 'search_entries'), 1024, 'the latest definition wins');
  assert.equal(declaredWidth([sql(1536)], 'search_entries_1024'), null);
});

test('every width the MCP route accepts is searched by an RPC declared at that width (GOO-874)', () => {
  const accepted = acceptedDimensions(read(MCP_ROUTE));
  const rpcs = searchRpcs(read(JOURNAL_READS));
  const all = migrations();
  for (const width of accepted) {
    const rpc = rpcs[width];
    assert.ok(rpc, `the route accepts ${width}-wide vectors but SEARCH_RPC_BY_WIDTH has no RPC for them`);
    assert.equal(declaredWidth(all, rpc), width, `${rpc} is not declared with a halfvec(${width}) query_embedding`);
  }
  assert.ok(rpcs[embedDimensions(read(EMBED_QUERY))], "embed-query's own width has a search RPC");
});
