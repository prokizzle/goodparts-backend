import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // config.ts fails fast on missing env at import; inject harmless test values.
    // The DB client is constructed lazily and never connects in these unit tests.
    env: {
      DATABASE_URL: "postgres://test:test@localhost:5432/test",
      OPENROUTER_API_KEY: "test-key",
      DB_SSL: "disable",
    },
  },
});
