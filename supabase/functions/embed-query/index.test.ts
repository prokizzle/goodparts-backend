import { assertEquals } from 'jsr:@std/assert@1';
import { queryFromBody, validEmbedding } from './handler.ts';

Deno.test('embed-query validates its trust-boundary inputs', () => {
  assertEquals(queryFromBody({ query: '  recurring conflict  ' }), 'recurring conflict');
  assertEquals(queryFromBody({ query: '' }), null);
  assertEquals(queryFromBody({ query: 'x'.repeat(1001) }), null);
  assertEquals(validEmbedding(Array(1536).fill(0)), true);
  assertEquals(validEmbedding(Array(1535).fill(0)), false);
});

Deno.test('embed-query measures the query it will actually send', () => {
  // The length check used to run on the RAW string, so a 999-character query arriving
  // with whitespace around it was rejected against a limit it was not over.
  const padded = `  ${'x'.repeat(999)}  `;
  assertEquals(padded.length > 1000, true);
  assertEquals(queryFromBody({ query: padded }), 'x'.repeat(999));

  // The limit still binds on the trimmed string, which is what goes upstream.
  assertEquals(queryFromBody({ query: `  ${'x'.repeat(1001)}  ` }), null);
  assertEquals(queryFromBody({ query: 'x'.repeat(1000) }), 'x'.repeat(1000));
});

Deno.test('embed-query rejects a body that is not an object with a usable query', () => {
  assertEquals(queryFromBody(null), null);
  assertEquals(queryFromBody([{ query: 'x' }]), null);
  assertEquals(queryFromBody('query'), null);
  assertEquals(queryFromBody({ query: 42 }), null);
  assertEquals(queryFromBody({}), null);
  assertEquals(queryFromBody({ query: '   ' }), null);
});

Deno.test('validEmbedding rejects non-finite values', () => {
  // A NaN reaching the halfvec cast fails in Postgres rather than here, which surfaces
  // as an opaque 500 a long way from its cause.
  const withNaN = Array(1536).fill(0);
  withNaN[7] = Number.NaN;
  assertEquals(validEmbedding(withNaN), false);

  const withInfinity = Array(1536).fill(0);
  withInfinity[7] = Number.POSITIVE_INFINITY;
  assertEquals(validEmbedding(withInfinity), false);

  assertEquals(validEmbedding('not an array'), false);
  assertEquals(validEmbedding(null), false);
});
