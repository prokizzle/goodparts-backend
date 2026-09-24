// On-demand AI rename suggestions for a single IFS part (GOO-315).
//
// The mobile client calls this from the part detail screen ("Suggest a name"):
// it returns 2-3 distinct, specific name candidates grounded in the part's
// description + recent quotes. This is the synchronous counterpart to the async
// `detect-rename-candidates` worker stage (which writes one suggestion per generic
// part in the background); here the user asks for options for a specific part now.
//
// Auth: the caller's JWT is forwarded to a per-request Supabase client, so every
// read is RLS-scoped to the caller — a user can only get suggestions for their own
// part. The OpenRouter key lives only in this edge function's env (never the DB or
// the client).
// Exact pin lives in ./deno.json so this function deploys independently of the others
// (a floating `@2` range could pull a new minor between deploys).
import { createClient } from '@supabase/supabase-js';

const QUOTES_PER_PART = 5;
const DEFAULT_LIMIT = 3;
const MAX_LIMIT = 5;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const SYSTEM = `You are an IFS (Internal Family Systems) therapist's assistant. You are given ONE
inner PART — its current name, role, an optional description, and quotes drawn from the user's own
journal. Propose distinct, specific, evocative names that fit this part better than a generic label.
A good IFS part name is short and grounded in the evidence (e.g. "The Inner Critic", "Little
Caretaker"), never a bare role label alone and never a detail you can't support from the description
or quotes.

Return ONLY JSON in this exact shape:
{ "suggestions": [ { "name": "…", "confidence": 0.0-1.0, "reason": "one short sentence" } ] }`;

export interface PartRow {
  name: string;
  role_category: string | null;
  description: string | null;
}

export interface Suggestion {
  name: string;
  confidence?: number;
  reason?: string;
}

/** The user-message context for the LLM: the part and its evidence. */
// Neutralize characters that would unbalance the quoted, single-line prompt fields
// (embedded double quotes, newlines) so user-provided names/quotes can't distort it.
function clean(value: string): string {
  return value.replace(/["\n\r]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function buildUser(part: PartRow, quotes: string[], limit: number): string {
  const description = part.description && part.description.trim() ? clean(part.description) : '(none)';
  const qs = quotes.length ? quotes.map((q) => `"${clean(q)}"`).join('; ') : '(none)';
  return (
    `Propose up to ${limit} candidate names for this part.\n` +
    `PART: name: "${clean(part.name)}" (${part.role_category ?? 'unknown'}) — desc: ${description} — quotes: ${qs}`
  );
}

/** Pull the first *parseable* balanced JSON object out of a raw LLM string,
 *  tolerating code fences and trailing prose. If the first balanced block doesn't
 *  parse, keep scanning for the next `{` — the model sometimes emits a malformed
 *  fragment before the real object. Returns null when nothing parses. */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/```json/gi, '').replace(/```/g, '').trim();
  let searchFrom = 0;
  for (;;) {
    const start = cleaned.indexOf('{', searchFrom);
    if (start === -1) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < cleaned.length; i++) {
      const c = cleaned[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end === -1) return null; // no balanced close from here on
    try {
      return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      searchFrom = start + 1; // this block was malformed — look for the next one
    }
  }
}

/** Validate + clean the model's suggestions: keep well-formed, non-blank names,
 *  drop the current name and case-insensitive duplicates, cap to `limit`. */
export function parseSuggestions(raw: string, currentName: string, limit: number): Suggestion[] {
  const obj = extractJsonObject(raw);
  const arr = obj && Array.isArray(obj.suggestions) ? (obj.suggestions as unknown[]) : [];
  const seen = new Set<string>([currentName.trim().toLowerCase()]);
  const out: Suggestion[] = [];
  for (const item of arr) {
    if (typeof item !== 'object' || item === null) continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === 'string' ? r.name.trim() : '';
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      // Clamp — the model can emit confidences outside the intended 0..1 range.
      confidence: typeof r.confidence === 'number' ? Math.max(0, Math.min(1, r.confidence)) : undefined,
      reason: typeof r.reason === 'string' && r.reason.trim() ? r.reason.trim() : undefined,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Clamp the requested count into [1, MAX_LIMIT], defaulting when absent/invalid. */
export function clampLimit(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_LIMIT;
  return Math.min(Math.max(n, 1), MAX_LIMIT);
}

/** Default completion budget. Doubled once on truncation, as the worker does. */
const MAX_TOKENS = 500;
/** Cap for the one-shot truncation retry so a bad prompt cannot unbounded-retry. */
const TRUNCATION_RETRY_CAP = 2000;

/**
 * Retry transient gateway failures (429 / 5xx / network) with backoff.
 *
 * The worker has had this since GOO-415; this function classified transient errors
 * correctly and then surfaced them on the first attempt anyway, so a single blip the
 * worker absorbs became a user-visible 503 here (GOO-425).
 */
async function retryTransient<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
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

/** Token/cost usage as returned by the gateway. Mirrors the worker's LlmUsage. */
interface LlmUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  /** reasoning_tokens > 0 on a suppressed call = provider ignored effort:"none"
   * (GOO-453) — feeds the dashboard's reasoning_suppressed_ignored warn. */
  completion_tokens_details?: { reasoning_tokens?: number };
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
  // Current gateway embeddings shape: same routing object, top level.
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
 * Uses a SERVICE-ROLE client, and only ever for this insert — every read of user data
 * in this function stays on the anon+JWT client so RLS keeps scoping it to the caller.
 * llm_calls has RLS enabled with no policies (20260629000001_llm_calls.sql), so the
 * service role is the only principal that can write it; the alternative, a
 * security-definer RPC callable by any authenticated user, would let a client forge
 * rows into the same table decision 015's audit is read from.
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
  reasoning_tokens: number | null;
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
 * Where and how to reach the gateway. Passed in rather than read from env inside the
 * call so the retry and truncation behaviour below can be tested without --allow-env,
 * which is what keeps this suite runnable flag-free (see the note at the end of
 * index.test.ts).
 */
export interface GatewayConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

/** Resolve the gateway config from env. Throws if the key is absent. */
export function gatewayConfigFromEnv(): GatewayConfig {
  const apiKey = Deno.env.get('AI_GATEWAY_API_KEY');
  if (!apiKey) throw new Error('AI_GATEWAY_API_KEY is not configured');
  return {
    apiKey,
    baseUrl: Deno.env.get('AI_GATEWAY_BASE_URL') ?? 'https://ai-gateway.vercel.sh/v1',
    model: Deno.env.get('MODEL_ANALYZE') ?? 'deepseek/deepseek-v4-pro',
  };
}

/** One chat/completions call. Does not interpret truncation — the caller decides. */
async function chatCompletion(
  cfg: GatewayConfig,
  system: string,
  user: string,
  maxTokens: number,
  userId: string | null,
): Promise<{ text: string; finishReason: string | undefined }> {
  const { apiKey, baseUrl, model } = cfg;
  const startedAt = Date.now();
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.4,
        max_tokens: maxTokens,
        // No response_format — AI Gateway rejects json_object for deepseek/* (GOO-420).
        // The system prompt asks for JSON; parseSuggestions handles the body.
        //
        // Reasoning off via `effort: "none"`, NOT `enabled: false` (GOO-421 / GOO-425).
        // The latter only hides the reasoning text — the model still burns the completion
        // budget thinking, which against a 500-token cap on a reasoning model truncated
        // the JSON and returned zero suggestions with HTTP 200.
        reasoning: { effort: 'none' },
        // Per-request ZDR + non-CN provider allowlist on Vercel AI Gateway
        // (GOO-415, GOO-390) — mirrors the worker's gatewayZdrOptions. The
        // gateway intersects `only` with the model's own pool; the contract test
        // holds this inline copy element-equal to gatewayAllowedProviders.
        providerOptions: {
          gateway: {
            zeroDataRetention: true,
            // Implied by ZDR (Vercel: prompt-training is a subset of ZDR), stated so all
            // three copies say it. Every allowed provider is on the no-training list, so no
            // route changes. See worker/src/llm/gateway.ts gatewayZdrOptions (GOO-653).
            disallowPromptTraining: true,
            only: ['fireworks', 'baseten', 'togetherai', 'azure', 'deepinfra', 'digitalocean', 'openai'],
            // Reasoning-honoring providers first (2026-08-14 incident: fireworks/
            // baseten/togetherai ignore reasoning effort:none and burn the token
            // budget — this function's 500-token cap is exactly where that bites).
            // Mirrors the worker's gatewayZdrOptions; azure demoted 2026-09-23 after
            // it was measured ignoring effort:none intermittently on pro. Read the
            // full measurement in worker/src/llm/gateway.ts before reordering.
            //
            // UNFIXED here: the order is a preference, not a guarantee, so the
            // 500-token cap this comment names is still a live exposure — the worker
            // hit exactly that on a 1024-token cap (entry 50b634f4) and had to raise
            // the budget instead. No measurement exists for THIS prompt, so the cap is
            // left alone rather than guessed at.
            order: ['deepinfra', 'digitalocean', 'azure'],
          },
        },
      }),
    });
  } catch {
    // Network / DNS / TLS failure — transient, so surface a 503 (retryable), not 500.
    throw new TransientError('AI Gateway request failed');
  }
  if (res.status === 429 || res.status >= 500) {
    throw new TransientError(`AI Gateway ${res.status}`);
  }
  if (!res.ok) {
    throw new Error(`AI Gateway ${res.status}: ${await res.text().catch(() => '')}`);
  }
  const data = (await res.json()) as {
    choices?: {
      message?: {
        content?: string;
        provider_metadata?: {
          gateway?: { routing?: { resolvedProvider?: string; finalProvider?: string } };
        };
      };
      finish_reason?: string;
    }[];
    usage?: LlmUsage;
    provider?: string;
    gateway?: { provider?: string; routing?: { provider?: string } };
    openrouter_metadata?: { provider_name?: string; provider?: string };
  };
  const choice = data.choices?.[0];

  // Recorded BEFORE the caller decides truncation or empty content is a failure: those
  // cost real tokens too, and skipping the row for exactly the failure modes worth
  // trending would hide them. Fire-and-forget, as in the worker.
  void recordLlmCall({
    stage: 'suggest-part-names',
    model,
    provider: servingProviderFromResponse(data),
    user_id: userId,
    prompt_tokens: data.usage?.prompt_tokens ?? null,
    completion_tokens: data.usage?.completion_tokens ?? null,
    reasoning_tokens: data.usage?.completion_tokens_details?.reasoning_tokens ?? null,
    total_tokens: data.usage?.total_tokens ?? null,
    cost_usd: data.usage?.cost ?? null,
    latency_ms: Date.now() - startedAt,
  });

  return { text: choice?.message?.content ?? '', finishReason: choice?.finish_reason };
}

// Not `async`: it returns the retry wrapper's promise directly and awaits nothing
// itself, which deno lint's require-await rejects.
export function callGateway(
  cfg: GatewayConfig,
  system: string,
  user: string,
  userId: string | null,
): Promise<string> {
  return retryTransient(async () => {
    let result = await chatCompletion(cfg, system, user, MAX_TOKENS, userId);

    // One-shot budget bump on truncation (GOO-421), mirroring the worker. Without this
    // a truncated body reached parseSuggestions, extractJsonObject returned null, and the
    // function answered HTTP 200 with zero suggestions — the user saw "no suggestions
    // available" for what was actually a failed call, and nothing was logged.
    if (result.finishReason === 'length') {
      const bumped = Math.min(MAX_TOKENS * 2, TRUNCATION_RETRY_CAP);
      if (bumped > MAX_TOKENS) result = await chatCompletion(cfg, system, user, bumped, userId);
    }
    if (result.finishReason === 'length') {
      // Plain Error, NOT TransientError: still truncated after a doubled budget is a
      // permanent condition for this prompt, and retryTransient would re-run the whole
      // sequence — three attempts of two calls each, six requests to reach the same
      // answer. The worker throws a plain Error here for the same reason (llm.ts:195).
      throw new Error(
        `AI Gateway response truncated (finish_reason=length) for ${cfg.model} — increase max_tokens (or disable reasoning)`,
      );
    }

    // Empty content is usually a transient provider hiccup — surface it as a 503
    // (llm_unavailable) so the caller can retry, not a "successful" empty result.
    if (!result.text.trim()) throw new TransientError('AI Gateway returned empty content');
    return result.text;
  });
}

class TransientError extends Error {}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return json({ error: 'not_authenticated' }, 401);

  // Fail fast on a misconfigured deploy — missing Supabase creds (empty-string
  // client that fails obscurely) or a missing LLM key — rather than surfacing it
  // later as a generic suggest_failed.
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
  if (!supabaseUrl || !supabaseAnonKey || !Deno.env.get('AI_GATEWAY_API_KEY')) {
    return json({ error: 'server_misconfigured' }, 500);
  }

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });

  // Don't ignore the error — an unusable/expired session or a token-verification
  // failure both mean we can't establish the caller, so answer 401 either way.
  const { data: userData, error: authErr } = await supabase.auth.getUser();
  if (authErr || !userData?.user) return json({ error: 'not_authenticated' }, 401);

  let parsed: unknown;
  try {
    parsed = await req.json();
  } catch {
    return json({ error: 'invalid_body' }, 400);
  }
  // req.json() can legally yield null / a string / a number — guard before reading
  // fields so a non-object body returns invalid_body instead of throwing.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return json({ error: 'invalid_body' }, 400);
  }
  const body = parsed as { partId?: unknown; limit?: unknown };
  const partId = typeof body.partId === 'string' ? body.partId : '';
  if (!partId) return json({ error: 'part_id_required' }, 400);
  const limit = clampLimit(body.limit);

  // RLS scopes both reads to the caller — a user can't request another's part.
  const { data: part, error: partErr } = await supabase
    .from('parts')
    .select('name, role_category, description')
    .eq('id', partId)
    .maybeSingle();
  if (partErr) return json({ error: 'lookup_failed' }, 500);
  if (!part) return json({ error: 'part_not_found' }, 404);

  const { data: quoteRows, error: quoteErr } = await supabase
    .from('entry_parts')
    // Order by created_at without selecting it — PostgREST doesn't require the sort
    // column in the projection, and we only use the quote text.
    .select('quote')
    .eq('part_id', partId)
    .not('quote', 'is', null)
    .order('created_at', { ascending: false })
    .limit(QUOTES_PER_PART);
  // Don't silently treat a failed lookup as "no quotes" — that would mislabel the
  // part as insufficient (or feed the model less than it has).
  if (quoteErr) return json({ error: 'lookup_failed' }, 500);
  const quotes = (quoteRows ?? [])
    .map((r) => (typeof r.quote === 'string' ? r.quote.trim() : ''))
    .filter(Boolean);

  // Nothing for the model to ground a name in — let the client show its
  // "journal more entries" empty state rather than inventing names.
  if (quotes.length === 0 && !(part.description && part.description.trim())) {
    return json({ suggestions: [], source: 'insufficient' });
  }

  try {
    const raw = await callGateway(
      gatewayConfigFromEnv(),
      SYSTEM,
      buildUser(part as PartRow, quotes, limit),
      userData.user.id,
    );
    return json({ suggestions: parseSuggestions(raw, part.name, limit), source: 'ai' });
  } catch (e) {
    const transient = e instanceof TransientError;
    return json({ error: transient ? 'llm_unavailable' : 'suggest_failed' }, transient ? 503 : 500);
  }
}
