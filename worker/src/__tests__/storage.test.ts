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

describe("openAudioStream when unconfigured", () => {
  it("throws a clear, actionable error naming the missing env vars (not the raw supabase-js message)", async () => {
    const { openAudioStream } = await import("../storage.ts");
    await expect(openAudioStream("u/1.wav")).rejects.toThrow(/SUPABASE_URL/);
    await expect(openAudioStream("u/1.wav")).rejects.toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
  });

  // The client is reached before any network call, so an unconfigured worker fails on the
  // env vars rather than on a signing error that would not say what to fix.
  it("fails before attempting to sign or fetch anything", async () => {
    const { openAudioStream } = await import("../storage.ts");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(openAudioStream("u/1.wav")).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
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

// A Content-Length is repeated verbatim to AssemblyAI, so a bad parse does not degrade to
// chunked — it produces a malformed request. The two zero-shaped cases are the dangerous
// ones: Number(null) and Number("") are both 0, which would declare an empty body.
describe("parseContentLength", () => {
  it("accepts a well-formed length", async () => {
    const { parseContentLength } = await import("../storage.ts");
    expect(parseContentLength("62914560")).toBe(62914560);
    expect(parseContentLength("0")).toBe(0);
  });

  it("treats absent or empty as unknown rather than zero", async () => {
    const { parseContentLength } = await import("../storage.ts");
    expect(parseContentLength(null)).toBeNull();
    expect(parseContentLength("")).toBeNull();
    expect(parseContentLength("   ")).toBeNull();
  });

  it("treats malformed or negative as unknown, never NaN", async () => {
    const { parseContentLength } = await import("../storage.ts");
    expect(parseContentLength("abc")).toBeNull();
    expect(parseContentLength("-1")).toBeNull();
    expect(parseContentLength("1.5")).toBeNull();
    expect(parseContentLength("9007199254740993")).toBeNull();
  });
});
