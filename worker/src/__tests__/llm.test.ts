import { describe, it, expect, vi, afterEach } from "vitest";
import { chat, embed, extractJsonObject, toVectorLiteral, TransientLlmError } from "../llm.ts";

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => "",
});

describe("chat", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("returns the message content on a normal completion", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        okResponse({ choices: [{ message: { content: '{"ok":1}' }, finish_reason: "stop" }] }),
      ),
    );
    await expect(chat({ model: "m", system: "s", user: "u" })).resolves.toBe('{"ok":1}');
  });

  it("does not send response_format even when json:true (Gateway rejects it for deepseek)", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await chat({ model: "m", system: "s", user: "u", json: true });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body) as Record<
      string,
      unknown
    >;
    expect(body).not.toHaveProperty("response_format");
  });

  // GOO-421: Gateway maps effort "none" to provider-native "don't think".
  // `enabled: false` only hides reasoning text — the model can still spend the
  // max_tokens budget thinking (SERVER-B truncation after the Gateway migration).
  it("disables reasoning via effort:none by default (Gateway-correct)", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await chat({ model: "m", system: "s", user: "u" });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body) as {
      reasoning?: { effort?: string; enabled?: boolean };
    };
    expect(body.reasoning).toEqual({ effort: "none" });
  });

  it("omits the reasoning block when a stage opts back into reasoning", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await chat({ model: "m", system: "s", user: "u", reasoning: true });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body) as Record<
      string,
      unknown
    >;
    expect(body).not.toHaveProperty("reasoning");
  });

  it("retries once with a doubled max_tokens budget when finish_reason is length", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: '{"partial"' }, finish_reason: "length" }] }),
      )
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: '{"ok":1}' }, finish_reason: "stop" }] }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await expect(chat({ model: "m", system: "s", user: "u", maxTokens: 1024 })).resolves.toBe(
      '{"ok":1}',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body) as {
      max_tokens: number;
    };
    const second = JSON.parse((fetchMock.mock.calls[1][1] as { body: string }).body) as {
      max_tokens: number;
    };
    expect(first.max_tokens).toBe(1024);
    expect(second.max_tokens).toBe(2048);
  });

  it("throws a clear truncation error when the budget bump still finishes with length", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: '{"partial"' }, finish_reason: "length" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(chat({ model: "m", system: "s", user: "u", maxTokens: 512 })).rejects.toThrow(
      /truncated/i,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries empty content as a transient error, then fails", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: "" }, finish_reason: "stop" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const pending = chat({ model: "m", system: "s", user: "u" });
    const assertion = expect(pending).rejects.toBeInstanceOf(TransientLlmError);
    await vi.runAllTimersAsync(); // flush the retry backoffs
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3); // withRetry attempts
  });

  it("retries network failures from fetch() as TransientLlmError", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetchMock);
    const pending = chat({ model: "m", system: "s", user: "u" });
    const assertion = expect(pending).rejects.toBeInstanceOf(TransientLlmError);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("extractJsonObject", () => {
  it("parses plain JSON", () => {
    expect(extractJsonObject('{"a":1}')).toEqual({ a: 1 });
  });
  it("strips markdown fences", () => {
    expect(extractJsonObject("```json\n{\"a\":2}\n```")).toEqual({ a: 2 });
  });
  it("extracts an embedded object with trailing prose", () => {
    expect(extractJsonObject('Here is the result: {"a":3} — done.')).toEqual({ a: 3 });
  });
  it("handles braces inside string values", () => {
    expect(extractJsonObject('{"note":"a}b{c"}')).toEqual({ note: "a}b{c" });
  });
  it("handles escaped quotes inside strings", () => {
    expect(extractJsonObject('prefix {"q":"say \\"hi\\" }"} suffix')).toEqual({ q: 'say "hi" }' });
  });
  it("throws when no object is present", () => {
    expect(() => extractJsonObject("no json here")).toThrow();
  });
});

describe("toVectorLiteral", () => {
  it("formats a pgvector literal", () => {
    expect(toVectorLiteral([0.1, 0.2, -0.3])).toBe("[0.1,0.2,-0.3]");
  });
});

// Zero Data Retention on Vercel AI Gateway (GOO-415) — the retention filter that
// replaced OpenRouter's data_collection/zdr pair. Asserted because it is one field
// on a request body with no local effect: nothing fails, nothing looks different,
// and deleting it would be silent.
describe("zero data retention guarantee", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const bodyOf = (fetchMock: ReturnType<typeof vi.fn>) =>
    JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body) as Record<string, unknown>;

  const zdr = {
    providerOptions: { gateway: { zeroDataRetention: true } },
  };

  it("chat() requests only ZDR-compliant gateway routes", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await chat({ model: "m", system: "s", user: "u" });
    const body = bodyOf(fetchMock);
    expect(body.providerOptions).toEqual(zdr.providerOptions);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/ai-gateway\.vercel\.sh/);
  });

  it("embed() requests them too, and it carries the entire transcript", async () => {
    // embedStage passes `cleanedTranscript ?? transcript` — the whole entry, verbatim.
    const fetchMock = vi.fn(async () => okResponse({ data: [{ embedding: [0.1, 0.2] }] }));
    vi.stubGlobal("fetch", fetchMock);
    await embed("the user's entire journal entry");
    expect(bodyOf(fetchMock).providerOptions).toEqual(zdr.providerOptions);
  });

  it("sends the same guarantee on both paths, so neither can drift", async () => {
    const chatFetch = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }),
    );
    vi.stubGlobal("fetch", chatFetch);
    await chat({ model: "m", system: "s", user: "u" });
    const chatZdr = bodyOf(chatFetch).providerOptions;
    vi.unstubAllGlobals();

    const embedFetch = vi.fn(async () => okResponse({ data: [{ embedding: [0.1] }] }));
    vi.stubGlobal("fetch", embedFetch);
    await embed("t");
    expect(bodyOf(embedFetch).providerOptions).toEqual(chatZdr);
  });
});
