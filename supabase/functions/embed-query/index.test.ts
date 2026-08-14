import { assertEquals } from 'jsr:@std/assert@1';
import {
  TransientError,
  queryFromBody,
  retryTransient,
  servingProviderFromResponse,
  validEmbedding,
} from './handler.ts';

Deno.test('provider extraction reads the top-level embeddings providerMetadata shape', () => {
  assertEquals(
    servingProviderFromResponse({
      providerMetadata: { gateway: { routing: { finalProvider: 'azure' } } },
    } as Parameters<typeof servingProviderFromResponse>[0]),
    'azure',
  );
  // Legacy top-level shape still wins when present.
  assertEquals(servingProviderFromResponse({ provider: 'openai' }), 'openai');
});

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

// --- Retry behaviour (GOO-425) ---------------------------------------------------
//
// Asserts what the retry DOES, not that the word appears in the source. The repo-wide
// contract test greps every call site for the invariant; it cannot tell correct handling
// from present handling.

Deno.test('retryTransient retries a transient failure and returns the later success', async () => {
  let calls = 0;
  const out = await retryTransient(() => {
    calls++;
    if (calls < 3) return Promise.reject(new TransientError('gateway 503'));
    return Promise.resolve('vector');
  });
  assertEquals(calls, 3);
  assertEquals(out, 'vector');
});

Deno.test('retryTransient gives up after the attempt budget', async () => {
  let calls = 0;
  let threw = false;
  try {
    await retryTransient(() => {
      calls++;
      return Promise.reject(new TransientError('gateway 503'));
    });
  } catch {
    threw = true;
  }
  assertEquals(calls, 3);
  assertEquals(threw, true);
});

Deno.test('retryTransient does not retry a permanent failure', async () => {
  let calls = 0;
  let threw = false;
  try {
    await retryTransient(() => {
      calls++;
      return Promise.reject(new Error('400 bad request'));
    });
  } catch {
    threw = true;
  }
  // One attempt only: a permanent error must surface immediately rather than costing
  // the user three round trips before the same answer.
  assertEquals(calls, 1);
  assertEquals(threw, true);
});
