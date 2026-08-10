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

  it("throws a clear truncation error when finish_reason is 'length'", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        okResponse({ choices: [{ message: { content: '{"partial"' }, finish_reason: "length" }] }),
      ),
    );
    await expect(chat({ model: "m", system: "s", user: "u" })).rejects.toThrow(/truncated/i);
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
