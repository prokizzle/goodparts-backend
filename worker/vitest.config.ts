import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The integration suite lives in its own config (vitest.integration.config.ts) and
    // needs a real database. Excluded here so `npm test` stays fast, offline, and
    // Docker-free — the property that makes it runnable on every push.
    exclude: ["**/node_modules/**", "**/dist/**", "src/**/*.integration.test.ts"],
    // config.ts fails fast on missing env at import; inject harmless test values.
    // The DB client is constructed lazily and never connects in these unit tests.
    env: {
      DATABASE_URL: "postgres://test:test@localhost:5432/test",
      // Fake, static AWS keys: the Bedrock adapter (the only LLM route, GOO-887) signs every
      // request, and its local credential source reads these first. Pinned so a developer's
      // exported AWS_PROFILE never reaches a unit test, and so no test can sign a real request.
      AWS_ACCESS_KEY_ID: "AKIATESTUNIT",
      AWS_SECRET_ACCESS_KEY: "unit-test-secret",
      AWS_SESSION_TOKEN: "",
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
      // Pinned EMPTY for the same reason (GOO-867): the vendor-erasure tests assert the
      // unconfigured contract, and a developer's exported keys must not turn it off.
      POSTHOG_PERSONAL_API_KEY: "",
      POSTHOG_PROJECT_ID: "",
      POSTHOG_API_HOST: "",
      REVENUECAT_V2_SECRET_API_KEY: "",
      REVENUECAT_PROJECT_ID: "",
      // Pinned EMPTY (GOO-973): the Jev client is off unless JEV_ENABLED is "true", and its tests
      // inject their own env getter. A developer's exported Jev settings must never turn a real
      // call on inside a unit test (GOO-997 blocks any Jev call).
      JEV_ENABLED: "",
      JEV_API_KEY: "",
      JEV_BASE_URL: "",
      // Pinned EMPTY (GOO-1028): the vault is off unless VAULT_ENABLED is exactly "true", and its
      // tests pass their own env objects. A developer's exported vault settings must not change that.
      VAULT_ENABLED: "",
      SUPABASE_ANON_KEY: "",
      // No LLM_PROVIDER and no EMBEDDING_DIMENSIONS: unset means Bedrock at 1024, and
      // llm-factory.test.ts asserts exactly that default (GOO-887).
    },
  },
});
