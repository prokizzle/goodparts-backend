# Pattern: Fail-Closed Configuration

## Description
Configuration is read once from the environment, and a missing value never degrades
silently into a permissive default. Three distinct behaviours make that concrete:

1. **Genuinely required values throw at import.** `required()` rejects unset and
   whitespace-only values, so a misconfigured process dies at startup with the offending
   variable named, rather than failing later somewhere unrelated.
2. **Every secret defaults to `""`.** An unset shared secret is not "auth disabled" —
   the comparison against `""` rejects every caller, so a misconfigured deploy rejects
   everyone instead of accepting anyone.
3. **Irreversible actions assert their recovery config first.** Before doing something
   that cannot be undone (submitting audio to a third party and then deleting the only
   copy of it), an explicit assertion refuses to proceed when the configuration that
   makes the outcome recoverable is missing, and routes the job into the existing retry
   path instead.

## When to Use
- Any value without which the process cannot do its job at all (database URL, LLM API
  key): use `required()`.
- Any shared secret used to authorize an inbound webhook or admin endpoint: default it
  to `""` and let the constant comparison fail closed.
- Any step that spends money, deletes the only copy of user data, or otherwise cannot be
  replayed: assert the recovery-critical config immediately before it, at the last point
  where nothing irreversible has happened yet.
- Tests that assert unconfigured behaviour: pin the variable **empty** in the test
  environment so an ambient real credential cannot quietly turn the assertion off.

## Pattern
```
required(name)        -> throw at module import when unset/blank
secret ?? ""          -> unset means "reject everything", never "skip the check"
assertXConfigured()   -> pure, exported, throws with the missing var names, called
                         immediately before the irreversible step (not at the top)
```
Assertions are pure and exported so the error contract is unit-testable without mutating
the real config object.

## Example
The `required()` helper — throws at import, names the variable:

`worker/src/config.ts`

```typescript
/** Worker configuration, read once from the environment (fail fast if missing). */

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}
```

Secrets default to `""` — unset means "reject everyone":

`worker/src/config.ts`

```typescript
  // AssemblyAI (EU). Key lives only in the worker env, never DB/client.
  assemblyAiApiKey: process.env.ASSEMBLYAI_API_KEY ?? "",
  // Supabase service-role client for downloading the uploaded WAV from Storage.
  supabaseUrl: process.env.SUPABASE_URL ?? "",
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  // Public HTTPS base the AssemblyAI webhook should call back (this worker).
  publicWebhookBase: process.env.PUBLIC_WEBHOOK_BASE ?? "",
  // Dedicated shared secret AssemblyAI echoes back on the completion webhook.
  transcriptionWebhookSecret: process.env.TRANSCRIPTION_WEBHOOK_SECRET ?? "",
```

`worker/src/config.ts`

```typescript
  /**
   * Shared secret RevenueCat sends verbatim in the Authorization header of each
   * webhook POST (set in the RevenueCat dashboard). Empty => the webhook rejects
   * everything (fail closed), so a misconfigured deploy can't be bypassed.
   */
  revenueCatWebhookSecret: process.env.REVENUECAT_WEBHOOK_SECRET ?? "",
  /**
   * Separate shared secret for the admin backfill endpoint — distinct from the
   * webhook secret (least privilege). Empty => the endpoint rejects everything.
   */
  adminSecret: process.env.ADMIN_SECRET ?? "",
```

The explicit refusal to perform an irreversible action unconfigured:

`worker/src/pipeline.ts`

```typescript
/**
 * Guard the two env vars that make an AssemblyAI submission *recoverable*, both of
 * which default to "" under this codebase's fail-closed convention (config.ts) and
 * neither of which AssemblyAI validates for us:
 *
 *   PUBLIC_WEBHOOK_BASE          — without it the callback URL is a bare
 *                                  "/webhooks/transcription?..." that AssemblyAI can
 *                                  never reach, so the completion callback is lost.
 *   TRANSCRIPTION_WEBHOOK_SECRET — without it the callback carries an empty secret,
 *                                  which handleTranscriptionWebhook's fail-closed
 *                                  authorizeWebhook rejects with a 401.
 *
 * Either way the submission is money spent on a transcript that can never be
 * delivered, and processTranscription would have already deleted the only copy of the
 * user's audio by then, leaving the entry to be failed by the reconcile sweep ~20
 * minutes later. Throwing instead routes the job into the existing retry path
 * (drainTranscription leaves the pgmq message for VT redelivery) so the work survives
 * until the deploy is fixed, and names the offending env var(s) in the message.
 *
 * Pure + exported so the message contract is unit-testable without mutating config.
 */
export function assertTranscriptionCallbackConfigured(webhookBase: string, webhookSecret: string): void {
  const missing: string[] = [];
  if (webhookBase.trim() === "") missing.push("PUBLIC_WEBHOOK_BASE");
  if (webhookSecret.trim() === "") missing.push("TRANSCRIPTION_WEBHOOK_SECRET");
  if (missing.length === 0) return;
  throw new Error(
    `transcription: ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not configured — ` +
      "refusing to submit audio to AssemblyAI, because its completion webhook could never be " +
      "received/authorized and the uploaded audio is deleted right after submission. " +
      "Set the missing env var(s) on the worker.",
  );
}
```

The test environment mirrors the convention — and deliberately pins two variables
**empty** so the unconfigured-worker assertions cannot be neutralized by a developer or
CI runner that happens to export real Supabase credentials (`test.env` only supplies
defaults, so a real ambient value would win and `storage.test.ts` would silently stop
asserting what it claims to):

`worker/vitest.config.ts`

```typescript
  test: {
    // config.ts fails fast on missing env at import; inject harmless test values.
    // The DB client is constructed lazily and never connects in these unit tests.
    env: {
      DATABASE_URL: "postgres://test:test@localhost:5432/test",
      // Fake static AWS keys, so no test ever signs a real Bedrock request (GOO-887).
      AWS_ACCESS_KEY_ID: "AKIATEST",
      AWS_SECRET_ACCESS_KEY: "test-secret",
      DB_SSL: "disable",
      // Known value so transcription-webhook.test.ts can exercise both the
      // correct-secret and wrong-secret paths through the real authorizeWebhook fn.
      TRANSCRIPTION_WEBHOOK_SECRET: "test-transcription-secret",
      // The transcription submit path now refuses to run unconfigured (an
      // unreachable/unauthorized callback would burn a paid submission and delete the
      // only copy of the audio — see assertTranscriptionCallbackConfigured and
      // assemblyai.ts requireApiKey). Give the default test env a configured worker;
      // the tests that pin the missing-config errors override these explicitly.
      ASSEMBLYAI_API_KEY: "test-assemblyai-key",
      PUBLIC_WEBHOOK_BASE: "https://worker.test",
      // Pinned EMPTY on purpose. storage.test.ts asserts the unconfigured-worker
      // contract (getClient throws a named error rather than letting supabase-js throw
      // synchronously at import). `test.env` only supplies defaults, so without these a
      // developer or CI runner that happens to export real Supabase credentials would
      // make storage.ts look configured and those tests would silently stop asserting
      // what they claim to.
      SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
    },
  },
```

## Files Using This Pattern
- `worker/src/config.ts` — `required()` for `DATABASE_URL`; `LLM_PROVIDER` (unset or `bedrock`) and `EMBEDDING_DIMENSIONS` (1024) fail closed at import (GOO-887);
  every secret and endpoint base defaults to `""`.
- `worker/src/pipeline.ts` — `assertTranscriptionCallbackConfigured`, called after the
  redelivery guard and before the download/submit/delete sequence ("the last point at
  which nothing irreversible has happened yet").
- `worker/src/assemblyai.ts` — `requireApiKey()` throws a named error rather than
  calling AssemblyAI with an empty `authorization` header.
- `worker/src/storage.ts` — `getClient()` trims and checks both Supabase variables and
  throws a named error instead of constructing a client from empty strings.
- `worker/src/index.ts` — `authorizeWebhook` compares against the (possibly empty)
  shared secret, and `shouldStartServer` fails *safe* in the other direction: it starts
  the server unless `VITEST` is exactly `"true"`, because staying down silently is the
  outage.
- `supabase/functions/suggest-part-names/handler.ts` — returns `server_misconfigured`
  (500) when `SUPABASE_URL` or `SUPABASE_ANON_KEY` is missing, or when `WORKER_LLM_URL` is
  set to anything but exactly `https://worker.goodparts.ai/llm/v1`, before doing any work.
  Its `bedrock.ts` (byte-identical in `recall-answer` and `embed-query`) throws
  `BedrockConfigError` naming the variable, never its value, so the caller's token is never
  sent anywhere but the worker's LLM proxy. Since goodparts-2td no edge function holds a
  Bedrock key: the proxy signs with the worker's instance role.
- `worker/src/llm-proxy/http.ts` — the proxy mounts only for `LLM_PROXY_ENABLED` exactly
  `"true"`; `aws/deploy.mjs` refuses any other value, and the proxy without the vault (it
  reads `SUPABASE_URL` through the vault's config reader).
- `worker/vitest.config.ts` — supplies the required vars for unit tests and pins the
  Supabase credentials empty on purpose.

## Related
- [Decision: Fail-Closed Configuration](../../decisions/007-fail-closed-configuration.md)

## Status
- **Created**: 2026-07-28
- **Status**: Active
