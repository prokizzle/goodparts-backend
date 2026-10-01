import { assert, assertEquals, assertThrows } from 'jsr:@std/assert@1';
import {
  assertBedrockBaseUrl,
  BEDROCK_DEFAULT_BASE_URL,
  BedrockConfigError,
  bedrockEndpointFrom,
  bedrockFailure,
} from './bedrock.ts';
import {
  BEDROCK_EMBED_MODEL,
  EMBED_DIMENSIONS,
  queryFromBody,
  retryTransient,
  titanEmbedding,
  titanEmbedRequest,
  TransientError,
  validEmbedding,
} from './handler.ts';

// --- Bedrock (GOO-873) -------------------------------------------------------------
//
// bedrock.ts is byte-identical to recall-answer's and suggest-part-names' copies (the worker's
// gateway-privacy-contract test holds that); recall-answer's suite tests it in full.

Deno.test('the embedding model and width are pinned constants', () => {
  // Every vector compared with this one must come from the same model at the same width. GOO-874
  // stores Titan vectors in the embedding_1024 columns, and the web MCP route sends a 1024-wide
  // query to search_entries_1024 by its length (SEARCH_RPC_BY_WIDTH). Changing either constant
  // is a re-embed, not a config edit.
  assertEquals(BEDROCK_EMBED_MODEL, 'amazon.titan-embed-text-v2:0');
  assertEquals(EMBED_DIMENSIONS, 1024);
});

Deno.test('the Titan request is the agreed shape: invoke path, bearer key, 1024 normalized', () => {
  const [url, init] = titanEmbedRequest({ apiKey: 'bedrock-key', baseUrl: BEDROCK_DEFAULT_BASE_URL }, 'a phrase');
  assertEquals(url, 'https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.titan-embed-text-v2:0/invoke');
  assertEquals(init.method, 'POST');
  assertEquals(new Headers(init.headers).get('Authorization'), 'Bearer bedrock-key');
  assertEquals(new Headers(init.headers).get('Content-Type'), 'application/json');
  assertEquals(JSON.parse(String(init.body)), { inputText: 'a phrase', dimensions: 1024, normalize: true });
});

Deno.test('bedrockEndpointFrom needs the key and fails closed on the base URL', () => {
  const envOf = (vars: Record<string, string>) => (name: string) => vars[name];
  assertEquals(bedrockEndpointFrom(envOf({ BEDROCK_API_KEY: 'k' })), { apiKey: 'k', baseUrl: BEDROCK_DEFAULT_BASE_URL });
  assertEquals(
    bedrockEndpointFrom(envOf({ BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: `${BEDROCK_DEFAULT_BASE_URL}/` })).baseUrl,
    BEDROCK_DEFAULT_BASE_URL,
  );
  const cases: Record<string, string>[] = [
    {},
    { BEDROCK_API_KEY: '' },
    { BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: 'https://ai-gateway.vercel.sh/v1' },
    { BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: 'https://bedrock-runtime.us-east-1.amazonaws.com.evil.test' },
    { BEDROCK_API_KEY: 'k', BEDROCK_BASE_URL: 'https://bedrock-runtime.us-east-2.amazonaws.com' },
  ];
  for (const vars of cases) {
    assertThrows(() => bedrockEndpointFrom(envOf(vars)), BedrockConfigError, undefined, JSON.stringify(vars));
  }
  assertThrows(() => assertBedrockBaseUrl('https://x@bedrock-runtime.us-east-1.amazonaws.com'), BedrockConfigError);
});

Deno.test('titanEmbedding accepts exactly 1024 finite numbers and throws otherwise', () => {
  const ok = Array(1024).fill(0.01);
  assertEquals(titanEmbedding({ embedding: ok, inputTextTokenCount: 3 }), ok);
  const withNaN = Array(1024).fill(0);
  withNaN[3] = Number.NaN;
  for (const bad of [
    { embedding: Array(1536).fill(0) },
    { embedding: Array(1023).fill(0) },
    { embedding: withNaN },
    { embedding: 'nope' },
    { data: [{ embedding: ok }] }, // the gateway's shape is not Titan's
    null,
    [],
  ]) {
    const thrown = assertThrows(() => titanEmbedding(bad));
    // Permanent: retrying the same request gets the same vector back.
    assert(!(thrown instanceof TransientError));
  }
});

Deno.test('Bedrock failures classify transient vs permanent, including x-amzn-errortype', async () => {
  const failure = (status: number, headers: Record<string, string> = {}, body: unknown = {}) =>
    bedrockFailure(new Response(JSON.stringify(body), { status, headers }));
  for (const status of [429, 500, 503]) assert((await failure(status)) instanceof TransientError, `${status}`);
  for (const status of [400, 401, 403, 404]) assert(!((await failure(status)) instanceof TransientError), `${status}`);
  assert((await failure(400, { 'x-amzn-errortype': 'ModelNotReadyException:http://x' })) instanceof TransientError);
  assert((await failure(400, {}, { __type: 'com.amazon#ThrottlingException' })) instanceof TransientError);
  const invalid = await failure(400, { 'x-amzn-errortype': 'ValidationException:http://internal.amazon.com/x' });
  assert(!(invalid instanceof TransientError));
  assertEquals(invalid.message, 'Bedrock 400 ValidationException');
});

Deno.test('embed-query validates its trust-boundary inputs', () => {
  assertEquals(queryFromBody({ query: '  recurring conflict  ' }), 'recurring conflict');
  assertEquals(queryFromBody({ query: '' }), null);
  assertEquals(queryFromBody({ query: 'x'.repeat(1001) }), null);
  assertEquals(validEmbedding(Array(1024).fill(0)), true);
  assertEquals(validEmbedding(Array(1023).fill(0)), false);
  assertEquals(validEmbedding(Array(1536).fill(0)), false);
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
  const withNaN = Array(1024).fill(0);
  withNaN[7] = Number.NaN;
  assertEquals(validEmbedding(withNaN), false);

  const withInfinity = Array(1024).fill(0);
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
    if (calls < 3) return Promise.reject(new TransientError('Bedrock 503'));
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
      return Promise.reject(new TransientError('Bedrock 503'));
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
