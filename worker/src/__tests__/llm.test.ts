import { describe, it, expect, vi, afterEach } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chat,
  embed,
  extractJsonObject,
  gatewayAllowedProviders,
  gatewayErrorDetail,
  toVectorLiteral,
  TransientLlmError,
} from "../llm.ts";

const okResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  json: async () => body,
  text: async () => "",
});

/**
 * The parsed JSON body, and the URL, of the i-th recorded fetch call.
 *
 * Read through `unknown` rather than vitest's Mock generics on purpose: `vi.fn(async () =>
 * …)` declares no parameters, so its `mock.calls` is typed as an array of EMPTY tuples and
 * `calls[0][1]` is a type error (TS2493) — the assertion cannot be written at all. Nobody
 * noticed because worker/tsconfig.json excluded every test file from typechecking. Fixing
 * it here rather than annotating each stub keeps the workaround in one place, with the
 * reason attached.
 */
type RecordedCalls = { mock: { calls: unknown[][] } };

/**
 * Throws rather than defaulting when the call is absent. An earlier version fell back to
 * parsing "{}", which let `expect(body).not.toHaveProperty("response_format")` pass on a
 * run where chat() never called fetch at all — the assertion would have been reporting on
 * an empty object rather than on a request. The direct `calls[0][1]` access this replaced
 * threw in that case, and losing that was a regression in what the test proves.
 */
function recordedCall(m: RecordedCalls, i: number): { url: unknown; init: { body?: string } } {
  const call = m.mock.calls[i];
  if (!call) throw new Error(`no fetch call recorded at index ${i}`);
  return { url: call[0], init: (call[1] ?? {}) as { body?: string } };
}
const requestBody = (m: RecordedCalls, i = 0): Record<string, unknown> => {
  const { init } = recordedCall(m, i);
  if (typeof init.body !== "string") {
    throw new Error(`fetch call ${i} carried no string body`);
  }
  return JSON.parse(init.body) as Record<string, unknown>;
};
const requestUrl = (m: RecordedCalls, i = 0): string => String(recordedCall(m, i).url);

const errorResponse = (status: number, body: string) => ({
  ok: false,
  status,
  json: async () => JSON.parse(body) as unknown,
  text: async () => body,
});

// okResponse hands back an already-parsed object, so it cannot reproduce a parse failure.
// undici implements Response.json() as JSON.parse(await this.text()); this mirrors that, so
// the SyntaxError carries the same body window a real malformed 200 would.
const malformedOkResponse = (body: string) => ({
  ok: true,
  status: 200,
  json: async () => JSON.parse(body) as unknown,
  text: async () => body,
});

/**
 * Every source file under `dir`, recursing into subdirectories. Mirrors
 * gateway-privacy-contract.test.ts's `sourceFiles` exactly, for the same reason that
 * file recurses: a scan that stops at the top level of `llm/` silently stops covering
 * a file the moment it moves into a subdirectory, and nothing here would fail loudly.
 */
function llmSourceFiles(dir: string): string[] {
  let out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out = out.concat(llmSourceFiles(path));
    else if (name.endsWith(".ts") && !name.includes(".test.")) out.push(path);
  }
  return out;
}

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
    const body = requestBody(fetchMock) as Record<string, unknown>;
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
    const body = requestBody(fetchMock) as {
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
    const body = requestBody(fetchMock) as Record<string, unknown>;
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

  // GOO-680 / SERVER-G: one doubling was not enough for analyze, which asks for 4096 and so
  // gave up at 8192 while TRUNCATION_RETRY_CAP allowed 16384 — half the headroom went unused.
  // The bump now keeps doubling until the cap rather than stopping after a single attempt.
  it("keeps doubling the budget past one bump until the response fits", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: '{"partial"' }, finish_reason: "length" }] }),
      )
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: '{"still partial"' }, finish_reason: "length" }] }),
      )
      .mockResolvedValueOnce(
        okResponse({ choices: [{ message: { content: '{"ok":1}' }, finish_reason: "stop" }] }),
      );
    vi.stubGlobal("fetch", fetchMock);
    await expect(chat({ model: "m", system: "s", user: "u", maxTokens: 4096 })).resolves.toBe(
      '{"ok":1}',
    );
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const budgets = (fetchMock as unknown as RecordedCalls).mock.calls.map(
      (call) => (JSON.parse((call[1] as { body: string }).body) as { max_tokens: number }).max_tokens,
    );
    expect(budgets).toEqual([4096, 8192, 16384]);
  });

  it("stops doubling at the truncation cap and throws a clear truncation error", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: '{"partial"' }, finish_reason: "length" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(chat({ model: "m", system: "s", user: "u", maxTokens: 4096 })).rejects.toThrow(
      /truncated/i,
    );
    // 4096 -> 8192 -> 16384 (TRUNCATION_RETRY_CAP), then give up rather than climb further.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const budgets = (fetchMock as unknown as RecordedCalls).mock.calls.map(
      (call) => (JSON.parse((call[1] as { body: string }).body) as { max_tokens: number }).max_tokens,
    );
    expect(budgets).toEqual([4096, 8192, 16384]);
  });

  // A budget already at or above the cap has nowhere to climb, so it must not retry at all.
  it("does not retry when the requested budget is already at the cap", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: '{"partial"' }, finish_reason: "length" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(chat({ model: "m", system: "s", user: "u", maxTokens: 16_384 })).rejects.toThrow(
      /truncated/i,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 2026-09-23, entry 50b634f4: the old message said only "increase max_tokens (or disable
  // reasoning)" — the two fixes are opposite, and telling them apart needed an llm_calls dig.
  // reasoning_tokens ≈ the budget means the provider ignored effort:"none" and climbing is the
  // wrong move; a low reasoning count on a hit cap means the answer really is longer. Both the
  // budget actually reached and the serving provider have to be in the string, because the row
  // in pipeline_jobs is sometimes all a reader gets.
  it("names the final budget, provider and reasoning spend in the truncation error", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({
        choices: [
          {
            message: {
              content: '{"partial"',
              provider_metadata: { gateway: { routing: { resolvedProvider: "azure" } } },
            },
            finish_reason: "length",
          },
        ],
        usage: { completion_tokens_details: { reasoning_tokens: 16_390 } },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      chat({ model: "deepseek/deepseek-v4-pro", system: "s", user: "u", maxTokens: 8192 }),
    ).rejects.toThrow(
      /truncated .* for deepseek\/deepseek-v4-pro at max_tokens=16384 via azure \(reasoning_tokens=16390\)/,
    );
  });

  // The counts are diagnostic, not load-bearing: a provider that omits the usage breakdown must
  // still produce a readable error rather than "reasoning_tokens=null" or a thrown TypeError.
  it("still reports a truncation error when the provider omits usage details", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: '{"partial"' }, finish_reason: "length" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      chat({ model: "m", system: "s", user: "u", maxTokens: 16_384 }),
    ).rejects.toThrow(/at max_tokens=16384 via unknown provider \(reasoning_tokens=unknown\)/);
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

/**
 * No error message may carry user content, because processEntry writes a failed
 * stage's `err.message` verbatim into `pipeline_jobs.error` (pipeline.ts) and the
 * admin operations dashboard renders that column under an explicit promise that it
 * holds no journal text.
 *
 * MARKER stands in for the journal-derived strings that actually flow through here —
 * a part name, a person, a theme. It is short on purpose: V8's SyntaxError window is
 * about twenty characters, so a long marker would be truncated out of the message and
 * the test would pass while the leak it exists to catch was still wide open.
 */
describe("errors carry no user content", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const MARKER = "quokka";
  /** Brace-balanced (so the scan accepts it) but invalid (so JSON.parse throws). */
  const MALFORMED = `{"parts":[{"name":"${MARKER}"},]}`;

  it("the fixture really does leak through an unguarded JSON.parse", () => {
    // The control. Without it, a fixture that V8 happens to describe without quoting
    // would make every assertion below vacuous — passing because nothing leaked
    // rather than because the guard caught it.
    expect(() => JSON.parse(MALFORMED)).toThrow(new RegExp(MARKER));
  });

  it("extractJsonObject does not echo the malformed span it failed on", () => {
    expect(() => extractJsonObject(MALFORMED)).toThrow("LLM output was not valid JSON");
    try {
      extractJsonObject(MALFORMED);
      expect.unreachable("extractJsonObject should have thrown");
    } catch (err) {
      expect((err as Error).message).not.toContain(MARKER);
      // Not just the marker: no fragment of the payload at all.
      expect((err as Error).message).not.toMatch(/parts|name|position|token/i);
    }
  });

  it("keeps its other two failure messages fixed as well", () => {
    expect(() => extractJsonObject(`prose about ${MARKER}, no object`)).toThrow(
      "no JSON object found in LLM output",
    );
    expect(() => extractJsonObject(`{"theme":"${MARKER}"`)).toThrow(
      "unbalanced JSON object in LLM output",
    );
  });

  it("still parses everything it parsed before", () => {
    // The guard wraps the terminal parse; it must not swallow a valid extraction.
    expect(extractJsonObject(`Result: {"name":"${MARKER}"} — done.`)).toEqual({ name: MARKER });
  });

  it("chat() drops the free-text error message from a gateway 4xx", async () => {
    const body = JSON.stringify({
      error: {
        message: `Invalid content in messages[1]: "I felt abandoned at the ${MARKER} funeral"`,
        type: "invalid_request_error",
        code: "content_policy_violation",
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => errorResponse(400, body)));
    await expect(chat({ model: "m", system: "s", user: "u" })).rejects.toThrow(
      "AI Gateway chat 400: type=invalid_request_error code=content_policy_violation",
    );
    await expect(chat({ model: "m", system: "s", user: "u" })).rejects.not.toThrow(
      new RegExp(MARKER),
    );
  });

  it("embed() does too, where the echoed request would be the whole entry", async () => {
    const body = JSON.stringify({
      error: {
        message: `input too long: "today I kept thinking about ${MARKER}..."`,
        type: "invalid_request_error",
        code: "context_length_exceeded",
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => errorResponse(400, body)));
    await expect(embed("the user's entire journal entry")).rejects.toThrow(
      "AI Gateway embed 400: type=invalid_request_error code=context_length_exceeded",
    );
    await expect(embed("the user's entire journal entry")).rejects.not.toThrow(new RegExp(MARKER));
  });

  it.each([
    [400, "context_length_exceeded"],
    [401, "invalid_api_key"],
    [403, "forbidden"],
    [404, "model_not_found"],
  ])("a permanent embed rejection carries its HTTP status (%i)", async (status, code) => {
    // GOO-620: embedStage retries only a 400 on an over-long input, with a clamped opening, so
    // each permanent status has to reach the stage as itself: a 401 read as a 400 would buy a
    // second request that is bound to fail. It is a number on the error, not text in the
    // message, so the no-echo reduction above still holds.
    const body = JSON.stringify({
      error: {
        message: `rejected: "today I kept thinking about ${MARKER}..."`,
        type: "invalid_request_error",
        code,
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => errorResponse(status, body)));

    const err = await embed("the user's entire journal entry").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TransientLlmError);
    expect((err as { status?: unknown }).status).toBe(status);
    expect((err as { code?: unknown }).code).toBe(code);
    expect((err as Error).message).toBe(`AI Gateway embed ${status}: type=invalid_request_error code=${code}`);
    expect((err as Error).message).not.toContain(MARKER);
  });

  it("a permanent embed rejection carries no code that is not a machine identifier", async () => {
    // The code rides on the error for embedStage to read, so it passes the same whitelist as
    // the message: prose in the code field is dropped, never attached.
    const body = JSON.stringify({ error: { type: "invalid_request_error", code: `too long: ${MARKER}` } });
    vi.stubGlobal("fetch", vi.fn(async () => errorResponse(400, body)));

    const err = await embed("the user's entire journal entry").catch((e: unknown) => e);

    expect((err as { status?: unknown }).status).toBe(400);
    expect(err).not.toHaveProperty("code");
  });

  it("a malformed 200 does not echo the body either — Response.json() is a JSON.parse", async () => {
    // The 4xx paths above were the obvious sink. This is the one that hid: undici implements
    // Response.json() as JSON.parse(await this.text()), so a truncated or non-JSON 200 throws a
    // SyntaxError carrying a window of the body — and a chat body is model output derived from
    // the journal. Both success paths are guarded to a fixed message for exactly this reason.
    // A malformed 200 is transient — a truncated response is worth a retry — so this drives
    // withRetry's backoff. Fake timers for the same reason the retry tests above use them: with
    // real ones the run outlives the assertions and vitest tears the worker down mid-log.
    // Invoked ONCE and asserted against the captured error, rather than awaiting the whole
    // retry sequence twice to make two assertions about the same failure.
    vi.useFakeTimers();
    const truncated = `{"choices":[{"message":{"content":"I felt abandoned at the ${MARKER}`;
    vi.stubGlobal("fetch", vi.fn(async () => malformedOkResponse(truncated)));

    const pending = chat({ model: "m", system: "s", user: "u" }).catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await pending;

    expect(err).toBeInstanceOf(TransientLlmError);
    expect((err as Error).message).toBe("AI Gateway chat 200: malformed response body");
    expect((err as Error).message).not.toContain(MARKER);
  });

  it("the same guard covers embed(), whose request body is the whole entry", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => malformedOkResponse(`not json at all: ${MARKER}`)));

    const pending = embed("the user's entire journal entry").catch((e: unknown) => e);
    await vi.runAllTimersAsync();
    const err = await pending;

    expect(err).toBeInstanceOf(TransientLlmError);
    expect((err as Error).message).toBe("AI Gateway embed 200: malformed response body");
    expect((err as Error).message).not.toContain(MARKER);
  });

  it("no llm.ts throw site can reach a raw body or prompt, in any syntax", () => {
    // A source scan, for the same reason gateway-privacy-contract.test.ts uses one: the
    // property is "no call site does X", and a unit test can only ever cover the sites
    // someone remembered to write a case for.
    //
    // This forbids the tainted NAMES at message-building sites rather than enumerating the
    // syntaxes that could carry them. An earlier version matched only `${body}`, which a
    // later `"..." + body`, `body + "..."` or `.concat(body)` would have walked straight
    // past — the same leak, spelled differently.
    //
    // GOO-418: llm.ts is now a thin facade — chatCompletion/chat/embed (the actual
    // message-building sites this guards) moved to llm/http-port.ts, the one HTTP engine
    // behind every adapter. Scanning llm.ts alone would find zero sites and this guard's
    // own floor check below would catch that — but scan the whole llm/ directory rather
    // than hardcode http-port.ts by name, so a further split doesn't silently walk this
    // past wherever the code lands next (same reasoning as gateway-privacy-contract's
    // directory-recursive scan).
    const llmDir = join(dirname(fileURLToPath(import.meta.url)), "../llm");
    const source =
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../llm.ts"), "utf8") +
      "\n" +
      llmSourceFiles(llmDir)
        .map((path) => readFileSync(path, "utf8"))
        .join("\n");

    // Reduce a line to its CODE positions. Literal text is inert and must not be scanned:
    // the fixed message "malformed response body" contains the word `body` and is exactly
    // what this guard protects. Inside a template literal only `${...}` is code.
    const codePositions = (line: string): string =>
      line
        .replace(/`(?:[^`\\]|\\.)*`/g, (lit) =>
          [...lit.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(" "),
        )
        .replace(/'(?:[^'\\]|\\.)*'/g, "")
        .replace(/"(?:[^"\\]|\\.)*"/g, "");

    // gatewayErrorDetail() is the ONE sanctioned path from a raw body to a message; it is
    // unit-tested directly below. Everything else is tainted.
    const stripSanitizer = (s: string) => s.replace(/gatewayErrorDetail\([^)]*\)/g, "");

    const isMessageSite = (line: string) => /\bnew\s+\w*Error\(|(?:const|let)\s+msg\b/.test(line);
    const sites = source.split("\n").filter(isMessageSite);
    // Guards against the scan silently matching nothing after a refactor.
    expect(sites.length).toBeGreaterThan(3);

    const tainted = [/\bbody\b/, /\btext\b/, /\braw\b/, /\bopts\.(system|user)\b/];
    for (const line of sites) {
      const code = stripSanitizer(codePositions(line));
      for (const name of tainted) {
        expect(code).not.toMatch(name);
      }
    }

    // The scan must actually reject the shapes Copilot flagged, or it proves nothing.
    for (const planted of [
      'throw new Error("AI Gateway chat " + body);',
      "throw new Error(body + ' failed');",
      'throw new Error("x".concat(body));',
      "const msg = `${body}`;",
    ]) {
      const code = stripSanitizer(codePositions(planted));
      expect(isMessageSite(planted)).toBe(true);
      expect(code).toMatch(/\bbody\b/);
    }
  });
});

describe("gatewayErrorDetail", () => {
  it("keeps the provider's machine-readable taxonomy", () => {
    const body = JSON.stringify({
      error: { message: "anything at all", type: "invalid_request_error", code: "bad_route" },
    });
    expect(gatewayErrorDetail(body)).toBe("type=invalid_request_error code=bad_route");
  });

  it("never keeps the message field, whatever else is present", () => {
    const body = JSON.stringify({ error: { message: "my mother's drinking" } });
    expect(gatewayErrorDetail(body)).toBe("no machine-readable error code in body");
  });

  it("rejects a taxonomy field that is carrying prose rather than an identifier", () => {
    // The whitelist is a charset, not a field name: a provider that puts a sentence
    // in `code` must not get a free pass just because the field is normally safe.
    const body = JSON.stringify({
      error: { code: "the exile who hides", type: "invalid_request_error" },
    });
    expect(gatewayErrorDetail(body)).toBe("type=invalid_request_error");
  });

  it("keeps nothing from a body that is not JSON", () => {
    expect(gatewayErrorDetail("<html><body>502 Bad Gateway: quokka</body></html>")).toBe(
      "unparseable error body",
    );
  });

  it("keeps nothing from JSON without an error object", () => {
    expect(gatewayErrorDetail('{"detail":"quokka"}')).toBe("no error object in body");
    expect(gatewayErrorDetail("null")).toBe("no error object in body");
  });

  it("preserves the no_providers_available signal that ZDR routing depends on", () => {
    // Classification reads the raw body, but the operator-visible message must still
    // name the reason a ZDR-only model could not be served (GOO-415).
    const body = JSON.stringify({ error: { code: "no_providers_available" } });
    expect(gatewayErrorDetail(body)).toContain("no_providers_available");
  });
});

// Zero Data Retention on Vercel AI Gateway (GOO-415) — the retention filter that
// replaced the retired OpenRouter adapter's data_collection/zdr pair. Asserted because it is one field
// on a request body with no local effect: nothing fails, nothing looks different,
// and deleting it would be silent.
describe("zero data retention guarantee", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const bodyOf = (fetchMock: ReturnType<typeof vi.fn>) =>
    JSON.parse((fetchMock.mock.calls[0][1] as { body: string }).body) as Record<string, unknown>;

  // Expected literally rather than by importing gatewayZdrOptions, so a change to
  // the shipped payload shape fails HERE and has to be mirrored consciously. The
  // allowlist content itself is shared: the contract test pins the helper to
  // gatewayAllowedProviders, and this file pins the request bodies to the same list.
  const zdr = {
    providerOptions: {
      gateway: {
        zeroDataRetention: true,
        disallowPromptTraining: true,
        only: [...gatewayAllowedProviders],
        // Reasoning-honoring providers first — see llm-provider-attribution.test.ts.
        order: ["deepinfra", "digitalocean", "azure"],
      },
    },
  };

  it("chat() requests only ZDR-compliant gateway routes", async () => {
    const fetchMock = vi.fn(async () =>
      okResponse({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await chat({ model: "m", system: "s", user: "u" });
    const body = bodyOf(fetchMock);
    expect(body.providerOptions).toEqual(zdr.providerOptions);
    expect(requestUrl(fetchMock)).toMatch(/ai-gateway\.vercel\.sh/);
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
