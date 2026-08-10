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

async function callOpenRouter(system: string, user: string): Promise<string> {
  const apiKey = Deno.env.get('OPENROUTER_API_KEY');
  if (!apiKey) throw new Error('OPENROUTER_API_KEY is not configured');
  const baseUrl = Deno.env.get('OPENROUTER_BASE_URL') ?? 'https://openrouter.ai/api/v1';
  const model = Deno.env.get('MODEL_ANALYZE') ?? 'deepseek/deepseek-v4-pro';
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
        max_tokens: 500,
        response_format: { type: 'json_object' },
        reasoning: { enabled: false },
        // Privacy, mirroring the worker (GOO-389): data_collection is the
        // COLLECTION/TRAINING filter, zdr the RETENTION one, and neither implies the
        // other. Same model as worker analyze, so the same 11-of-18 ZDR pool applies.
        provider: { data_collection: 'deny', zdr: true },
      }),
    });
  } catch {
    // Network / DNS / TLS failure — transient, so surface a 503 (retryable), not 500.
    throw new TransientError('OpenRouter request failed');
  }
  if (res.status === 429 || res.status >= 500) {
    throw new TransientError(`OpenRouter ${res.status}`);
  }
  if (!res.ok) {
    throw new Error(`OpenRouter ${res.status}: ${await res.text().catch(() => '')}`);
  }
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content ?? '';
  // Empty content is usually a transient provider hiccup — surface it as a 503
  // (llm_unavailable) so the caller can retry, not a "successful" empty result.
  if (!content.trim()) throw new TransientError('OpenRouter returned empty content');
  return content;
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
  if (!supabaseUrl || !supabaseAnonKey || !Deno.env.get('OPENROUTER_API_KEY')) {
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
    const raw = await callOpenRouter(SYSTEM, buildUser(part as PartRow, quotes, limit));
    return json({ suggestions: parseSuggestions(raw, part.name, limit), source: 'ai' });
  } catch (e) {
    const transient = e instanceof TransientError;
    return json({ error: transient ? 'llm_unavailable' : 'suggest_failed' }, transient ? 503 : 500);
  }
}
