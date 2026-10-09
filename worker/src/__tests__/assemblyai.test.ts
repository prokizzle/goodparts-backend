import { describe, it, expect, vi, afterEach } from "vitest";
import { submitTranscription, fetchTranscriptText, deleteTranscript, eraseTranscript, WEBHOOK_AUTH_HEADER } from "../assemblyai.ts";
import { config } from "../config.ts";

const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => "" });

afterEach(() => vi.unstubAllGlobals());

describe("submitTranscription", () => {
  it("uploads then creates a transcript with the webhook fields and returns the id", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: "https://aai/u/1" }))
      .mockResolvedValueOnce(ok({ id: "t_123" }));
    vi.stubGlobal("fetch", fetchMock);

    const id = await submitTranscription(new Uint8Array([1, 2, 3]), "https://w/hook", "secret");

    expect(id).toBe("t_123");
    const createBody = JSON.parse((fetchMock.mock.calls[1][1] as { body: string }).body);
    expect(createBody).toMatchObject({
      audio_url: "https://aai/u/1",
      language_code: "en",
      webhook_url: "https://w/hook",
      webhook_auth_header_value: "secret",
    });
  });

  it("sends the bare authorization header (no Bearer prefix) on upload", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: "https://aai/u/1" }))
      .mockResolvedValueOnce(ok({ id: "t_123" }));
    vi.stubGlobal("fetch", fetchMock);

    await submitTranscription(new Uint8Array([1, 2, 3]), "https://w/hook", "secret");

    const uploadInit = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(uploadInit.headers.authorization).toBe(config.assemblyAiApiKey);
    expect(uploadInit.headers.authorization.toLowerCase()).not.toContain("bearer");
  });

  // The upload used to receive a Uint8Array, which undici length-delimits for free. A stream
  // body does NOT get a Content-Length unless one is set explicitly — undici falls back to
  // `transfer-encoding: chunked` — so passing the length through is what keeps the request on
  // the wire identical to what this endpoint has always been given.
  it("sets Content-Length from the caller so a streamed upload is not chunked", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: "https://aai/u/1" }))
      .mockResolvedValueOnce(ok({ id: "t_123" }));
    vi.stubGlobal("fetch", fetchMock);

    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]));
        c.close();
      },
    });
    await submitTranscription(body, "https://w/hook", "secret", 3);

    const uploadInit = fetchMock.mock.calls[0][1] as {
      headers: Record<string, string>;
      duplex?: string;
      body: unknown;
    };
    expect(uploadInit.headers["content-length"]).toBe("3");
    // Required by undici for a streaming request body; without it the fetch throws.
    expect(uploadInit.duplex).toBe("half");
    expect(uploadInit.body).toBe(body);
  });

  it("omits Content-Length when the length is unknown, rather than sending a wrong one", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: "https://aai/u/1" }))
      .mockResolvedValueOnce(ok({ id: "t_123" }));
    vi.stubGlobal("fetch", fetchMock);

    await submitTranscription(new Uint8Array([1, 2, 3]), "https://w/hook", "secret");

    const uploadInit = fetchMock.mock.calls[0][1] as { headers: Record<string, string> };
    expect(uploadInit.headers["content-length"]).toBeUndefined();
  });

  it("posts the webhook auth header name used to verify the callback", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: "https://aai/u/1" }))
      .mockResolvedValueOnce(ok({ id: "t_123" }));
    vi.stubGlobal("fetch", fetchMock);

    await submitTranscription(new Uint8Array([1, 2, 3]), "https://w/hook", "secret");

    const createBody = JSON.parse((fetchMock.mock.calls[1][1] as { body: string }).body);
    expect(createBody.webhook_auth_header_name).toBe(WEBHOOK_AUTH_HEADER);
    expect(WEBHOOK_AUTH_HEADER).toBe("x-transcription-secret");
  });

  it("throws when the upload request fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}), text: async () => "" }),
    );
    await expect(
      submitTranscription(new Uint8Array([1]), "https://w/hook", "secret"),
    ).rejects.toThrow(/assemblyai upload failed: 500/);
  });

  it("throws when the upload response is missing upload_url", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(ok({})));
    await expect(
      submitTranscription(new Uint8Array([1]), "https://w/hook", "secret"),
    ).rejects.toThrow(/missing upload_url/);
  });

  it("throws when the create-transcript request fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: "https://aai/u/1" }))
      .mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({}), text: async () => "" });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      submitTranscription(new Uint8Array([1]), "https://w/hook", "secret"),
    ).rejects.toThrow(/assemblyai create failed: 502/);
  });

  it("throws when the create-transcript response is missing id", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(ok({ upload_url: "https://aai/u/1" }))
      .mockResolvedValueOnce(ok({}));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      submitTranscription(new Uint8Array([1]), "https://w/hook", "secret"),
    ).rejects.toThrow(/missing id/);
  });
});

describe("fetchTranscriptText", () => {
  it("returns the text on a completed transcript", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ status: "completed", text: "hello world" })));
    await expect(fetchTranscriptText("t_1")).resolves.toBe("hello world");
  });

  it("throws on an error status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ status: "error", error: "bad audio" })));
    await expect(fetchTranscriptText("t_1")).rejects.toThrow(/bad audio/);
  });

  it("throws a generic message when an error status omits the error field", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ status: "error" })));
    await expect(fetchTranscriptText("t_1")).rejects.toThrow(/unknown/);
  });

  it("throws when the HTTP request fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => "" })));
    await expect(fetchTranscriptText("t_1")).rejects.toThrow(/assemblyai get failed: 404/);
  });

  it("throws when text is missing on a non-error status", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ok({ status: "processing" })));
    await expect(fetchTranscriptText("t_1")).rejects.toThrow(/missing text/);
  });
});

describe("deleteTranscript", () => {
  it("sends a DELETE request to the transcript endpoint", async () => {
    const fetchMock = vi.fn(async () => ok({}));
    vi.stubGlobal("fetch", fetchMock);

    await deleteTranscript("t_1");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.eu.assemblyai.com/v2/transcript/t_1",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("swallows a network failure without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    await expect(deleteTranscript("t_1")).resolves.toBeUndefined();
  });
});

describe("missing ASSEMBLYAI_API_KEY", () => {
  // config is a plain object frozen only by TypeScript's `as const`; overwrite the
  // key at runtime and restore it afterwards.
  const mutable = config as unknown as { assemblyAiApiKey: string };
  const original = config.assemblyAiApiKey;
  afterEach(() => {
    mutable.assemblyAiApiKey = original;
  });

  it("submitTranscription throws a configuration error naming the env var, without calling out", async () => {
    mutable.assemblyAiApiKey = "";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(submitTranscription(new Uint8Array([1]), "https://w/hook", "secret")).rejects.toThrow(
      /ASSEMBLYAI_API_KEY is not configured/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetchTranscriptText throws a configuration error naming the env var, without calling out", async () => {
    mutable.assemblyAiApiKey = "";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchTranscriptText("t_1")).rejects.toThrow(/ASSEMBLYAI_API_KEY is not configured/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("deleteTranscript stays non-throwing (its callers are on 2xx ack paths) and makes no unauthenticated call", async () => {
    mutable.assemblyAiApiKey = "";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(deleteTranscript("t_1")).resolves.toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats a whitespace-only key as missing", async () => {
    mutable.assemblyAiApiKey = "   ";
    vi.stubGlobal("fetch", vi.fn());

    await expect(fetchTranscriptText("t_1")).rejects.toThrow(/ASSEMBLYAI_API_KEY is not configured/);
  });
});

// The deletion register may only write erased_at on a CONFIRMED response, so this path —
// unlike deleteTranscript, which is on an ack path and ignores the outcome — has to
// distinguish "gone" from "the provider did not say so".
describe("eraseTranscript", () => {
  it("resolves on a 200 (provider confirmed the transcript is gone)", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    await expect(eraseTranscript("t_1")).resolves.toBeUndefined();
  });

  // Absence is the end state being asked for, and it is the ordinary outcome of a retry
  // whose earlier pass erased the transcript but lost its bookkeeping write. Treating it
  // as an error would keep an already-erased artifact outstanding forever.
  it("treats a 404 as confirmation, not as an error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));
    await expect(eraseTranscript("t_gone")).resolves.toBeUndefined();
  });

  it("throws on any other non-2xx so the caller cannot record an unconfirmed erasure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 503 }));
    await expect(eraseTranscript("t_1")).rejects.toThrow(/503/);
  });

  // GOO-1040 (amendment 4): a single-entry delete re-sends the DELETE for a transcript that may
  // already be gone, so every "already gone" answer is confirmation.
  it("treats a 410 as confirmation", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 410, text: async () => "" }));
    await expect(eraseTranscript("t_gone")).resolves.toBeUndefined();
  });

  it("treats a 4xx saying the transcript was already deleted as confirmation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 400, text: async () => '{"error":"Transcript has already been deleted"}' }),
    );
    await expect(eraseTranscript("t_gone")).resolves.toBeUndefined();
  });

  // Copilot (PR #967): only AssemblyAI's own JSON error naming the transcript counts. Another
  // resource's deletion, a proxy page or an auth error must never mark the transcript erased.
  it.each([
    ["a proxy page about another resource", 400, "Resource was deleted"],
    ["an auth error naming a deleted key", 401, '{"error":"API key has been deleted"}'],
    ["a forbidden account", 403, '{"error":"Account was deleted"}'],
    ["another resource in the provider's shape", 400, '{"error":"Upload has been deleted"}'],
    ["the transcript wording outside the JSON shape", 400, "Transcript has been deleted"],
    ["the transcript wording on a status other than 400", 422, '{"error":"Transcript has been deleted"}'],
    ["a non-string error", 400, '{"error":{"message":"Transcript has been deleted"}}'],
  ])("throws on %s", async (_label, status, body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status, text: async () => body }));
    await expect(eraseTranscript("t_1")).rejects.toThrow(new RegExp(String(status)));
  });

  it("treats the provider's 'transcript was deleted' wording as confirmation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 400, text: async () => '{"error":"Transcript was deleted"}' }),
    );
    await expect(eraseTranscript("t_gone")).resolves.toBeUndefined();
  });

  it("still throws on any other 4xx, and when the error body cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 400, text: async () => '{"error":"bad id"}' }));
    await expect(eraseTranscript("t_1")).rejects.toThrow(/400/);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => { throw new Error("stream"); } }),
    );
    await expect(eraseTranscript("t_1")).rejects.toThrow(/401/);
  });

  it("issues a DELETE with the bare authorization header", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    await eraseTranscript("t_1");

    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; headers: Record<string, string> }];
    expect(url).toContain("/v2/transcript/t_1");
    expect(init.method).toBe("DELETE");
    expect(init.headers.authorization).toBe(config.assemblyAiApiKey);
  });
});
