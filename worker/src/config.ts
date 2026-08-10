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

  /** Visibility timeout (s) while a job is being processed. */
  visibilityTimeoutSec: optionalInt("PGMQ_VT_SECONDS", 300),
  /** Messages claimed per poll. */
  batchSize: optionalInt("PGMQ_BATCH", 1),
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
