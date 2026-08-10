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

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const authHeader = req.headers.get('Authorization');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const supabaseAnonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const openRouterKey = Deno.env.get('OPENROUTER_API_KEY');
  if (!authHeader) return json({ error: 'not_authenticated' }, 401);
  if (!supabaseUrl || !supabaseAnonKey || !openRouterKey) return json({ error: 'server_misconfigured' }, 500);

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

  let response: Response;
  try {
    response = await fetch(`${Deno.env.get('OPENROUTER_BASE_URL') ?? 'https://openrouter.ai/api/v1'}/embeddings`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${openRouterKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: Deno.env.get('MODEL_EMBEDDING') ?? 'openai/text-embedding-3-small',
        input: query,
        // Same pairing as the worker (GOO-389). This embeds the user's SEARCH text
        // rather than a full entry, but a query over a private journal is still the
        // user's words. Azure is the only ZDR endpoint for this model, of two.
        provider: { data_collection: 'deny', zdr: true },
      }),
    });
  } catch {
    return json({ error: 'embedding_unavailable' }, 503);
  }
  if (response.status === 429 || response.status >= 500) return json({ error: 'embedding_unavailable' }, 503);
  if (!response.ok) return json({ error: 'embedding_failed' }, 500);

  // Parsing is inside the try for the same reason the fetch is: an upstream that answers
  // 200 with a truncated or non-JSON body throws, and an uncaught throw leaves Deno.serve
  // to return a bare 500 with none of the CORS headers every other path sets — so a
  // browser client sees an opaque CORS failure instead of a readable error.
  let payload: { data?: Array<{ embedding?: unknown }> };
  try {
    payload = (await response.json()) as { data?: Array<{ embedding?: unknown }> };
  } catch {
    return json({ error: 'embedding_failed' }, 500);
  }
  const embedding = payload.data?.[0]?.embedding;
  return validEmbedding(embedding) ? json({ embedding }) : json({ error: 'invalid_embedding' }, 500);
}
