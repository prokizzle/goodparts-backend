// Authenticated query embeddings for RLS-scoped semantic search (GOO-144).
// Exact pin lives in ./deno.json so this function deploys independently of the others.
import { createClient } from '@supabase/supabase-js';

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
  return Array.isArray(value) && value.length === 1536 && value.every(Number.isFinite);
}

export class TransientError extends Error {}

/** Token/cost usage as returned by the gateway. Mirrors the worker's LlmUsage. */
interface LlmUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
}

interface EmbeddingResponse {
  data?: Array<{ embedding?: unknown }>;
  usage?: LlmUsage;
  provider?: string;
  gateway?: { provider?: string; routing?: { provider?: string } };
  openrouter_metadata?: { provider_name?: string; provider?: string };
}

/**
 * Serving provider from a gateway response. Read defensively across the shapes the
 * gateway has been seen to use — mirrors servingProviderFromResponse in the worker.
 * GOO-424 tracks the calls where none of these are present.
 */
export function servingProviderFromResponse(data: {
  provider?: string;
  gateway?: { provider?: string; routing?: { provider?: string } };
  openrouter_metadata?: { provider_name?: string; provider?: string };
  // Current gateway chat shape (2026-08): provider nested in the first choice's
  // message; every top-level shape came back empty post-cutover (provider=null
  // in llm_calls, 2026-08-14 incident). Mirrors the worker's extractor.
  choices?: {
    message?: {
      provider_metadata?: {
        gateway?: { routing?: { resolvedProvider?: string; finalProvider?: string } };
      };
    };
  }[];
  // Current gateway embeddings shape — the one THIS function actually receives:
  // same routing object, at the response top level.
  providerMetadata?: {
    gateway?: { routing?: { resolvedProvider?: string; finalProvider?: string } };
  };
}): string | null {
  const routing =
    data.choices?.[0]?.message?.provider_metadata?.gateway?.routing ??
    data.providerMetadata?.gateway?.routing;
  return (
    data.provider ??
    data.gateway?.provider ??
    data.gateway?.routing?.provider ??
    routing?.resolvedProvider ??
    routing?.finalProvider ??
    data.openrouter_metadata?.provider_name ??
    data.openrouter_metadata?.provider ??
    null
  );
}

/**
 * Write one llm_calls row.
 *
 * Uses a SERVICE-ROLE client, and only ever for this insert — the caller's query and
 * every read of user data stay on the anon+JWT client so RLS keeps scoping them to the
 * caller. llm_calls has RLS enabled with no policies (20260629000001_llm_calls.sql), so
 * the service role is the only principal that can write it; the alternative, a
 * security-definer RPC callable by any authenticated user, would let a client forge rows
 * into the same table decision 015's audit is read from.
 *
 * Best-effort exactly as the worker's recordLlmCall is: telemetry must never fail a
 * user's request, so every error here is logged and swallowed.
 */
async function recordLlmCall(row: {
  stage: string;
  model: string;
  provider: string | null;
  user_id: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  total_tokens: number | null;
  cost_usd: number | null;
  latency_ms: number;
}): Promise<void> {
  try {
    const url = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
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
    const { error } = await admin.from('llm_calls').insert(row);
    if (error) console.warn(`recordLlmCall failed (non-fatal): ${error.message}`);
  } catch (e) {
    console.warn('recordLlmCall failed (non-fatal)', e);
  }
}

/**
 * Retry transient gateway failures (429 / 5xx / network) with backoff.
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

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const authHeader = req.headers.get('Authorization');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const gatewayKey = Deno.env.get('AI_GATEWAY_API_KEY');
  if (!authHeader) return json({ error: 'not_authenticated' }, 401);
  if (!supabaseUrl || !supabaseAnonKey || !gatewayKey) return json({ error: 'server_misconfigured' }, 500);

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const { data, error } = await supabase.auth.getUser();
  if (error || !data.user) return json({ error: 'not_authenticated' }, 401);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'invalid_body' }, 400);
  }
  const query = queryFromBody(body);
  if (!query) return json({ error: 'invalid_query' }, 400);

  const model = Deno.env.get('MODEL_EMBEDDING') ?? 'openai/text-embedding-3-small';
  let response: { res: Response; latencyMs: number };
  try {
    response = await retryTransient(async () => {
      const startedAt = Date.now();
      let res: Response;
      try {
        res = await fetch(
          `${Deno.env.get('AI_GATEWAY_BASE_URL') ?? 'https://ai-gateway.vercel.sh/v1'}/embeddings`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${gatewayKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model,
              input: query,
              // Per-request ZDR + non-CN provider allowlist on Vercel AI Gateway
              // (GOO-415, GOO-390) — mirrors the worker's gatewayZdrOptions. The
              // gateway intersects `only` with the model's own pool; the contract
              // test holds this inline copy element-equal to gatewayAllowedProviders.
              providerOptions: {
                gateway: {
                  zeroDataRetention: true,
                  // Implied by ZDR, stated so all three copies say it; no route changes.
                  // See worker/src/llm/gateway.ts gatewayZdrOptions (GOO-653).
                  disallowPromptTraining: true,
                  only: ['fireworks', 'baseten', 'togetherai', 'azure', 'deepinfra', 'digitalocean', 'openai'],
                  // Uniform with the worker + suggest-part-names; inert for
                  // embeddings (azure is the only ZDR route, and embeddings
                  // never reason) but keeps the three copies byte-comparable.
                  order: ['azure', 'deepinfra', 'digitalocean'],
                },
              },
            }),
          },
        );
      } catch {
        // Network / DNS / TLS — transient, so retryTransient backs off rather than
        // failing the user's search on a single blip (GOO-425).
        throw new TransientError('network');
      }
      if (res.status === 429 || res.status >= 500) throw new TransientError(`gateway ${res.status}`);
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
  let payload: EmbeddingResponse;
  try {
    payload = (await response.res.json()) as EmbeddingResponse;
  } catch {
    return json({ error: 'embedding_failed' }, 500);
  }

  // Recorded before the embedding is validated: a 200 carrying an unusable vector still
  // cost tokens, and skipping the row for exactly that case would hide it. Fire-and-forget.
  void recordLlmCall({
    stage: 'embed-query',
    model,
    provider: servingProviderFromResponse(payload),
    user_id: data.user.id,
    prompt_tokens: payload.usage?.prompt_tokens ?? null,
    completion_tokens: payload.usage?.completion_tokens ?? null,
    total_tokens: payload.usage?.total_tokens ?? null,
    cost_usd: payload.usage?.cost ?? null,
    latency_ms: response.latencyMs,
  });

  const embedding = payload.data?.[0]?.embedding;
  return validEmbedding(embedding) ? json({ embedding }) : json({ error: 'invalid_embedding' }, 500);
}
