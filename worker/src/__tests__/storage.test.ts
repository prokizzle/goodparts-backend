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
  it("resolves false without throwing even though the client cannot be constructed (non-throwing contract)", async () => {
    const { deleteAudio } = await import("../storage.ts");
    // False: nothing confirmed the object gone, so no delete time may be recorded (GOO-596).
    await expect(deleteAudio("u/1.wav")).resolves.toBe(false);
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

// The deletion register calls this BEFORE starting a pass, so an unconfigured worker
// no-ops instead of failing every candidate row against getClient()'s throw and filling
// attempts/last_error with local configuration noise.
describe("isStorageConfigured", () => {
  it("reports false under the unconfigured test env", async () => {
    const { isStorageConfigured } = await import("../storage.ts");
    expect(isStorageConfigured()).toBe(false);
  });
});

describe("eraseStorageObject when unconfigured", () => {
  // Opposite contract to deleteAudio: this one must THROW, because its caller writes
  // erased_at only when nothing threw. A silent resolve here would record an erasure that
  // never left the process.
  it("throws rather than resolving, so nothing can be recorded as erased", async () => {
    const { eraseStorageObject } = await import("../storage.ts");
    await expect(eraseStorageObject("u/1.wav")).rejects.toThrow(/SUPABASE_URL/);
  });
});

// An object that is already absent is the desired end state of an erasure, so the
// register must confirm it rather than retry it to the attempts ceiling and then report
// residue that does not exist. Supabase spells "absent" several ways depending on the
// transport, hence matching on all of them.
describe("isAlreadyGoneError", () => {
  it("recognises a 404 whether statusCode arrives as a string or a number", async () => {
    const { isAlreadyGoneError } = await import("../storage.ts");
    expect(isAlreadyGoneError({ statusCode: "404", message: "" })).toBe(true);
    expect(isAlreadyGoneError({ statusCode: 404 })).toBe(true);
    expect(isAlreadyGoneError({ status: 404 })).toBe(true);
  });

  it("does NOT classify on the message, however much it sounds like an absent object", async () => {
    // The message was matched on /not found/i, which is far too generous for a check whose
    // true answer writes erased_at. A 500 or 403 whose body says "bucket not found", or a
    // misconfiguration phrased that way, would be read as confirmation that the user's audio
    // is gone — marking an artifact erased that no provider ever confirmed. The drain never
    // deletes a register row, so the retry and the audit trail would both be lost for good.
    const { isAlreadyGoneError } = await import("../storage.ts");
    expect(isAlreadyGoneError({ message: "Object not found" })).toBe(false);
    expect(isAlreadyGoneError({ message: "not_found" })).toBe(false);
    expect(isAlreadyGoneError({ statusCode: "500", message: "Bucket not found" })).toBe(false);
    expect(isAlreadyGoneError({ statusCode: "403", message: "not found" })).toBe(false);
  });

  it("does not absorb a real failure — a 500 is not confirmation of anything", async () => {
    const { isAlreadyGoneError } = await import("../storage.ts");
    expect(isAlreadyGoneError({ statusCode: "500", message: "Internal error" })).toBe(false);
    expect(isAlreadyGoneError(new Error("network timeout"))).toBe(false);
    expect(isAlreadyGoneError(null)).toBe(false);
    expect(isAlreadyGoneError("not found")).toBe(false);
  });
});
