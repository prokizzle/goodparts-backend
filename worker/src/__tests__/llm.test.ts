import { describe, it, expect, vi, afterEach } from "vitest";
import { chat, extractJsonObject, toVectorLiteral, TransientLlmError } from "../llm.ts";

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
