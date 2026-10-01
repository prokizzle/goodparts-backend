/** Worker configuration, read once from the environment (fail fast if missing). */

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === "") {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v;
}

/**
 * The LLM routes the worker knows (GOO-872). "bedrock" is AWS Bedrock in us-east-1, called
 * directly, which production runs since the GOO-875 cut-over; unset or "vercel" is Vercel AI
 * Gateway, kept only as the rollback until its key is revoked.
 * Anything else stops the boot in llm/factory.ts (decision 007); here it only picks which
 * defaults to read, so that the factory, not an import, reports the bad value.
 */
export type LlmProviderName = "vercel" | "bedrock";
const selectedProvider: LlmProviderName = process.env.LLM_PROVIDER === "bedrock" ? "bedrock" : "vercel";

/**
 * The Bedrock lineup, locked by the owner after the GOO-871 evals. Every pro stage plus the
 * part and person summaries run on DeepSeek V3.2; transcript cleaning on Qwen3 Next 80B A3B;
 * synthesizing on GLM-5. These three names and EMBED_DIMENSIONS are also the values the edge
 * functions' bedrock.ts copies carry, and gateway-privacy-contract.test.ts holds them equal.
 */
export const BEDROCK_CHAT_MODEL = "deepseek.v3.2";
export const BEDROCK_CLEANUP_MODEL = "qwen.qwen3-next-80b-a3b";
export const BEDROCK_SYNTHESIZE_MODEL = "zai.glm-5";
export const BEDROCK_EMBED_MODEL = "amazon.titan-embed-text-v2:0";
/** Titan Text Embeddings V2 output width the worker requests (GOO-874 sizes the columns to it). */
export const EMBED_DIMENSIONS = 1024;
/** text-embedding-3-small's width: what the gateway route writes and the schema holds today. */
export const GATEWAY_EMBED_DIMENSIONS = 1536;

export interface BedrockModelSpec {
  /** USD per 1M input tokens, us-east-1 on-demand list price (AWS Price List API, 2026-09-30). */
  inputPerMillion: number;
  /** USD per 1M output tokens; 0 for an embedding model. */
  outputPerMillion: number;
  /** Max output tokens from the Bedrock model card; undefined for an embedding model. */
  maxOutputTokens?: number;
  /** response_format json_object accepted and honored on the endpoint (verified 2026-09-30). */
  jsonMode: boolean;
}

/**
 * Every model the worker may call on Bedrock, which is also exactly what the IAM policy
 * GoodPartsBedrockInvoke allows. A model outside this table stops the boot (factory.ts):
 * without a price its llm_calls cost would be null, and without a cap the truncation ladder
 * would climb past what the model can produce.
 *
 * Output caps are the AWS model cards': DeepSeek V3.2 8K, Qwen3 Next 80B A3B 8K, GLM-5 128K
 * (the ladder's own cap, TRUNCATION_RETRY_CAP, binds first there). The endpoint ACCEPTS a
 * larger max_tokens for all three without error, so the cap is enforced here, not by AWS.
 */
export const BEDROCK_MODEL_SPECS: Readonly<Record<string, BedrockModelSpec>> = {
  [BEDROCK_CHAT_MODEL]: { inputPerMillion: 0.62, outputPerMillion: 1.85, maxOutputTokens: 8192, jsonMode: true },
  [BEDROCK_CLEANUP_MODEL]: { inputPerMillion: 0.14, outputPerMillion: 1.2, maxOutputTokens: 8192, jsonMode: true },
  [BEDROCK_SYNTHESIZE_MODEL]: { inputPerMillion: 1.0, outputPerMillion: 3.2, maxOutputTokens: 131_072, jsonMode: true },
  [BEDROCK_EMBED_MODEL]: { inputPerMillion: 0.02, outputPerMillion: 0, jsonMode: false },
};

/** The one embedding width each route can produce. A mismatch stops the boot (llm/factory.ts). */
export const EMBEDDING_DIMENSIONS_BY_PROVIDER: Readonly<Record<LlmProviderName, number>> = {
  vercel: GATEWAY_EMBED_DIMENSIONS,
  bedrock: EMBED_DIMENSIONS,
};

/**
 * EMBEDDING_DIMENSIONS, strictly: unset takes the provider's width, and anything that is not
 * a positive integer throws rather than falling back, since a silently wrong width would
 * write vectors the schema refuses (or, worse, accepts into the wrong index).
 */
export function embeddingDimensionsFrom(raw: string | undefined, provider: LlmProviderName): number {
  if (raw === undefined || raw.trim() === "") return EMBEDDING_DIMENSIONS_BY_PROVIDER[provider];
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`EMBEDDING_DIMENSIONS="${raw}" is not a positive integer`);
  }
  return n;
}

/** A RevenueCat project id as Project Settings shows it, e.g. "projbf601b57". */
export const REVENUECAT_PROJECT_ID_PATTERN = /^proj[0-9a-f]+$/;

export interface RevenueCatErasureConfig {
  secretApiKey: string;
  projectId: string;
}

/**
 * REVENUECAT_V2_SECRET_API_KEY and REVENUECAT_PROJECT_ID, strictly. Neither is required: with
 * no key, RevenueCat erasure is off and its rows wait in the register. But a key with a missing
 * or malformed project id throws, as does a malformed project id on its own, so the worker
 * fails closed at boot instead of calling a path RevenueCat can only refuse. The thrown
 * message names the variable, never the key.
 */
export function revenueCatErasureFrom(env: Record<string, string | undefined>): RevenueCatErasureConfig {
  const secretApiKey = (env.REVENUECAT_V2_SECRET_API_KEY ?? "").trim();
  const projectId = (env.REVENUECAT_PROJECT_ID ?? "").trim();
  if (projectId !== "" && !REVENUECAT_PROJECT_ID_PATTERN.test(projectId)) {
    throw new Error("REVENUECAT_PROJECT_ID is not a RevenueCat project id (proj followed by hex)");
  }
  if (secretApiKey !== "" && projectId === "") {
    throw new Error("REVENUECAT_V2_SECRET_API_KEY is set but REVENUECAT_PROJECT_ID is not");
  }
  return { secretApiKey, projectId };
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
   * Vercel AI Gateway API key for every chat + embedding call on the gateway route (GOO-415).
   * Required while the gateway is selected; with LLM_PROVIDER=bedrock it is not needed and may
   * be absent (an unselected adapter never has to boot, port.ts). Bedrock has no key here at
   * all: its credentials come from STS at call time (llm/aws-credentials.ts), and its host is a
   * constant (llm/bedrock.ts), so no environment value can send traffic anywhere else.
   */
  aiGatewayApiKey:
    selectedProvider === "vercel" ? required("AI_GATEWAY_API_KEY") : (process.env.AI_GATEWAY_API_KEY ?? ""),
  aiGatewayBaseUrl: process.env.AI_GATEWAY_BASE_URL ?? "https://ai-gateway.vercel.sh/v1",
  // Raw LLM_PROVIDER, asserted by llm/factory.ts at startup (fail-closed, decision 007):
  // unset or "vercel" selects the gateway, "bedrock" selects Bedrock (GOO-872), and anything
  // else (the retired rollback value included) stops the boot.
  llmProvider: process.env.LLM_PROVIDER,
  /**
   * Width of every embedding the worker writes. Defaults to the selected route's width
   * (1536 gateway, 1024 Bedrock); llm/factory.ts stops the boot if it disagrees with the
   * route. The schema's halfvec columns are sized by GOO-874 to this same number.
   */
  embeddingDimensions: embeddingDimensionsFrom(process.env.EMBEDDING_DIMENSIONS, selectedProvider),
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

  // Per-stage models, defaulted by route. Gateway: DeepSeek V4 (Flash for the cheap cleanup
  // pass, Pro for analysis and synthesis) with per-request ZDR, and OpenAI's embeddings.
  // Bedrock (GOO-871 lineup): see the BEDROCK_* constants above. MODEL_* env vars override a
  // stage; under Bedrock llm/factory.ts refuses a model it has no price and output cap for.
  models: selectedProvider === "bedrock"
    ? {
        cleanup: process.env.MODEL_CLEANUP ?? BEDROCK_CLEANUP_MODEL,
        analyze: process.env.MODEL_ANALYZE ?? BEDROCK_CHAT_MODEL,
        synthesize: process.env.MODEL_SYNTHESIZE ?? BEDROCK_SYNTHESIZE_MODEL,
        embedding: process.env.MODEL_EMBEDDING ?? BEDROCK_EMBED_MODEL,
      }
    : {
        cleanup: process.env.MODEL_CLEANUP ?? "deepseek/deepseek-v4-flash",
        analyze: process.env.MODEL_ANALYZE ?? "deepseek/deepseek-v4-pro",
        // Synthesis stays on the analysis model on the gateway, as before GOO-872.
        synthesize: process.env.MODEL_SYNTHESIZE ?? process.env.MODEL_ANALYZE ?? "deepseek/deepseek-v4-pro",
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
  /** Max delivery attempts before a job is marked failed and retired. */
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
   * Vendor erasure on account deletion (GOO-867). Each is read by name and set by the owner;
   * none is required to boot. While a kind is unconfigured the deletion_register drain leaves
   * its rows outstanding, spends no attempt on them and logs that once per process, so the
   * records are erased as soon as a configured worker revision is serving.
   *
   * posthog.apiHost is PostHog's PRIVATE API host (https://us.posthog.com or
   * https://eu.posthog.com), not the ingest host the app sends events to. The personal API key
   * should carry person:read and person:write and nothing else: person:write for the delete,
   * person:read for the lookup a swept anonymous account's person needs first (GOO-882).
   * Without person:read only that kind is suspended, on its first 403.
   */
  posthog: {
    personalApiKey: process.env.POSTHOG_PERSONAL_API_KEY ?? "",
    projectId: process.env.POSTHOG_PROJECT_ID ?? "",
    apiHost: process.env.POSTHOG_API_HOST ?? "",
  },
  /**
   * RevenueCat customer erasure through the v2 API (GOO-883):
   * DELETE /v2/projects/{projectId}/customers/{app_user_id}. The key is a V2 secret key with
   * customer_information:customers:read_write; RevenueCat no longer issues v1 keys. Validated
   * at import, so a key without a usable project id stops the boot (revenueCatErasureFrom).
   */
  revenueCat: revenueCatErasureFrom(process.env),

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
