import { assertEquals } from 'jsr:@std/assert@1';
import { queryFromBody, validEmbedding } from './handler.ts';

Deno.test('embed-query validates its trust-boundary inputs', () => {
  assertEquals(queryFromBody({ query: '  recurring conflict  ' }), 'recurring conflict');
  assertEquals(queryFromBody({ query: '' }), null);
  assertEquals(queryFromBody({ query: 'x'.repeat(1001) }), null);
  assertEquals(validEmbedding(Array(1536).fill(0)), true);
  assertEquals(validEmbedding(Array(1535).fill(0)), false);
});
