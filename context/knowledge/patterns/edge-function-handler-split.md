# Pattern: Edge Function Handler Split

## Description

Every Deno edge function in `supabase/functions/` is two files, not one:

- `handler.ts` — all request logic, exported as a single `handler` function, plus small
  **exported pure helpers** (request builders, response parsers, clamps, guards) that carry
  the parts of the behaviour worth asserting directly.
- `index.ts` — the deployed entrypoint, containing nothing but the import and
  `Deno.serve(handler)`.

Because `Deno.serve` lives in a file nothing else imports, a test module can import
`handler` and its helpers from `handler.ts` and exercise them in-process without binding a
port or starting a listener.

## When to Use

- Adding a new Supabase edge function, so its logic is reachable from a test module.
- Adding logic to an existing edge function that has a decidable shape — a URL to build, a
  provider response to parse, a numeric bound to clamp, a guard that must reject before any
  network or environment access. Push that into an exported pure helper rather than inlining
  it in the request flow.
- Writing guard branches (`OPTIONS`, method rejection, missing `Authorization`, oversized
  body) that should be testable with a flag-free `deno test`: place them *before* any
  `Deno.env.get` or `fetch`, so calling `handler` directly needs no permissions and touches
  no network.

## Pattern

```
supabase/functions/<name>/
  handler.ts     — export const handler; export the pure helpers alongside it
  index.ts       — import { handler } from './handler.ts'; Deno.serve(handler);
  index.test.ts  — import { handler, ...helpers } from './handler.ts'
```

Conventions that travel with the split:

- `@supabase/supabase-js` is **version-pinned exactly** in each function's local
  `deno.json` (`npm:@supabase/supabase-js@2.112.3`), not a floating `@2` range and not a
  shared import map — so a function deploy is reproducible and independently rollable.
  `scripts/check-supabase-js-pins.mjs` (run by `backend-scripts.yml`) fails CI if any
  function's pin or lock disagrees with the worker's, so bump every home in one change.
- A module-level `CORS` constant is spread into every response the handler returns,
  including the error responses, so a failure path is never a CORS-less 500.
- The per-request Supabase client is constructed with the caller's forwarded `Authorization`
  header and `auth: { persistSession: false }`.

## Example

The entrypoint is the whole file — three lines of code and a comment that states the reason:

`supabase/functions/transcribe/index.ts`

```typescript
// Deployed entrypoint. All logic (and its pure, unit-tested helpers) lives in
// handler.ts so the test module can import them without starting a server.
import { handler } from './handler.ts';

Deno.serve(handler);
```

The pinned client import and the CORS constant, from `supabase/functions/transcribe/handler.ts`:

```typescript
// Exact pin lives in ./deno.json so this function deploys independently of the others
// (a floating `@2` range could pull a new minor between deploys).
import { createClient } from '@supabase/supabase-js';

export const ASSEMBLYAI_BASE = 'https://api.eu.assemblyai.com';

export type TranscriptStatus = 'queued' | 'processing' | 'completed' | 'error';
```

```typescript
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
```

A representative exported pure helper — a decidable parse with no I/O:

`supabase/functions/transcribe/handler.ts`

```typescript
export function parseTranscriptText(
  body: unknown,
): { status: TranscriptStatus; text: string | null; error: string | null } {
  const obj = (body ?? {}) as Record<string, unknown>;
  const status = obj.status;
  if (status === 'completed') {
    // A genuinely empty string (the user said nothing) is a valid success — but a
    // missing/non-string `text` on a completed transcript is a malformed provider
    // response, not silence, so surface it as an error rather than a fake ''.
    if (typeof obj.text !== 'string') {
      return { status: 'error', text: null, error: 'completed transcript missing text' };
    }
    return { status, text: obj.text, error: null };
  }
  if (status === 'queued' || status === 'processing') {
    return { status, text: null, error: null };
  }
  const error = typeof obj.error === 'string' ? obj.error : 'unknown transcription error';
  return { status: 'error', text: null, error };
}
```

The test module imports the helpers **and** the handler from `handler.ts` — never from
`index.ts`:

`supabase/functions/transcribe/index.test.ts`

```typescript
import { assertEquals } from 'jsr:@std/assert@1';
import {
  ASSEMBLYAI_BASE,
  MAX_AUDIO_BYTES,
  uploadRequest,
  createTranscriptRequest,
  pollUrl,
  deleteRequest,
  parseTranscriptText,
  pollPlan,
  exceedsMaxAudio,
  handler,
} from './handler.ts';
```

The handler itself is called with a plain `Request`, and the guard branches answer before
any environment or network access:

`supabase/functions/transcribe/index.test.ts`

```typescript
// Handler GUARD paths that return before touching Deno.env/Supabase/AssemblyAI (no
// network, no env access) — mirrors suggest-part-names' unit-testable surface.
Deno.test('handler answers OPTIONS preflight with CORS', async () => {
  const res = await handler(new Request('http://localhost/transcribe', { method: 'OPTIONS' }));
  assertEquals(res.status, 200);
  assertEquals(res.headers.get('Access-Control-Allow-Origin'), '*');
});

Deno.test('handler rejects non-POST methods', async () => {
  const res = await handler(new Request('http://localhost/transcribe', { method: 'GET' }));
  assertEquals(res.status, 405);
});

Deno.test('handler requires an Authorization header', async () => {
  const res = await handler(new Request('http://localhost/transcribe', { method: 'POST' }));
  assertEquals(res.status, 401);
});
```

Run them with that function's own `deno.json` and `deno.lock`, as CI does. A bare
`deno test -A <path>` fails with `TS2307: Import "@supabase/supabase-js" not a dependency`,
because Deno does not pick up the function's `deno.json` from `backend/`:

```bash
deno test -A --config=supabase/functions/transcribe/deno.json \
  --lock=supabase/functions/transcribe/deno.lock --frozen supabase/functions/transcribe/index.test.ts
```

`.github/workflows/backend-edge-functions.yml` (at the repository root) runs on every change
under `backend/supabase/functions/`: `deno check` on each function's `index.ts` with its own
config and lock (which type-checks the handler module transitively), `deno lint` over the
directory, and `deno test -A` on each `index.test.ts` the same way. It is not a required
check, so a red run does not block a merge by itself. `deno fmt --check` is deliberately
excluded — these files use single quotes and `deno fmt` rewrites them to double, so gating
on it would fail every file at once.

## Files Using This Pattern

- `supabase/functions/transcribe/index.ts` — three-line entrypoint; imports `handler` from `./handler.ts` and calls `Deno.serve(handler)`.
- `supabase/functions/transcribe/handler.ts` — all proxy logic plus exported helpers `uploadRequest`, `createTranscriptRequest`, `pollUrl`, `deleteRequest`, `parseTranscriptText`, `pollPlan`, `exceedsMaxAudio`, `isDeclaredEmpty`, `byteCappedStream`, `runProviderTranscription`, the `AudioTooLargeError` class, and the constants `ASSEMBLYAI_BASE` / `MAX_AUDIO_BYTES`.
- `supabase/functions/transcribe/index.test.ts` — imports all of the above from `./handler.ts`; asserts the helpers and the pre-env guard branches of `handler`.
- `supabase/functions/suggest-part-names/index.ts` — byte-identical three-line entrypoint.
- `supabase/functions/suggest-part-names/handler.ts` — exports `handler` alongside the pure helpers `buildUser`, `extractJsonObject`, `parseSuggestions`, `clampLimit`, and the `PartRow` / `Suggestion` types; same per-function `deno.json` pin of `@supabase/supabase-js@2.112.2` and `CORS` constant.
- `supabase/functions/suggest-part-names/index.test.ts` — imports `buildUser`, `clampLimit`, `extractJsonObject`, `handler`, `parseSuggestions` from `./handler.ts`.

## Related

- [Decision: Edge Functions for Synchronous AI](../../decisions/010-edge-functions-for-synchronous-ai.md)
- [Decision: Testing Strategy](../../decisions/011-testing-strategy.md)

## Status

- **Created**: 2026-07-28
- **Status**: Active
