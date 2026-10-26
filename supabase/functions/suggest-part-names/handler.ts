// On-demand AI rename suggestions for a single IFS part (GOO-315).
//
// The mobile client calls this from the part detail screen ("Suggest a name"):
// it returns 2-3 distinct, specific name candidates grounded in the part's
// description + recent quotes. This is the synchronous counterpart to the async
// `detect-rename-candidates` worker stage (which writes one suggestion per generic
// part in the background); here the user asks for options for a specific part now.
//
// Two request shapes (GOO-1033, decision 031 step 12):
//   - INLINE, when the body has a `part` key: `{ partId, limit?, part: { name, roleCategory?,
//     description? }, quotes: string[] }`. The app sends the part and its recent quotes itself,
//     so this path reads NO table: once content columns are encrypted the function needs no
//     content from the database. Caps below (INLINE_*); a breach is 400 invalid_body. partId is
//     still required, for parity, but is not looked up.
//   - LEGACY, ids only: `{ partId, limit? }`. Reads `parts` and `entry_parts` as before. Shipped
//     OTA bundles still send it; GOO-1036 removes it once they have aged out.
//
// Auth: the caller's JWT is forwarded to a per-request Supabase client, so every
// legacy read is RLS-scoped to the caller — a user can only get suggestions for their own
// part. No Bedrock key is held here (goodparts-2td): the model call goes to the worker's
// LLM proxy with that same JWT, and the worker signs it for Bedrock's us-east-1 runtime
// host with its instance role. ./bedrock.ts only ever sends the token to the proxy.
// Exact pin lives in ./deno.json so this function deploys independently of the others
// (a floating `@2` range could pull a new minor between deploys).
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { APP_NOT_ALLOWED, appAllowed } from './app-scope.ts';
import { collectionGateRefusal, collectionGateStatus } from './collection-gate.ts';
import { bedrockEndpointFrom, bedrockFailure, invokeUrl, proxyAuthHeaders, TransientError } from './bedrock.ts';

const QUOTES_PER_PART = 5;
const DEFAULT_LIMIT = 3;
const MAX_LIMIT = 5;

/** Caps on the inline body (GOO-1033). Lengths are UTF-16 code units, as String.length counts. */
export const INLINE_NAME_MAX = 200;
export const INLINE_DESCRIPTION_MAX = 2000;
export const INLINE_ROLE_CATEGORY_MAX = 40;
/** Per quote, measured after trimming. At most QUOTES_PER_PART quotes. */
export const INLINE_QUOTE_MAX = 1000;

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
  // The role is cleaned like every other field: on the inline path (GOO-1033) it is caller text.
  const role = part.role_category == null ? 'unknown' : clean(part.role_category);
  return (
    `Propose up to ${limit} candidate names for this part.\n` +
    `PART: name: "${clean(part.name)}" (${role}) — desc: ${description} — quotes: ${qs}`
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

/** The part and its quotes, from the request (inline) or the tables (legacy). */
export interface PartEvidence {
  part: PartRow;
  quotes: string[];
}

const isOptionalText = (value: unknown, max: number): value is string | null | undefined =>
  value === undefined || value === null || (typeof value === 'string' && value.length <= max);

/**
 * Validate the inline body's `part` and `quotes` (GOO-1033). Returns null on any wrong type,
 * missing field or cap breach, which the handler answers with 400 invalid_body. Quotes are
 * trimmed and empty ones dropped, as the legacy read does with entry_parts.quote.
 */
export function parseInlineEvidence(part: unknown, quotes: unknown): PartEvidence | null {
  if (typeof part !== 'object' || part === null || Array.isArray(part)) return null;
  const p = part as { name?: unknown; roleCategory?: unknown; description?: unknown };
  if (typeof p.name !== 'string' || !p.name.trim() || p.name.length > INLINE_NAME_MAX) return null;
  if (!isOptionalText(p.roleCategory, INLINE_ROLE_CATEGORY_MAX)) return null;
  if (!isOptionalText(p.description, INLINE_DESCRIPTION_MAX)) return null;
  if (!Array.isArray(quotes) || quotes.length > QUOTES_PER_PART) return null;
  const trimmed: string[] = [];
  for (const quote of quotes) {
    if (typeof quote !== 'string') return null;
    const text = quote.trim();
    if (text.length > INLINE_QUOTE_MAX) return null;
    if (text) trimmed.push(text);
  }
  return {
    part: { name: p.name, role_category: p.roleCategory ?? null, description: p.description ?? null },
    quotes: trimmed,
  };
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
 * Retry transient Bedrock failures (429 / 5xx / network / a throttling type) with backoff.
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

/** Token usage from Bedrock's OpenAI-compatible endpoint. Mirrors the worker's LlmUsage. */
interface LlmUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  /** reasoning_tokens > 0 = the model reasoned on a call meant not to (GOO-453) —
   * feeds the dashboard's reasoning_suppressed_ignored warn. */
  completion_tokens_details?: { reasoning_tokens?: number };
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
  reasoning_tokens: number | null;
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
 * delete. It also stamps origin 'edge:suggest-part-names', so the row is never mistaken for one written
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
      p_origin: 'edge:suggest-part-names',
      p_stage: row.stage,
      p_model: row.model,
      p_provider: row.provider,
      p_prompt_tokens: row.prompt_tokens,
      p_completion_tokens: row.completion_tokens,
      p_total_tokens: row.total_tokens,
      p_reasoning_tokens: row.reasoning_tokens,
      p_cost_usd: row.cost_usd,
      p_latency_ms: row.latency_ms,
    });
    if (error) console.warn(`recordLlmCall failed (non-fatal): ${error.code ?? 'unknown'}`);
    else if (data === false) console.warn('suggest-part-names: llm_calls record refused: account or GoodParts data deleted');
  } catch {
    console.warn('recordLlmCall failed (non-fatal)');
  }
}

/** Writes one llm_calls row for a request that started at `startedAt`. */
export type LlmCallRecorder = (row: LlmCallRow, startedAt: number) => Promise<void>;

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

/** Bedrock's model id for DeepSeek V3.2; BEDROCK_CHAT_MODEL may override it. */
export const BEDROCK_CHAT_MODEL = 'deepseek.v3.2';

/**
 * Where and how to reach Bedrock. Passed in rather than read from env inside the
 * call so the retry and truncation behaviour below can be tested without --allow-env,
 * which is what keeps this suite runnable flag-free (see the note at the end of
 * index.test.ts).
 */
export interface BedrockChatConfig {
  /** The caller's own `Authorization` header, forwarded to the worker's LLM proxy. */
  authorization: string;
  /** The proxy URL, already through assertWorkerLlmUrl. */
  baseUrl: string;
  /** LLM_PROXY_EDGE_SECRET, which signs each call for the proxy (bedrock.ts). */
  edgeSecret: string;
  model: string;
}

/**
 * Resolve the Bedrock config from an env reader and the caller's header. Throws
 * BedrockConfigError on no token or a WORKER_LLM_URL off the one proxy, before any request is
 * built. A BEDROCK_CHAT_MODEL the proxy does not allow is refused there, as 404 unknown_model.
 */
export function bedrockChatConfigFrom(
  env: (name: string) => string | undefined,
  authorization: string | null,
): BedrockChatConfig {
  return { ...bedrockEndpointFrom(env, authorization), model: env('BEDROCK_CHAT_MODEL') ?? BEDROCK_CHAT_MODEL };
}

/** One chat/completions call. Does not interpret truncation — the caller decides. */
async function chatCompletion(
  cfg: BedrockChatConfig,
  system: string,
  user: string,
  maxTokens: number,
  userId: string | null,
  requestStartedAt: number,
  record: LlmCallRecorder,
): Promise<{ text: string; finishReason: string | undefined }> {
  const { model } = cfg;
  const body = JSON.stringify({
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    temperature: 0.4,
    max_tokens: maxTokens,
    // No response_format: the system prompt asks for JSON; parseSuggestions handles
    // the body.
    //
    // No reasoning field (GOO-873). DeepSeek V3.2 does not reason unless asked on
    // Bedrock, which is what the gateway's `effort: 'none'` was fighting for: a
    // reasoning model burned this 500-token cap thinking and truncated the JSON
    // (GOO-421 / GOO-425). The truncation retry below still covers a long answer.
  });
  // Signed for exactly this body, after the handler's gates passed (bedrock.ts). Outside the
  // try: a token that cannot be signed for is a BedrockConfigError, never a transient failure.
  const auth = await proxyAuthHeaders(cfg, model, body);
  const startedAt = Date.now();
  let res: Response;
  try {
    res = await fetch(invokeUrl(cfg, model), {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body,
    });
  } catch {
    // Network / DNS / TLS failure — transient, so surface a 503 (retryable), not 500.
    throw new TransientError('Bedrock request failed');
  }
  // Transient (429, 5xx, a throttling type) or permanent (400 validation, 401, 403, 404).
  // The error names the status and type only, never the body, which can echo the prompt.
  if (!res.ok) throw await bedrockFailure(res);
  const data = (await res.json()) as {
    choices?: { message?: { content?: string }; finish_reason?: string }[];
    usage?: LlmUsage;
  };
  const choice = data.choices?.[0];

  // Recorded BEFORE the caller decides truncation or empty content is a failure: those
  // cost real tokens too, and skipping the row for exactly the failure modes worth
  // trending would hide them. Never awaited: see recordInBackground.
  const usage: LlmCallRow = {
    stage: 'suggest-part-names',
    model,
    provider: 'bedrock',
    user_id: userId,
    prompt_tokens: data.usage?.prompt_tokens ?? null,
    completion_tokens: data.usage?.completion_tokens ?? null,
    reasoning_tokens: data.usage?.completion_tokens_details?.reasoning_tokens ?? null,
    total_tokens: data.usage?.total_tokens ?? null,
    // No Bedrock price table yet (GOO-873): null rather than a guessed figure.
    cost_usd: null,
    latency_ms: Date.now() - startedAt,
  };
  recordInBackground(() => record(usage, requestStartedAt));

  return { text: choice?.message?.content ?? '', finishReason: choice?.finish_reason };
}

// Not `async`: it returns the retry wrapper's promise directly and awaits nothing
// itself, which deno lint's require-await rejects.
export function callBedrock(
  cfg: BedrockChatConfig,
  system: string,
  user: string,
  userId: string | null,
  /** When the request started; the llm_calls fence refuses a row for data deleted after it. */
  requestStartedAt: number,
  record: LlmCallRecorder = recordLlmCall,
): Promise<string> {
  return retryTransient(async () => {
    let result = await chatCompletion(cfg, system, user, MAX_TOKENS, userId, requestStartedAt, record);

    // One-shot budget bump on truncation (GOO-421), mirroring the worker. Without this
    // a truncated body reached parseSuggestions, extractJsonObject returned null, and the
    // function answered HTTP 200 with zero suggestions — the user saw "no suggestions
    // available" for what was actually a failed call, and nothing was logged.
    if (result.finishReason === 'length') {
      const bumped = Math.min(MAX_TOKENS * 2, TRUNCATION_RETRY_CAP);
      if (bumped > MAX_TOKENS) {
        result = await chatCompletion(cfg, system, user, bumped, userId, requestStartedAt, record);
      }
    }
    if (result.finishReason === 'length') {
      // Plain Error, NOT TransientError: still truncated after a doubled budget is a
      // permanent condition for this prompt, and retryTransient would re-run the whole
      // sequence — three attempts of two calls each, six requests to reach the same
      // answer. The worker throws a plain Error here for the same reason (llm.ts:195).
      throw new Error(
        `Bedrock response truncated (finish_reason=length) for ${cfg.model} — increase max_tokens`,
      );
    }

    // Empty content is usually a transient provider hiccup — surface it as a 503
    // (llm_unavailable) so the caller can retry, not a "successful" empty result.
    if (!result.text.trim()) throw new TransientError('Bedrock returned empty content');
    return result.text;
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  });
}

/** What the handler reads from outside, injectable so the suite can drive the whole request. */
export interface SuggestDeps {
  env: (name: string) => string | undefined;
  /** The clock the request start is taken from; the llm_calls fence compares against it. */
  now: () => number;
  /** Defaults to recordLlmCall with `env`. */
  record?: LlmCallRecorder;
}

export function createHandler(deps: SuggestDeps): (req: Request) => Promise<Response> {
  const record: LlmCallRecorder = deps.record ?? ((row, startedAt) => recordLlmCall(row, startedAt, deps.env));
  return (req) => handle(req, deps, record);
}

export const handler = createHandler({ env: (name) => Deno.env.get(name), now: () => Date.now() });

async function handle(req: Request, deps: SuggestDeps, record: LlmCallRecorder): Promise<Response> {
  const requestStartedAt = deps.now();
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return json({ error: 'not_authenticated' }, 401);

  // Fail fast on a misconfigured deploy — missing Supabase creds (empty-string
  // client that fails obscurely), or a WORKER_LLM_URL off the one proxy — rather than
  // surfacing it later as a generic suggest_failed.
  const supabaseUrl = deps.env('SUPABASE_URL');
  const supabaseAnonKey = deps.env('SUPABASE_ANON_KEY');
  // GOO-1020: the withdrawal and collection-grant gate asks with the service key, so it is required.
  const serviceKey = deps.env('SUPABASE_SERVICE_ROLE_KEY');
  let bedrock: BedrockChatConfig;
  try {
    bedrock = bedrockChatConfigFrom(deps.env, authHeader);
  } catch {
    // BedrockConfigError. Its message names the variable, never its value.
    return json({ error: 'server_misconfigured' }, 500);
  }
  if (!supabaseUrl || !supabaseAnonKey || !serviceKey) return json({ error: 'server_misconfigured' }, 500);

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });

  // Don't ignore the error — an unusable/expired session or a token-verification
  // failure both mean we can't establish the caller, so answer 401 either way.
  const { data: userData, error: authErr } = await supabase.auth.getUser();
  if (authErr || !userData?.user) return json({ error: 'not_authenticated' }, 401);
  // GOO-856: a session bound to another app is refused before the part is read or the model is
  // called. The claim comes from the token getUser just accepted; see app-scope.ts.
  if (!appAllowed(authHeader)) return json({ error: APP_NOT_ALLOWED }, 403);
  // GOO-1020 (Nick, 2026-10-08): this sends journal quotes to Bedrock, so an account that has
  // withdrawn collection, or (with the collection_grant_gate switch on) holds no live collection
  // grant of its own, is refused before the body is read or a part is looked up.
  const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const gate = await collectionGateRefusal(admin, userData.user.id, { checkWithdrawal: true });
  if (gate !== null) return json({ error: gate }, collectionGateStatus(gate));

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
  const body = parsed as { partId?: unknown; limit?: unknown; part?: unknown; quotes?: unknown };
  const partId = typeof body.partId === 'string' ? body.partId : '';
  if (!partId) return json({ error: 'part_id_required' }, 400);
  const limit = clampLimit(body.limit);

  let evidence: PartEvidence;
  if ('part' in body) {
    // Inline: everything comes from the request; no table is read.
    const inline = parseInlineEvidence(body.part, body.quotes);
    if (!inline) return json({ error: 'invalid_body' }, 400);
    evidence = inline;
  } else {
    const read = await readPartEvidence(supabase, partId);
    if (read instanceof Response) return read;
    evidence = read;
  }
  const { quotes } = evidence;
  const part = await withoutDescriptionUnderBegunDelete(supabase, userData.user.id, evidence.part);
  if (part instanceof Response) return part;

  // Nothing for the model to ground a name in — let the client show its
  // "journal more entries" empty state rather than inventing names.
  if (quotes.length === 0 && !(part.description && part.description.trim())) {
    return json({ suggestions: [], source: 'insufficient' });
  }

  try {
    const raw = await callBedrock(
      bedrock,
      SYSTEM,
      buildUser(part, quotes, limit),
      userData.user.id,
      requestStartedAt,
      record,
    );
    return json({ suggestions: parseSuggestions(raw, part.name, limit), source: 'ai' });
  } catch (e) {
    const transient = e instanceof TransientError;
    return json({ error: transient ? 'llm_unavailable' : 'suggest_failed' }, transient ? 503 : 500);
  }
}

/**
 * The legacy body's reads (GOO-1036: remove with the legacy path). RLS scopes both reads to the
 * caller, so a user can't request another's part. Returns the error reply on a failed lookup.
 */
async function readPartEvidence(
  supabase: SupabaseClient,
  partId: string,
): Promise<PartEvidence | Response> {
  // GOO-1036: remove
  const { data: part, error: partErr } = await supabase
    .from('parts')
    .select('name, role_category, description')
    .eq('id', partId)
    .maybeSingle();
  if (partErr) return json({ error: 'lookup_failed' }, 500);
  if (!part) return json({ error: 'part_not_found' }, 404);

  // GOO-1036: remove
  const { data: quoteRows, error: quoteErr } = await supabase
    .from('entry_parts')
    // Order by created_at without selecting it — PostgREST doesn't require the sort
    // column in the projection, and we only use the quote text.
    // GOO-1040: never a quote from an entry under a begun delete; the inner join drops its rows.
    .select('quote, entries!inner(deleting_at)')
    .eq('part_id', partId)
    .is('entries.deleting_at', null)
    .not('quote', 'is', null)
    .order('created_at', { ascending: false })
    .limit(QUOTES_PER_PART);
  // Don't silently treat a failed lookup as "no quotes" — that would mislabel the
  // part as insufficient (or feed the model less than it has).
  if (quoteErr) return json({ error: 'lookup_failed' }, 500);
  const quotes = (quoteRows ?? [])
    .map((r) => (typeof r.quote === 'string' ? r.quote.trim() : ''))
    .filter(Boolean);
  return { part: part as PartRow, quotes };
}

/**
 * GOO-1040 (decision 032, option b): the part as the model may see it. While a single-entry delete
 * is begun on the caller's account (any entry with deleting_at set), no description is sent, from
 * the request or the table: a description may be model text derived from the doomed entry, which
 * parts it fed is not readable here (entry_part_unlinks has no client grant), and the inline body
 * cannot say who wrote one. The worker does no model work for the account meanwhile either. An
 * id-only read, made only when there is a description to withhold, scoped to the caller (and by RLS).
 * Returns the error reply on a failed read.
 */
async function withoutDescriptionUnderBegunDelete(
  supabase: SupabaseClient,
  uid: string,
  part: PartRow,
): Promise<PartRow | Response> {
  if (!(part.description && part.description.trim())) return part;
  const { data, error } = await supabase
    .from('entries')
    .select('id')
    .eq('user_id', uid)
    .not('deleting_at', 'is', null)
    .limit(1);
  if (error) return json({ error: 'lookup_failed' }, 500);
  return (data ?? []).length > 0 ? { ...part, description: null } : part;
}
