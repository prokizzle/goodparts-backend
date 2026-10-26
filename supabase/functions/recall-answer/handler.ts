// Grounded recall's answer path (GOO-788, under GOO-650; app decision 031).
//
// "Ask your journal": the app selects evidence from the user's own records by keyword, sends the
// question and the selected evidence, and this function composes a short, cited answer from the ids
// that survive a server re-check. The client selection is authoritative for WHICH ids may be
// cited (the app's answer gate rejects any other); the server confirms each id is the caller's,
// of the claimed kind, and allowed, then composes from those alone.
//
// In order: method and auth; the request check; withdrawal; the collection grant (GOO-1020);
// evidence re-check; the daily quota;
// compose; the answer check. A compose that answers nothing gives its quota slot back. Refusals are HTTP 200 `{reason}` so the app maps each to its own
// outcome; transport faults are non-2xx and the app shows them as failed with a retry.
//
// Two request bodies (GOO-1033, decision 031 step 12). The INLINE body (`withheldNames` present)
// carries each record's text and the names no answer may carry; the server applies the reader
// rules to it and reads no content table. The LEGACY body carries ids only and the server reads
// the records, as shipped OTA bundles expect, until GOO-1036 removes it. Withdrawal, the quota and
// the llm_calls record run the same way in both.
//
// Two clients, the same split as suggest-part-names. The USER client (anon key plus the caller's
// JWT) makes every read of user data, so RLS scopes it. The SERVICE-ROLE client does exactly five
// things: has_withdrawn_processing and collection_grant_refused (both revoked from authenticated), entry_imports.source_kind (no app
// grant; legacy body only), the rate_limits quota, and the fenced llm_calls record (record_edge_llm_call, GOO-974).
//
// Not gated behind Pro, matching suggest-part-names and embed-query. The crisis check is the
// app's: the question is checked before any fetch and the answer after, so it is not repeated here.
//
// Logs carry the uid and an error code at most. Never the question, a record, the model's output
// or the request body (app decision 029); index.test.ts holds this.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { APP_NOT_ALLOWED, appAllowed } from './app-scope.ts';
import { collectionGateRefusal, collectionGateStatus } from './collection-gate.ts';
import { checkComposedAnswer, type ParsedRecallBody, parseRecallBody, type RecallReplyReason } from './contract.ts';
import {
  bedrockChatConfigFrom,
  type BedrockChatConfig,
  type ComposeDeps,
  composeRecallAnswer,
  RECALL_DEADLINE_MS,
  recordLlmCall,
  TransientError,
} from './compose.ts';
import { type VerifiedEvidence, verifyEvidence, verifyInlineEvidenceLive } from './evidence.ts';
import { releaseRecallQuota, reserveRecallQuota } from './quota.ts';

/**
 * The request header a client uses to state the account it means to act for (GOO-678). Defined
 * here, not imported: an edge function never imports from `apps/` or from another function. The
 * other halves are `EXPECTED_CALLER_HEADER` in apps/goodparts/src/supabase/expectedCaller.ts and
 * transcribe's copy. Change one, change all.
 */
export const EXPECTED_CALLER_HEADER = 'x-goodparts-expected-uid';

/** Whether the request states an expected account that is NOT the caller. Blank is no expectation. */
export function isUnexpectedCaller(expectedHeader: string | null, callerUid: string | null | undefined): boolean {
  const expected = (expectedHeader ?? '').trim();
  if (expected === '') return false;
  return expected !== (callerUid ?? '').trim();
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  // The expected-caller header is listed, or a browser preflight strips it.
  'Access-Control-Allow-Headers': `authorization, x-client-info, apikey, content-type, ${EXPECTED_CALLER_HEADER}`,
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export interface RecallDeps extends Omit<ComposeDeps, 'record'> {
  env: (name: string) => string | undefined;
  userClient: (url: string, anonKey: string, authHeader: string) => SupabaseClient;
  serviceClient: (url: string, serviceKey: string) => SupabaseClient;
  /** The composing budget; RECALL_DEADLINE_MS outside tests. */
  deadlineMs: number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

function refuse(reason: RecallReplyReason): Response {
  return json({ reason });
}

/** The uid and a code: nothing the user wrote. */
function logRefusal(uid: string, code: string): void {
  console.warn(`recall-answer: ${code}`, uid);
}

interface Config {
  url: string;
  anonKey: string;
  serviceKey: string;
  chat: BedrockChatConfig;
}

/**
 * Null when anything is missing or WORKER_LLM_URL is off the one proxy (goodparts-2td), so a
 * misconfigured deploy answers server_misconfigured before the caller is looked up, and long
 * before any model request could carry the caller's token.
 */
function configFrom(env: RecallDeps['env'], authHeader: string): Config | null {
  const url = env('SUPABASE_URL');
  const anonKey = env('SUPABASE_ANON_KEY');
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !anonKey || !serviceKey) return null;
  try {
    return { url, anonKey, serviceKey, chat: bedrockChatConfigFrom(env, authHeader) };
  } catch {
    // BedrockConfigError. Its message names the variable, never its value.
    return null;
  }
}

async function readBody(req: Request): Promise<unknown> {
  try {
    return JSON.parse(await req.text());
  } catch {
    return null;
  }
}

/** true, false, or null when the lookup failed (which refuses: fail closed). */
async function isWithdrawn(admin: SupabaseClient, uid: string): Promise<boolean | null> {
  try {
    const { data, error } = await admin.rpc('has_withdrawn_processing', { p_uid: uid, p_scope: 'collection' });
    if (error) return null;
    return data === true;
  } catch {
    return null;
  }
}

/** Return a reserved slot after a compose that answered nothing; a failure is logged by code only. */
async function giveBack(admin: SupabaseClient, uid: string, reservedAt: number): Promise<void> {
  if (!(await releaseRecallQuota(admin, uid, reservedAt))) logRefusal(uid, 'quota_release_failed');
}

/** The evidence that survives the reader rules: from the body itself, or (legacy) from the tables. */
function verify(user: SupabaseClient, admin: SupabaseClient, uid: string, body: ParsedRecallBody): Promise<VerifiedEvidence> {
  if (body.mode === 'inline') {
    return verifyInlineEvidenceLive(user, uid, body.request.evidence, body.request.withheldNames);
  }
  // GOO-1036: remove (the legacy body's table reads)
  return verifyEvidence(user, admin, uid, body.request.evidence);
}

async function answer(
  deps: RecallDeps,
  cfg: Config,
  user: SupabaseClient,
  uid: string,
  req: Request,
  startedAt: number,
): Promise<Response> {
  const body = parseRecallBody(await readBody(req));
  if (body === null) return refuse('invalid_input');
  const { request } = body;

  const admin = deps.serviceClient(cfg.url, cfg.serviceKey);
  const withdrawn = await isWithdrawn(admin, uid);
  if (withdrawn === null) {
    logRefusal(uid, 'withdrawal_lookup_failed');
    return refuse('lookup_failed');
  }
  if (withdrawn) return refuse('withdrawn');
  // GOO-1020: with the collection_grant_gate switch on, an account with no live collection grant of
  // its own sends nothing to Bedrock. Outside the reply contract on purpose: the four GoodParts
  // functions refuse it alike, 403 collection_grant_missing (503 when the gate cannot be read).
  const gate = await collectionGateRefusal(admin, uid, { checkWithdrawal: false });
  if (gate !== null) {
    logRefusal(uid, gate);
    return json({ error: gate }, collectionGateStatus(gate));
  }

  const verified = await verify(user, admin, uid, body);
  if (!verified.ok) {
    if (verified.reason === 'lookup_failed') logRefusal(uid, 'evidence_lookup_failed');
    return refuse(verified.reason);
  }

  const reservedAt = deps.now();
  const quota = await reserveRecallQuota(admin, uid, reservedAt);
  if (quota === 'lookup_failed') {
    logRefusal(uid, 'quota_lookup_failed');
    return refuse('lookup_failed');
  }
  if (quota === 'rate_limited') return refuse('rate_limited');

  let raw: string;
  try {
    raw = await composeRecallAnswer(
      cfg.chat,
      request.question,
      verified.records,
      uid,
      { ...deps, record: (row) => recordLlmCall(admin, row, startedAt) },
      startedAt + deps.deadlineMs,
    );
  } catch (err) {
    const transient = err instanceof TransientError;
    logRefusal(uid, transient ? 'llm_unavailable' : 'compose_failed');
    await giveBack(admin, uid, reservedAt);
    return json({ error: transient ? 'llm_unavailable' : 'compose_failed' }, transient ? 503 : 500);
  }

  const verifiedIds = new Set(verified.records.map((record) => record.id));
  const checked = checkComposedAnswer(raw, verifiedIds, verified.entryIds, verified.withheldNames);
  if (!checked.ok) {
    if (checked.reason !== 'thin') logRefusal(uid, `answer_${checked.reason}`);
    // Output that is not an answer at all answered nothing; the app offers a retry.
    if (checked.reason === 'lookup_failed') await giveBack(admin, uid, reservedAt);
    return refuse(checked.reason);
  }
  return json({ text: checked.text, citeIds: checked.citeIds });
}

export function createHandler(deps: RecallDeps): (req: Request) => Promise<Response> {
  return async (req) => {
    const startedAt = deps.now();
    if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return json({ error: 'not_authenticated' }, 401);

    const cfg = configFrom(deps.env, authHeader);
    if (cfg === null) return json({ error: 'server_misconfigured' }, 500);

    const user = deps.userClient(cfg.url, cfg.anonKey, authHeader);
    let uid: string;
    try {
      const { data, error } = await user.auth.getUser();
      if (error || !data?.user) return json({ error: 'not_authenticated' }, 401);
      uid = data.user.id;
    } catch {
      return json({ error: 'not_authenticated' }, 401);
    }
    // GOO-856: a session bound to another app is refused before any read or model call. The
    // claim comes from the token getUser just accepted; see app-scope.ts.
    if (!appAllowed(authHeader)) return json({ error: APP_NOT_ALLOWED }, 403);
    if (isUnexpectedCaller(req.headers.get(EXPECTED_CALLER_HEADER), uid)) {
      return json({ error: 'caller_mismatch' }, 409);
    }
    return answer(deps, cfg, user, uid, req, startedAt);
  };
}

/** The deployed dependencies: real env, clients, fetch and clock. */
export function defaultDeps(): RecallDeps {
  return {
    env: (name) => Deno.env.get(name),
    userClient: (url, anonKey, authHeader) =>
      createClient(url, anonKey, {
        global: { headers: { Authorization: authHeader } },
        auth: { persistSession: false },
      }),
    serviceClient: (url, serviceKey) => createClient(url, serviceKey, { auth: { persistSession: false } }),
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    deadlineMs: RECALL_DEADLINE_MS,
  };
}
