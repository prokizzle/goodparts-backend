import { describe, it, expect, vi } from "vitest";

// These tests deliberately do NOT mock "../storage.ts" (unlike transcription.test.ts,
// which mocks it) — they exercise the real module against the ambient test env, which
// (per vitest.config.ts) never sets SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY. That is
// exactly the "unconfigured deployment" scenario the Critical review finding covers:
// config.ts defaults both to "" (fail-closed convention) and createClient("", "")
// throws synchronously, so constructing the client eagerly at module scope would crash
// the whole worker on boot (index.ts -> worker.ts -> pipeline.ts -> storage.ts),
// before the HTTP health server even binds.

describe("storage module import (unconfigured Supabase env)", () => {
  it("does not throw on import — worker boot must not crash when unconfigured", async () => {
    await expect(import("../storage.ts")).resolves.toBeDefined();
  });
});

describe("downloadAudio when unconfigured", () => {
  it("throws a clear, actionable error naming the missing env vars (not the raw supabase-js message)", async () => {
    const { downloadAudio } = await import("../storage.ts");
    await expect(downloadAudio("u/1.wav")).rejects.toThrow(/SUPABASE_URL/);
    await expect(downloadAudio("u/1.wav")).rejects.toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
  });
});

describe("deleteAudio when unconfigured", () => {
  it("resolves without throwing even though the client cannot be constructed (non-throwing contract)", async () => {
    const { deleteAudio } = await import("../storage.ts");
    await expect(deleteAudio("u/1.wav")).resolves.toBeUndefined();
  });

  it("reports the failure via console.error instead of swallowing it silently", async () => {
    const { deleteAudio } = await import("../storage.ts");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await deleteAudio("u/1.wav");

    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("deleteAudio failed"),
      "u/1.wav",
      expect.any(Error),
    );
    errSpy.mockRestore();
  });
});
