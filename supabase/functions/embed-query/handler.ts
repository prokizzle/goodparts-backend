// Authenticated query embeddings for RLS-scoped semantic search (GOO-144).
//
// Embeds through Amazon Titan Text Embeddings V2 on AWS Bedrock in us-east-1, called directly
// with a bearer Bedrock API key (GOO-873). ./bedrock.ts only ever sends the key to that one host.
// The model and its 1024 dimensions are constants, not env: every stored vector has to come
// from the same model at the same width, so neither is a deploy setting.
// Exact pin lives in ./deno.json so this function deploys independently of the others.
import { createClient } from '@supabase/supabase-js';
import { APP_NOT_ALLOWED, appAllowed } from './app-scope.ts';
import { collectionGateRefusal, collectionGateStatus } from './collection-gate.ts';
import {
  type BedrockEndpoint,
  bedrockEndpointFrom,
  bedrockFailure,
  invokeUrl,
  proxyAuthHeaders,
  TransientError,
} from './bedrock.ts';

export { BedrockConfigError, TransientError } from './bedrock.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

/** Bedrock's model id for Titan Text Embeddings V2. Not env-overridable (GOO-873). */
export const BEDROCK_EMBED_MODEL = 'amazon.titan-embed-text-v2:0';
/** The width requested from Titan and required of its answer. Not env-overridable (GOO-873). */
export const EMBED_DIMENSIONS = 1024;

// Titan V2 takes up to 8,192 tokens or 50,000 characters; a search phrase is far inside both.
const MAX_QUERY_LENGTH = 1000;

export function queryFromBody(body: unknown) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const query = (body as { query?: unknown }).query;
  if (typeof query !== 'string') return null;
  // Measure what is actually sent upstream, which is the TRIMMED string. Measuring the
  // raw one rejected a 999-character query that happened to arrive with whitespace
  // around it — the caller sees a limit they are not actually over.
  const trimmed = query.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_QUERY_LENGTH ? trimmed : null;
}

export function validEmbedding(value: unknown): value is number[] {
  return Array.isArray(value) && value.length === EMBED_DIMENSIONS && value.every(Number.isFinite);
}

/** Titan V2's InvokeModel answer. */
interface TitanEmbeddingResponse {
  embedding?: unknown;
  inputTextTokenCount?: unknown;
}

/**
 * The vector from a Titan answer, or a thrown plain Error (permanent: the same request would
 * get the same answer) when it is not exactly EMBED_DIMENSIONS finite numbers.
 */
export function titanEmbedding(payload: unknown): number[] {
  const embedding = typeof payload === 'object' && payload !== null
    ? (payload as TitanEmbeddingResponse).embedding
    : undefined;
  if (!validEmbedding(embedding)) throw new Error(`Bedrock embedding is not ${EMBED_DIMENSIONS} finite numbers`);
  return embedding;
}

/** Titan's input token count, when it is a usable count. */
function inputTokens(payload: unknown): number | null {
  const count = typeof payload === 'object' && payload !== null
    ? (payload as TitanEmbeddingResponse).inputTextTokenCount
    : undefined;
  return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null;
}

/**
 * The InvokeModel request for one query, through the worker's LLM proxy: URL and init, the
 * caller's own token and this function's signature over the exact body (bedrock.ts), the fixed
 * model and width. Built only after the gates above it in the handler have passed.
 */
export async function titanEmbedRequest(endpoint: BedrockEndpoint, query: string): Promise<[string, RequestInit]> {
  const body = JSON.stringify({ inputText: query, dimensions: EMBED_DIMENSIONS, normalize: true });
  return [
    invokeUrl(endpoint, BEDROCK_EMBED_MODEL),
    {
      method: 'POST',
      headers: {
        ...(await proxyAuthHeaders(endpoint, BEDROCK_EMBED_MODEL, body)),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body,
    },
  ];
}

/** One llm_calls row's usage. Tokens, cost and latency only, never the request's content. */
export interface LlmCallRow {
  stage: string;
  model: string;
  provider: string | null;
  user_id: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number;
}

/**
 * Write one llm_calls row through record_edge_llm_call (GOO-974).
 *
 * Uses a SERVICE-ROLE client, and only ever for this call — every read of user data stays on
 * the anon+JWT client so RLS keeps scoping it to the caller. The RPC is service-role only and
 * is the fence (migration 20261007000080): under the account write lock it writes only while the
 * account exists and its GoodParts data was not deleted after `startedAt`, the time the request
 * started, so the row cannot outlive delete_account, a claim, the retention sweep or a per-app
 * delete. It also stamps origin 'edge:embed-query', so the row is never mistaken for one written
 * before the column existed.
 *
 * Best-effort exactly as the worker's recordLlmCall is: telemetry must never fail a user's
 * request, so every error here is logged and swallowed. `env` is injectable so the suite runs
 * without --allow-env.
 */
export async function recordLlmCall(
  row: LlmCallRow,
  startedAt: number,
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
): Promise<void> {
  try {
    const url = env('SUPABASE_URL');
    const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceKey) {
      // Name the variable that is actually absent. Reporting only the service key sent
      // debugging the wrong way when SUPABASE_URL was the missing one.
      const missing = [!url && 'SUPABASE_URL', !serviceKey && 'SUPABASE_SERVICE_ROLE_KEY']
        .filter(Boolean)
        .join(' and ');
      console.warn(`llm telemetry skipped: ${missing} not configured`);
      return;
    }
    const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
    const { data, error } = await admin.rpc('record_edge_llm_call', {
      p_uid: row.user_id,
      p_started_at: new Date(startedAt).toISOString(),
      p_origin: 'edge:embed-query',
      p_stage: row.stage,
      p_model: row.model,
      p_provider: row.provider,
      p_prompt_tokens: row.prompt_tokens,
      p_completion_tokens: row.completion_tokens,
      p_total_tokens: row.total_tokens,
      p_reasoning_tokens: null,
      p_cost_usd: row.cost_usd,
      p_latency_ms: row.latency_ms,
    });
    if (error) console.warn(`recordLlmCall failed (non-fatal): ${error.code ?? 'unknown'}`);
    else if (data === false) console.warn('embed-query: llm_calls record refused: account or GoodParts data deleted');
  } catch {
    console.warn('recordLlmCall failed (non-fatal)');
  }
}

/**
 * Start a telemetry write without the response waiting on it. record_edge_llm_call can wait up to
 * 2s on the account write lock, so the task is handed to EdgeRuntime.waitUntil, which keeps it
 * alive past the response where the runtime allows; otherwise isolate teardown would drop the
 * row. A recorder that throws, synchronously or not, is logged without its error and never
 * reaches the caller.
 */
export function recordInBackground(record: () => Promise<void>): void {
  let task: Promise<void>;
  try {
    task = record();
  } catch (e) {
    task = Promise.reject(e);
  }
  runInBackground(task.catch(() => console.warn('recordLlmCall failed (non-fatal)')));
}

/** Keep a background task alive past the response where the edge runtime allows it. */
export function runInBackground(task: Promise<unknown>): void {
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (p: Promise<unknown>) => void } }).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(task);
}

/** What the handler reads from outside, injectable so the suite can drive the whole request. */
export interface EmbedDeps {
  env: (name: string) => string | undefined;
  /** The clock the request start is taken from; the llm_calls fence compares against it. */
  now: () => number;
  /** Defaults to recordLlmCall with `env`. */
  record?: (row: LlmCallRow, startedAt: number) => Promise<void>;
}

/**
 * Retry transient Bedrock failures (429 / 5xx / network / a throttling type) with backoff.
 *
 * The worker has had this since GOO-415. This function classified transient failures
 * correctly — it answered 503 rather than 500 — but never retried, so a single blip the
 * worker absorbs silently became a failed search for the user (GOO-425).
 */
export async function retryTransient<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!(err instanceof TransientError) || i === attempts - 1) break;
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
    }
  }
  throw lastErr;
}

/** The one call processingWithdrawn makes; the anon+JWT client, so the RPC reads auth.uid(). */
interface WithdrawalRpcClient {
  rpc(fn: 'active_processing_withdrawals', args: { p_expected_uid: string; p_app: 'goodparts' }): PromiseLike<{
    data: unknown;
    error: unknown;
  }>;
}

/**
 * Whether the caller has an active GoodParts withdrawal in any scope, or null when that cannot be
 * told: a failed or missing RPC, or an answer that is not rows. The RPC returns active episodes
 * only (20261002000008), so any row at all is a refusal.
 */
export async function processingWithdrawn(client: WithdrawalRpcClient, uid: string): Promise<boolean | null> {
  try {
    const { data, error } = await client.rpc('active_processing_withdrawals', { p_expected_uid: uid, p_app: 'goodparts' });
    if (error || !Array.isArray(data)) return null;
    return data.length > 0;
  } catch {
    return null;
  }
}

export function createHandler(deps: EmbedDeps): (req: Request) => Promise<Response> {
  const record = deps.record ?? ((row: LlmCallRow, startedAt: number) => recordLlmCall(row, startedAt, deps.env));
  return (req) => handle(req, deps, record);
}

export const handler = createHandler({ env: (name) => Deno.env.get(name), now: () => Date.now() });

async function handle(
  req: Request,
  deps: EmbedDeps,
  record: (row: LlmCallRow, startedAt: number) => Promise<void>,
): Promise<Response> {
  const requestStartedAt = deps.now();
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const authHeader = req.headers.get('Authorization');
  const supabaseUrl = deps.env('SUPABASE_URL');
  const supabaseAnonKey = deps.env('SUPABASE_ANON_KEY');
  // GOO-1020: the collection-grant gate asks with the service key, so it is required now.
  const serviceKey = deps.env('SUPABASE_SERVICE_ROLE_KEY');
  if (!authHeader) return json({ error: 'not_authenticated' }, 401);
  // A WORKER_LLM_URL off the one proxy is a config error before any request is built, so the
  // caller's token cannot be sent anywhere else (goodparts-2td).
  let endpoint: BedrockEndpoint;
  try {
    endpoint = bedrockEndpointFrom(deps.env, authHeader);
  } catch {
    return json({ error: 'server_misconfigured' }, 500);
  }
  if (!supabaseUrl || !supabaseAnonKey || !serviceKey) return json({ error: 'server_misconfigured' }, 500);

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) return json({ error: 'not_authenticated' }, 401);
  // GOO-856: a session bound to another app is refused before the body is read or Titan is
  // called. The claim comes from the token getUser just accepted; see app-scope.ts.
  if (!appAllowed(authHeader)) return json({ error: APP_NOT_ALLOWED }, 403);
  // GOO-1021: the query is journal-derived text bound for Bedrock, so an account that has
  // withdrawn GoodParts processing in EITHER scope is refused here, not only by the ChatGPT
  // connector that calls this. Strictest reading: collection covers sending journal text, and the
  // connector, this function's one caller, is optional sharing. A check that cannot answer refuses.
  const withdrawn = await processingWithdrawn(supabase, data.user.id);
  if (withdrawn === null) return json({ error: 'withdrawal_check_unavailable' }, 503);
  if (withdrawn) return json({ error: 'processing_withdrawn' }, 403);
  // GOO-1020: with the collection_grant_gate switch on, an account with no live collection grant of
  // its own sends nothing to Titan. The withdrawal is checked above, in either scope.
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const gate = await collectionGateRefusal(admin, data.user.id, { checkWithdrawal: false });
  if (gate !== null) return json({ error: gate }, collectionGateStatus(gate));

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid_body' }, 400);
  }
  const query = queryFromBody(body);
  if (!query) return json({ error: 'invalid_query' }, 400);

  let response: { res: Response; latencyMs: number };
  try {
    response = await retryTransient(async () => {
      const startedAt = Date.now();
      let res: Response;
      try {
        res = await fetch(...(await titanEmbedRequest(endpoint, query)));
      } catch {
        // Network / DNS / TLS — transient, so retryTransient backs off rather than
        // failing the user's search on a single blip (GOO-425).
        throw new TransientError('network');
      }
      // Transient (429, 5xx, a throttling type) is thrown and retried; a permanent failure
      // (400 validation, 401, 403, 404) comes back as a Response and is answered below.
      if (!res.ok) {
        const failure = await bedrockFailure(res);
        if (failure instanceof TransientError) throw failure;
      }
      // Latency is measured per HTTP call and carried out of the closure, so a run that
      // needed two attempts reports the successful attempt's latency rather than the sum.
      return { res, latencyMs: Date.now() - startedAt };
    });
  } catch {
    // Exhausted the retries, or a network failure that never became a Response.
    return json({ error: 'embedding_unavailable' }, 503);
  }
  if (!response.res.ok) return json({ error: 'embedding_failed' }, 500);

  // Parsing is inside the try for the same reason the fetch is: an upstream that answers
  // 200 with a truncated or non-JSON body throws, and an uncaught throw leaves Deno.serve
  // to return a bare 500 with none of the CORS headers every other path sets — so a
  // browser client sees an opaque CORS failure instead of a readable error.
  let payload: unknown;
  try {
    payload = await response.res.json();
  } catch {
    return json({ error: 'embedding_failed' }, 500);
  }

  // Recorded before the embedding is validated: a 200 carrying an unusable vector still
  // cost tokens, and skipping the row for exactly that case would hide it. Never awaited: see
  // recordInBackground.
  const tokens = inputTokens(payload);
  const usage: LlmCallRow = {
    stage: 'embed-query',
    model: BEDROCK_EMBED_MODEL,
    provider: 'bedrock',
    user_id: data.user.id,
    // Titan reports input tokens only; an embedding has no completion.
    prompt_tokens: tokens,
    completion_tokens: null,
    total_tokens: tokens,
    // No Bedrock price table yet (GOO-873): null rather than a guessed figure.
    cost_usd: null,
    latency_ms: response.latencyMs,
  };
  recordInBackground(() => record(usage, requestStartedAt));

  let embedding: number[];
  try {
    embedding = titanEmbedding(payload);
  } catch {
    return json({ error: 'invalid_embedding' }, 500);
  }
  return json({ embedding });
}
