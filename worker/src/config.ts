/** Worker configuration, read once from the environment (fail fast if missing). */

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}

function optionalInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const config = {
  /** Postgres connection string for the Supabase database (use the pooler URL). */
  databaseUrl: required("DATABASE_URL"),
  /**
   * Vercel AI Gateway API key for every chat + embedding call (GOO-415).
   * OpenRouter credentials may remain in the environment for rollback only —
   * production request paths must not reference them.
   */
  aiGatewayApiKey: required("AI_GATEWAY_API_KEY"),
  aiGatewayBaseUrl: process.env.AI_GATEWAY_BASE_URL ?? "https://ai-gateway.vercel.sh/v1",
  // OpenRouter is the rollback/shadow adapter (GOO-418) — NOT required to boot.
  // `?? ""` is the fail-closed convention: an empty key makes the adapter reject
  // its first call with a permanent error instead of opening an anonymous hole,
  // and required() here would make the non-default provider a boot dependency.
  openRouterApiKey: process.env.OPENROUTER_API_KEY ?? "",
  openRouterBaseUrl: process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1",
  // Which adapter serves LlmPort (GOO-418). "vercel" is the explicit production
  // default; "openrouter" is the rollback lever. Validated in factory.ts at
  // startup — an unrecognized value must fail the boot, not silently fall back
  // to a provider nobody chose (fail-closed convention, decision 007).
  llmProvider: process.env.LLM_PROVIDER ?? "vercel",
  /** Sentry DSN for worker error reporting. Optional — reporting is disabled when unset. */
  sentryDsn: process.env.SENTRY_DSN ?? null,
  /** Deploy environment tag for Sentry events. */
  environment: process.env.NODE_ENV ?? "production",

  // AssemblyAI (EU). Key lives only in the worker env, never DB/client.
  assemblyAiApiKey: process.env.ASSEMBLYAI_API_KEY ?? "",
  // Supabase service-role client for downloading the uploaded WAV from Storage.
  supabaseUrl: process.env.SUPABASE_URL ?? "",
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? "",
  // Public HTTPS base the AssemblyAI webhook should call back (this worker).
  publicWebhookBase: process.env.PUBLIC_WEBHOOK_BASE ?? "",
  // Dedicated shared secret AssemblyAI echoes back on the completion webhook.
  transcriptionWebhookSecret: process.env.TRANSCRIPTION_WEBHOOK_SECRET ?? "",

  models: {
    // DeepSeek V4 via Vercel AI Gateway — Flash for the cheap cleanup pass, Pro for
    // the quality-critical analysis. Routed through the gateway (not DeepSeek-direct)
    // so per-request `providerOptions.gateway.zeroDataRetention: true` keeps journal
    // text on ZDR-compliant routes only. Override per stage with the MODEL_* env
    // vars if a swap-back is needed.
    cleanup: process.env.MODEL_CLEANUP ?? "deepseek/deepseek-v4-flash",
    analyze: process.env.MODEL_ANALYZE ?? "deepseek/deepseek-v4-pro",
    // Embeddings stay on OpenAI — DeepSeek has no embedding model.
    embedding: process.env.MODEL_EMBEDDING ?? "openai/text-embedding-3-small",
  },

  queues: {
    transcription: "transcription", // NEW — first in the chain
    entryPipeline: "entry_pipeline",
    postEnrichment: "post_enrichment",
    seedPrompts: "seed_prompts",
  },

  // Was 300, which is SHORTER than a worst-case pipeline run. That was survivable with
  // one consumer (the redelivered message waited behind the very run that held it) but
  // with entryConcurrency > 1 an expiry mid-run hands the same entry to a second
  // in-process consumer. The idempotency guards make the double-run harmless; 900
  // makes it rare instead of routine.
  visibilityTimeoutSec: optionalInt("PGMQ_VT_SECONDS", 900),
  // The drain renews a leased batch every third of PGMQ_VT_SECONDS while it works (GOO-751,
  // lease-keeper.ts), and stops renewing after this long. A run that hangs inside a live
  // process is then still redelivered, as it was before renewal existed.
  leaseMaxSec: optionalInt("PGMQ_LEASE_MAX_SECONDS", 3600),
  /** Messages claimed per poll. */
  batchSize: optionalInt("PGMQ_BATCH", 1),
  // How many DIFFERENT USERS' entry_pipeline / post_enrichment messages are processed
  // in flight at once (worker.ts groups a batch by userId and keeps each user's own
  // messages serial — see groupByUserId in worker.ts — so this never means two of the
  // same user's entries overlap). Transcription and seed stay serial — cheap, and the
  // transcription drain's already-submitted reasoning was written for one consumer at
  // a time.
  // Sizing: NOT ~1 connection per in-flight entry, and NOT summarize-persons fanning
  // out inside the batch — it's in the SERIAL HEAD (pipeline.ts's
  // SERIAL_HEAD_STAGES = 2: embed, then summarize-persons; see the doc comment there).
  // The two phases peak separately, because the head runs before the batch starts:
  //   - HEAD phase: ~4 connections/LLM calls — summarize-persons.ts fans out per-person
  //     work at concurrency 4 (mapWithConcurrency(persons, 4, ...)); embed, ahead of it,
  //     does not fan out.
  //   - BATCH phase: ~9 — the concurrent batch itself runs at concurrency 3
  //     (pipeline.ts's mapWithConcurrency(batch, 3, runOne)), and two of those six
  //     stages (detect-duplicates.ts, detect-person-duplicates.ts) each fan out to
  //     EMBED_CONCURRENCY=4 internally, so the worst 3 concurrent slots can be
  //     4 (detect-duplicates) + 4 (detect-person-duplicates) + 1 (any other batch
  //     stage) = 9.
  // One entry's peak across its own run is therefore ~9 (the larger of the two phases),
  // multiplied by entryConcurrency users in flight at once — ~18 worst-case concurrent
  // queries/LLM calls at this default of 2. postgres.js queues demand past DB_POOL_MAX
  // (default 5) rather than erroring — no transaction here spans more than one pooled
  // connection at a time, so undersizing costs latency, not failures — but raise
  // DB_POOL_MAX alongside this value, not after it, or that latency is where the win
  // goes.
  //
  // Raising this also lengthens how long a same-user group can run under ONE
  // visibility-timeout window: readJobs is called with THIS value as its batch limit
  // (worker.ts's drainEntryPipeline/drainPostEnrichment), so a single poll can claim up
  // to entryConcurrency messages, and groupByUserId can put all of them in one user's
  // group — which processGroupSerially then runs back-to-back inside the SAME claim, so
  // the group's total serial duration scales linearly with entryConcurrency against the
  // fixed PGMQ_VT_SECONDS above. Raise that alongside this value, not after it, or a
  // busy user's group starts expiring mid-run and redelivering to a second consumer
  // (survivable — see PGMQ_VT_SECONDS's own comment — but no longer rare).
  //
  // Rollback is not symmetric with raising this: WORKER_ENTRY_CONCURRENCY=1 halves the
  // product above (removes the "multiplied by entryConcurrency" factor) but does NOT
  // touch the batch-3 or fanout-4 numbers, both hardcoded in pipeline.ts /
  // detect-duplicates.ts / detect-person-duplicates.ts / summarize-persons.ts.
  // Restoring the exact pre-branch ceiling (one entry, fully serial, no fanout) needs a
  // code revert, not just this env var back to 1.
  entryConcurrency: optionalInt("WORKER_ENTRY_CONCURRENCY", 2),
  /** Idle sleep (ms) when the queue is empty. */
  idlePollMs: optionalInt("IDLE_POLL_MS", 2000),
  /** Max delivery attempts before a job is marked failed and archived. */
  maxAttempts: optionalInt("MAX_ATTEMPTS", 3),
  /** Health server port (Cloud Run sets PORT). */
  port: optionalInt("PORT", 8080),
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

  /**
   * Raw APNs credentials, used only to END a Live Activity (GOO-355).
   *
   * Separate from the Expo push path and not replaceable by it: Expo's service does not
   * proxy `apns-push-type: liveactivity`, so this is the one thing that needs a real
   * `.p8`. Apple allows two APNs auth keys per team and Expo already holds one, so this
   * is the second — revoking either breaks a different feature.
   *
   * An empty `authKey` disables the sender silently rather than failing a deploy. The
   * card it would have ended clears itself at ActivityKit's eight-hour ceiling, which is
   * not worth refusing to start a worker over.
   */
  apns: {
    authKey: process.env.APNS_AUTH_KEY ?? "",
    keyId: process.env.APNS_KEY_ID ?? "",
    teamId: process.env.APNS_TEAM_ID ?? "",
    bundleId: process.env.APNS_BUNDLE_ID ?? "com.feelingmindful.goodparts",
  },
} as const;

export type StageModel = keyof typeof config.models;
