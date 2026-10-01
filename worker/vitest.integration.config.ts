import { defineConfig } from "vitest/config";

/**
 * Integration suite: the worker's SQL, run against a real Postgres.
 *
 * Separate from vitest.config.ts because the two have opposite requirements. The unit
 * suite must run anywhere, in a second, with no Docker — so it points DATABASE_URL at a
 * host nothing listens on and never connects. These tests exist precisely to catch what
 * that cannot: a query that is valid TypeScript and wrong at the database. GOO-335 has the
 * case that motivated it — an empty `excludeIds` was substituted with a `[""]` sentinel,
 * which is not a uuid, so the query raised 22P02 and the surrounding catch reported it as
 * "no similar entries". Silent degradation in a retrieval function.
 *
 * Run with `npm run test:integration`, against `supabase db start`. Every file skips
 * itself when no database answers (see harness.ts), so this stays runnable on a laptop
 * with nothing running rather than failing confusingly.
 */
export default defineConfig({
  test: {
    include: ["src/**/*.integration.test.ts"],
    // One database, shared tables. Files seed their own user and clean up after
    // themselves, but running them concurrently would still interleave writes against
    // the same pgmq queues.
    fileParallelism: false,
    // Generous: the first query pays connection setup, and a cold local stack is slow.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      // Overridable so CI (or a non-default port) can point somewhere else. The default
      // is what `supabase start` binds locally.
      DATABASE_URL: process.env.DATABASE_URL ?? "postgres://postgres:postgres@127.0.0.1:54322/postgres",
      // The local stack does not serve TLS. db.ts reads this directly from process.env.
      DB_SSL: "disable",
      // config.ts fails fast on these at import; none are exercised here.
      // Fake AWS keys for the Bedrock adapter's local credential source; no test signs a
      // request that leaves the machine (fetch is stubbed wherever embed() runs).
      AWS_ACCESS_KEY_ID: "AKIATESTINTEGRATION",
      AWS_SECRET_ACCESS_KEY: "integration-test-secret",
      AWS_SESSION_TOKEN: "",
      ASSEMBLYAI_API_KEY: "test-assemblyai-key",
      PUBLIC_WEBHOOK_BASE: "https://worker.test",
      TRANSCRIPTION_WEBHOOK_SECRET: "test-transcription-secret",
      SUPABASE_URL: "",
      SUPABASE_SERVICE_ROLE_KEY: "",
    },
  },
});
