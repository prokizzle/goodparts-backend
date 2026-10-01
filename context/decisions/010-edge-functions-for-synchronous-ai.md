# Decision: Deno Edge Functions for Synchronous, User-Waiting AI

## Context

Most AI work in this system is background work. A journal entry is submitted, a queue
message is enqueued in the same transaction, and an external Node worker drains the queue
and runs a multi-stage pipeline that may take tens of seconds, may fail partway, and must
survive redelivery. That shape needs durable state, retries, and idempotency — all of which
the worker and PGMQ provide.

A minority of AI work does not have that shape. Two cases exist in the repo:

- **Cloud transcription of a short recording.** The user has just finished speaking and is
  waiting for text to appear. The AssemblyAI API key must not ship in the mobile client.
- **On-demand rename suggestions for one IFS part.** The user taps "Suggest a name" on the
  part detail screen and expects options back now, for the part they are looking at. The
  header comment in `supabase/functions/suggest-part-names/handler.ts` states the relation
  to the background path directly:

```ts
// The mobile client calls this from the part detail screen ("Suggest a name"):
// it returns 2-3 distinct, specific name candidates grounded in the part's
// description + recent quotes. This is the synchronous counterpart to the async
// `detect-rename-candidates` worker stage (which writes one suggestion per generic
// part in the background); here the user asks for options for a specific part now.
```

A later example follows the same rule: `supabase/functions/recall-answer/` (GOO-788) composes a
short, cited "ask your journal" answer while the user waits, from evidence the app selected
and the function re-checks, under one 22-second deadline.

Both need a server-side holder for a provider key, both finish in seconds, and neither
produces state that a later retry could reconcile — if the call fails, the right answer is
an error the user can act on, not a queued job.

## Decision

Run user-waiting, seconds-scale, key-holding AI calls in Supabase Deno Edge Functions;
run long, retryable, or multi-stage AI work in the external worker off a PGMQ queue.

Two edge functions exist, each split into a thin deployed entrypoint and a testable handler
module (`supabase/functions/transcribe/` and `supabase/functions/suggest-part-names/`, each
with `index.ts`, `handler.ts`, and `index.test.ts`).

The auth model is identical in both: the caller's `Authorization` header is forwarded into a
per-request Supabase client built with the anon key, so the caller is verified and — where
the function reads domain data — every read is RLS-scoped to the caller.

```ts
const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  global: { headers: { Authorization: authHeader } },
  auth: { persistSession: false },
});
```

Each function pins the exact client library version in its local `deno.json` rather than a
floating range or shared import map (converged to `2.112.2` under GOO-411, `2.112.3` under
GOO-471). The cost of several homes is drift, so GOO-471 added
`scripts/check-supabase-js-pins.mjs` (CI: `backend-scripts.yml`) which fails when the worker
and the functions disagree — the version has several homes and one guard, not one home:

```ts
// Exact pin lives in ./deno.json so this function deploys independently of the others
// (a floating `@2` range could pull a new minor between deploys).
import { createClient } from '@supabase/supabase-js';
```

Both fail fast on a misconfigured deploy before doing any provider work, and both hold the
provider key exclusively in the function's own environment.

## Rationale

Recorded in the handler header comments.

On why the caller's JWT is forwarded, from `supabase/functions/suggest-part-names/handler.ts`:

```ts
// Auth: the caller's JWT is forwarded to a per-request Supabase client, so every
// read is RLS-scoped to the caller — a user can only get suggestions for their own
// part. The OpenRouter key lives only in this edge function's env (never the DB or
// the client).
```

(Quoted as written before the gateway cutover. The function used the AI Gateway key,
`AI_GATEWAY_API_KEY`, from GOO-415; since GOO-873 the comment names `BEDROCK_API_KEY` and adds
that `./bedrock.ts` only ever sends it to Bedrock's us-east-1 runtime host.)

The two reads in that function carry the same note inline — `// RLS scopes both reads to
the caller — a user can't request another's part.` — so authorization is not re-implemented
in the function; it is inherited from the database policies that already govern the tables.

`supabase/functions/transcribe/handler.ts` states the narrower variant, because that function
reads no domain tables:

```ts
// Auth: the caller's JWT is forwarded to a per-request Supabase client purely to VERIFY
// the user (mirrors suggest-part-names) — a bad/absent token means 401 before we spend
// AssemblyAI credits. The provider key lives only in this edge function's env (never the
// DB or the client).
```

That comment also names the cost argument: rejecting an unauthenticated caller before any
provider call is what keeps a paid API from being driven by anonymous traffic.

The synchronous/asynchronous split is justified by the platform's own limits, which the
`transcribe` function documents while explaining its poll budget:

```ts
 *  MAX_POLLS is deliberately capped here (down from 30, a ~139s worst case) so this
 *  ~114s poll bound leaves ~36s of headroom under Supabase Edge Functions' ~150s
 *  wall-clock limit for the `finally` discard call below to still run. A platform
 *  kill mid-poll would still skip that discard (one of the ways audio can be left
 *  behind on the provider) — the real fix for that is an async job + AssemblyAI
 *  webhook so cleanup isn't racing a wall-clock budget at all; worth doing before
 *  flag-on / heavy traffic. */
```

That is the boundary in one paragraph: an edge function has a hard wall-clock budget, so
work that can exceed it belongs on a queue where nothing is racing a timer. The async audio
path was subsequently built for exactly that reason (see
[Decision: Async Audio Transcription](004-async-audio-transcription.md)).

Version pinning is justified in-line in both files: a floating `@2` range could pull a new
minor between deploys, which would make two deploys of unchanged source behave differently.

Both handlers also fail closed on missing configuration rather than surfacing it later as a
generic provider error — `if (!supabaseUrl || !supabaseAnonKey || !key) return jsonError(500,
'server misconfigured');` in `transcribe`, with the equivalent `server_misconfigured` branch
in `suggest-part-names`.

## Alternatives Considered

Two are recoverable from the code.

- **Running transcription synchronously for all audio.** This is what the `transcribe`
  function does, and its own header records the limit it hits: a ~150s platform wall clock,
  a poll budget capped at ~114s to preserve cleanup headroom, and the acknowledgement that
  "the real fix for that is an async job + AssemblyAI webhook so cleanup isn't racing a
  wall-clock budget at all." The async worker path exists alongside it.
- **Sharing prompt/parse code between the edge functions and the worker.** Not done. The
  edge functions are Deno modules with their own copies of the JSON-extraction and parsing
  helpers; `worker/evals/README.md` records the same constraint for the eval harness ("they
  can't share a module: worker is Deno-style TS, promptfoo is Node").

Beyond those, alternatives not documented in the existing codebase.

## Outcomes
Outcomes to be documented as the project evolves.

## Related
- [Project Intent](../intent/project-intent.md)
- [Decision: Layered Testing: pgTAP, Vitest, Deno, promptfoo](011-testing-strategy.md)
- [Pattern: Edge Function Handler Split](../knowledge/patterns/edge-function-handler-split.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
- **Historical**: its OpenRouter mentions describe the provider before GOO-415 (2026-08-10). Vercel AI Gateway became the only LLM route in GOO-864 (2026-09-30); since GOO-873 (2026-09-30) that holds for the worker only, and the three synchronous edge functions call Amazon Bedrock in us-east-1 directly. See decision 005's amendments.
- **Amended**: 2026-09-30 (GOO-873): the per-function-copy rule covers the Bedrock client too. `recall-answer`, `suggest-part-names` and `embed-query` each carry a byte-identical `bedrock.ts` (host pin, config, error classification); `gateway-privacy-contract.test.ts` holds the copies equal, as it held the inline allowlists before.
