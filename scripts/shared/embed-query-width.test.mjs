import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * embed-query's vector width and its consumers must agree.
 *
 * GOO-873 moved embed-query from the gateway's 1536-wide embedding to Amazon Titan Text
 * Embeddings V2 at 1024. The web MCP route checks the width it gets back and threw on
 * anything but 1536, so the move would have failed every ChatGPT semantic search, and no
 * suite on either side noticed: the two live in different surfaces and each passed alone.
 * This ties the route's accepted widths to the constant embed-query exports.
 *
 * search_entries (the RPC both feed) is SQL and changes width in GOO-874, deployed with
 * embed-query; it is not checked here.
 */

const EMBED_QUERY = new URL('../supabase/functions/embed-query/handler.ts', import.meta.url);
const MCP_ROUTE = new URL('../../apps/goodparts-web/src/app/mcp/route.ts', import.meta.url);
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
