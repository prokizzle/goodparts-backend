# Decision: Fail-Closed Configuration and Shared-Secret Auth

## Context

The worker is a long-running external process that holds credentials nothing else in
the system holds: the LLM provider key (OpenRouter's then; the AI Gateway's, the only route, since GOO-864), the AssemblyAI key, the Supabase service-role
key, and the shared secrets that authenticate three separate inbound HTTP endpoints
(the RevenueCat subscription webhook, the AssemblyAI transcription-completion webhook,
and an admin backfill endpoint). It runs on a platform where a deploy can be shipped
with an environment variable missing or misspelled and nothing will complain at build
time.

Two distinct failure shapes follow from that. A **missing required** credential means
the worker cannot do its job at all. A **missing shared secret** is worse: if the
comparison treated an unset secret as "no check needed", a misconfigured deploy would
silently expose an authenticated endpoint to the internet.

There is also a third shape, specific to transcription: some operations spend money and
destroy data before their result can be delivered. `processTranscription` submits paid
audio to AssemblyAI and then deletes the only copy of the user's recording, relying on
a webhook callback to bring the transcript back.

## Decision

Configuration is read once at import, in `worker/src/config.ts`, and every category of
setting fails in the safest direction for its category.

**Required credentials throw at import.**

```ts
function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}
```

applied to `DATABASE_URL`. (Until GOO-887, 2026-10-01, it also covered `AI_GATEWAY_API_KEY`. The Bedrock route takes no API key: credentials come from STS web identity on Cloud Run. The provider and width guards are `resolveLlmProvider`, which fails closed on anything but unset or `bedrock`, and `assertEmbeddingDimensions`, which allows 1024 only.)

**Every shared secret defaults to the empty string, which rejects all callers.** There
are three of them, deliberately distinct:

```ts
  // Dedicated shared secret AssemblyAI echoes back on the completion webhook.
  transcriptionWebhookSecret: process.env.TRANSCRIPTION_WEBHOOK_SECRET ?? "",
```

```ts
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

The empty default rejects because the single comparison helper in
`worker/src/revenuecat.ts` treats an absent secret as a failure before any comparison
happens:

```ts
export function authorizeWebhook(header: string | undefined, secret: string): boolean {
  if (!secret || !header) return false;
  const h = crypto.createHash("sha256").update(header).digest();
  const s = crypto.createHash("sha256").update(secret).digest();
  return crypto.timingSafeEqual(h, s);
}
```

All three endpoints in `worker/src/index.ts` route through that one helper —
`config.revenueCatWebhookSecret`, `config.transcriptionWebhookSecret` and
`config.adminSecret` respectively — so there is no second, laxer check anywhere.

**Optional credentials throw at first use, with an actionable message.**
`worker/src/assemblyai.ts`:

```ts
function requireApiKey(): string {
  const key = config.assemblyAiApiKey;
  if (!key || key.trim() === "") {
    throw new Error(
      "assemblyai: ASSEMBLYAI_API_KEY is not configured — cannot submit, fetch or delete a " +
        "transcription. Set ASSEMBLYAI_API_KEY on the worker.",
    );
  }
  return key;
}
```

and `worker/src/storage.ts`, where the Supabase client is built lazily for the same
reason:

```ts
function getClient(): SupabaseClient {
  if (client) return client;
  // Trim before testing AND before constructing. A whitespace-only env var is truthy,
  // so an untrimmed check would treat it as configured and hand it to createClient —
  // reintroducing the synchronous supabase-js throw this lazy getter exists to avoid,
  // and losing the actionable error below that names the two variables.
  const url = config.supabaseUrl?.trim();
  const serviceKey = config.supabaseServiceKey?.trim();
  if (!url || !serviceKey) {
    throw new Error(
      "storage: SUPABASE_URL and/or SUPABASE_SERVICE_ROLE_KEY are not configured — " +
        "cannot download/delete transcription audio. Set both env vars on the worker.",
    );
  }
```

**The transcription submit path refuses to run unconfigured.**
`worker/src/pipeline.ts` guards the two variables that make a submission *recoverable*
before anything irreversible happens:

```ts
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

**The test environment keeps the unconfigured contract observable.**
`worker/vitest.config.ts` supplies harmless defaults for the required vars, but pins
the Supabase pair *empty on purpose*:

```ts
      // Pinned EMPTY on purpose. storage.test.ts asserts the unconfigured-worker
      // contract (getClient throws a named error rather than letting supabase-js throw
      // synchronously at import). `test.env` only supplies defaults, so without these a
      // developer or CI runner that happens to export real Supabase credentials would
      // make storage.ts look configured and those tests would silently stop asserting
      // what they claim to.
      SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
```

## Rationale

The rationale is stated in the code at each level.

For shared secrets, `config.ts` gives it directly: "Empty => the webhook rejects
everything (fail closed), so a misconfigured deploy can't be bypassed." The failure
mode being designed against is not an attacker guessing a secret — it is an operator
forgetting to set one, which under a permissive default would open the endpoint
without any error being raised.

For the three-way secret split, `config.ts` names the principle: the admin backfill
secret is "distinct from the webhook secret (least privilege)". Each endpoint has a
different blast radius, so possessing one credential must not grant the others.

For the transcription guard, the reasoning is spelled out in the docstring above: a
submission made without a reachable, authorizable callback is "money spent on a
transcript that can never be delivered", and by the time the missing callback is
noticed "processTranscription would have already deleted the only copy of the user's
audio". Throwing converts an unrecoverable data-and-money loss into a retry that
"survives until the deploy is fixed". The placement of the check is equally
deliberate — `pipeline.ts` notes it is checked "after the redelivery guard above,
before the download/submit/delete sequence… This is the last point at which nothing
irreversible has happened yet."

For required vars, `config.ts` opens with the intent in one line: "Worker
configuration, read once from the environment (fail fast if missing)." Import-time
failure means a misconfigured deploy dies immediately and visibly rather than
processing jobs incorrectly.

For the test pins, `vitest.config.ts` explains that `test.env` "only supplies
defaults", so ambient real credentials on a developer machine or CI runner would make
`storage.ts` look configured and the unconfigured-worker tests "would silently stop
asserting what they claim to."

## Alternatives Considered

- **Constructing the Supabase client eagerly at module import.** Rejected in
  `worker/src/storage.ts`: an eager client would produce "the synchronous supabase-js
  throw this lazy getter exists to avoid", losing "the actionable error below that
  names the two variables."
- **Checking the transcription callback configuration at the top of
  `processTranscription`.** Rejected in `worker/src/pipeline.ts`: "Not at the top of
  the function: an already-submitted redelivery (which returns early above) must still
  be able to archive its message on a misconfigured worker, or a healthy in-flight
  entry would loop to maxAttempts and be wrongly failed."
- **Letting the test environment inherit ambient Supabase credentials.** Rejected in
  `worker/vitest.config.ts` by pinning both variables empty, for the reason quoted
  above.

## Outcomes
Outcomes to be documented as the project evolves.

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Voice Journaling](../intent/feature-voice-journaling.md)
- [Feature: Subscription and Trial](../intent/feature-subscription-and-trial.md)
- [Decision: Async Audio Transcription](004-async-audio-transcription.md)
- [Pattern: Fail-Closed Config](../knowledge/patterns/fail-closed-config.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
