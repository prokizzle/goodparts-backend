/**
 * The Jev client (GOO-973). Mocked only: every fetch here is a vi.fn, and no test reaches a
 * network, a key or the database (GOO-997 blocks any real Jev call). Asserts the guardrails:
 * the flag defaults off, config is read only through the injected getter and only on a call,
 * and every call that gets a response writes one priced llm_calls row through recordLlmCall.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../observability.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability.ts")>();
  return { ...actual, recordLlmCall: vi.fn(async () => {}) };
});

import { JEV_PROVIDER, JEV_STAGE, JEV_TIMEOUT_MS, JevConfigError, askJev, type JevDeps } from "../jev/client.ts";
import { jevConfigFrom } from "../jev/config.ts";
import { JEV_MODEL, JevContractError } from "../jev/contract.ts";
import { JEV_PRICES, jevCallCostUsd, jevCostUsd } from "../jev/pricing.ts";
import { TransientLlmError } from "../llm/shared.ts";
import { llmContext, recordLlmCall, type LlmCallRow } from "../observability.ts";

const PAIR = {
  a: { name: "Wren Halloway", relationship: "friend" },
  b: { name: "Wren", relationship: null },
};
const ENABLED = { JEV_ENABLED: "true", JEV_API_KEY: "test-jev-key", JEV_BASE_URL: "https://jev.test" };
/** A test price: the real one does not exist yet (GOO-997). */
const PRICES = { [JEV_MODEL]: { usdPerCall: 0.002, inputPerMillion: 1, outputPerMillion: 4 } };
/** A flat per-call test price: no token rates, so usage is not needed to price a call. */
const FLAT_PRICES = { [JEV_MODEL]: { usdPerCall: 0.002, inputPerMillion: 0, outputPerMillion: 0 } };

const GOOD_BODY = {
  model: JEV_MODEL,
  answers: [
    { id: "same_person", score: 0.91 },
    { id: "alias", score: 0.74 },
    { id: "decision", choice: "merge", confidence: 0.86 },
  ],
  usage: { input_tokens: 100, output_tokens: 20 },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function deps(overrides: Partial<JevDeps> = {}): Partial<JevDeps> & { fetch: ReturnType<typeof vi.fn> } {
  const fetchMock = vi.fn(async () => jsonResponse(GOOD_BODY));
  return { env: () => ENABLED, prices: PRICES, fetch: fetchMock, ...overrides } as Partial<JevDeps> & {
    fetch: ReturnType<typeof vi.fn>;
  };
}

/** The error a call rejects with; fails the test if it resolves. */
async function failure(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected the call to reject");
}

function rows(): LlmCallRow[] {
  return vi.mocked(recordLlmCall).mock.calls.map((c) => c[0]);
}

afterEach(() => {
  vi.mocked(recordLlmCall).mockClear();
  vi.unstubAllGlobals();
});

describe("the flag", () => {
  it("is off by default: an empty env is disabled, not an error", () => {
    expect(jevConfigFrom({})).toEqual({ enabled: false });
    expect(jevConfigFrom({ JEV_API_KEY: "k", JEV_BASE_URL: "https://jev.test" })).toEqual({ enabled: false });
    expect(jevConfigFrom({ JEV_ENABLED: "1" })).toEqual({ enabled: false });
    expect(jevConfigFrom({ JEV_ENABLED: "false" })).toEqual({ enabled: false });
  });

  it("turns on only with JEV_ENABLED=true and a complete config", () => {
    expect(jevConfigFrom(ENABLED)).toEqual({ enabled: true, apiKey: "test-jev-key", baseUrl: "https://jev.test" });
  });

  it("refuses an enabled flag without a key or an https base URL, naming the variable, never its value", () => {
    expect(() => jevConfigFrom({ ...ENABLED, JEV_API_KEY: "" })).toThrow(/JEV_API_KEY/);
    expect(() => jevConfigFrom({ ...ENABLED, JEV_BASE_URL: "" })).toThrow(/JEV_BASE_URL/);
    expect(() => jevConfigFrom({ ...ENABLED, JEV_BASE_URL: "http://jev.test" })).toThrow(JevConfigError);
    expect(() => jevConfigFrom({ ...ENABLED, JEV_BASE_URL: "not a url secret-ish" })).toThrow(JevConfigError);
    // A base with a path would double the prefix once JEV_DECIDE_PATH is joined to it.
    expect(() => jevConfigFrom({ ...ENABLED, JEV_BASE_URL: "https://jev.test/v1" })).toThrow(/JEV_BASE_URL/);
    expect(() => jevConfigFrom({ ...ENABLED, JEV_BASE_URL: "https://jev.test/api/" })).toThrow(JevConfigError);
    expect(jevConfigFrom({ ...ENABLED, JEV_BASE_URL: "https://jev.test/" })).toEqual({
      enabled: true,
      apiKey: "test-jev-key",
      baseUrl: "https://jev.test",
    });
    try {
      jevConfigFrom({ ...ENABLED, JEV_BASE_URL: "http://quokka.test" });
    } catch (err) {
      expect((err as Error).message).not.toContain("quokka");
    }
  });

  it("with the flag off, askJev returns null and makes no call and writes no row", async () => {
    const d = deps({ env: () => ({}) });
    const fetchGlobal = vi.fn();
    vi.stubGlobal("fetch", fetchGlobal);
    expect(await askJev(PAIR, { deps: d })).toBeNull();
    expect(d.fetch).not.toHaveBeenCalled();
    expect(fetchGlobal).not.toHaveBeenCalled();
    expect(recordLlmCall).not.toHaveBeenCalled();
  });

  it("reads config only through the injected getter, and only when called", async () => {
    const env = vi.fn(() => ({}));
    expect(env).not.toHaveBeenCalled();
    await askJev(PAIR, { deps: deps({ env }) });
    expect(env).toHaveBeenCalledTimes(1);
  });
});

describe("a call", () => {
  it("posts the pinned request once and maps the answer onto JevAnswer's fields", async () => {
    const d = deps();
    const answer = await askJev(PAIR, { deps: d });
    expect(answer).toEqual({ samePersonScore: 0.91, alias: true, choice: "merge", choiceConfidence: 0.86 });
    expect(d.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = d.fetch.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe("https://jev.test/v1/decide");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer test-jev-key");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("jev-1.13.0");
    expect(body.state).toEqual({ person_a: PAIR.a, person_b: PAIR.b });
    expect(body.questions.map((q: { id: string }) => q.id)).toEqual(["same_person", "alias", "decision"]);
  });

  it("writes one priced llm_calls row: stage detecting_person_duplicates, provider jev, model jev-1.13.0", async () => {
    await askJev(PAIR, { deps: deps(), context: { entryId: "entry-1", userId: "user-1", origin: "post_enrichment" } });
    expect(rows()).toHaveLength(1);
    const row = rows()[0]!;
    expect(JEV_STAGE).toBe("detecting_person_duplicates");
    expect(JEV_PROVIDER).toBe("jev");
    expect(row).toMatchObject({
      stage: "detecting_person_duplicates",
      provider: "jev",
      model: "jev-1.13.0",
      origin: "post_enrichment",
      entry_id: "entry-1",
      user_id: "user-1",
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
    });
    // 0.002 per call + 100 input at $1/M + 20 output at $4/M.
    expect(row.cost_usd).toBeCloseTo(0.002 + 100 / 1e6 + 80 / 1e6, 12);
    expect(row.latency_ms).toBeGreaterThanOrEqual(0);
  });

  it("forces the stage over an ambient context, keeping its entry, user and origin", async () => {
    await llmContext.run({ stage: "seeding_prompts", entryId: "e-amb", userId: "u-amb", origin: "entry_pipeline" }, () =>
      askJev(PAIR, { deps: deps() }),
    );
    expect(rows()[0]).toMatchObject({
      stage: "detecting_person_duplicates",
      entry_id: "e-amb",
      user_id: "u-amb",
      origin: "entry_pipeline",
    });
  });

  it("records cost_usd as null, not a computed 0, when a token-priced call reports no usage", async () => {
    const { usage: _usage, ...noUsage } = GOOD_BODY;
    const tokenOnly = { [JEV_MODEL]: { usdPerCall: 0, inputPerMillion: 1, outputPerMillion: 4 } };
    await askJev(PAIR, { deps: deps({ prices: tokenOnly, fetch: vi.fn(async () => jsonResponse(noUsage)) }) });
    expect(rows()[0]!.cost_usd).toBeNull();
    expect(rows()[0]!.prompt_tokens).toBeNull();
  });

  it("records cost_usd as null when a mixed price cannot see the token counts", async () => {
    const { usage: _usage, ...noUsage } = GOOD_BODY;
    await askJev(PAIR, { deps: deps({ fetch: vi.fn(async () => jsonResponse(noUsage)) }) });
    expect(rows()[0]!.cost_usd).toBeNull();
  });

  it("records cost_usd as null when only one token count is present", async () => {
    const half = { ...GOOD_BODY, usage: { input_tokens: 100 } };
    await askJev(PAIR, { deps: deps({ fetch: vi.fn(async () => jsonResponse(half)) }) });
    expect(rows()[0]!.cost_usd).toBeNull();
  });

  it("prices a flat per-call contract without usage at the per-call fee", async () => {
    const { usage: _usage, ...noUsage } = GOOD_BODY;
    await askJev(PAIR, { deps: deps({ prices: FLAT_PRICES, fetch: vi.fn(async () => jsonResponse(noUsage)) }) });
    expect(rows()[0]!.cost_usd).toBe(0.002);
  });

  it("still writes the priced row for a malformed response, then refuses it", async () => {
    const d = deps({ prices: FLAT_PRICES, fetch: vi.fn(async () => jsonResponse({ model: JEV_MODEL, answers: [] })) });
    await expect(askJev(PAIR, { deps: d })).rejects.toThrow(JevContractError);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ stage: "detecting_person_duplicates", provider: "jev", cost_usd: 0.002 });
  });

  it("writes the row for a body that is not JSON, and never echoes it", async () => {
    const d = deps({ fetch: vi.fn(async () => new Response("quokka not json", { status: 200 })) });
    const err = await failure(askJev(PAIR, { deps: d }));
    expect(err).toBeInstanceOf(JevContractError);
    expect(err.message).not.toContain("quokka");
    expect(rows()).toHaveLength(1);
  });

  it("refuses a 4xx without retrying or echoing the body, after recording it", async () => {
    const d = deps({ fetch: vi.fn(async () => jsonResponse({ error: { message: "quokka Wren Halloway" } }, 400)) });
    const err = await failure(askJev(PAIR, { deps: d }));
    expect(err.message).toMatch(/400/);
    expect(err.message).not.toMatch(/quokka|Wren/);
    expect(d.fetch).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(1);
  });

  it("retries a 503, recording each attempt, and returns the answer", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ error: "busy" }, 503))
      .mockResolvedValueOnce(jsonResponse(GOOD_BODY));
    const answer = await askJev(PAIR, { deps: deps({ fetch: fetchMock }) });
    expect(answer?.choice).toBe("merge");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rows()).toHaveLength(2);
  });

  it("turns a network failure into a transient error with no body or key in it", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const err = await failure(askJev(PAIR, { deps: deps({ fetch: fetchMock }) }));
    expect(err.message).toMatch(/network error/);
    expect(err.message).not.toContain("test-jev-key");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  }, 10_000);
});

describe("timeouts", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives up on a stalled request after JEV_TIMEOUT_MS per attempt, aborting each with a fresh signal", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      return new Promise<Response>(() => {});
    });
    const outcome = failure(askJev(PAIR, { deps: deps({ fetch: fetchMock }) }));
    await vi.advanceTimersByTimeAsync(3 * JEV_TIMEOUT_MS + 5_000);
    const err = await outcome;
    expect(err).toBeInstanceOf(TransientLlmError);
    expect(err.message).toBe("jev timeout");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(signals).toHaveLength(3);
    expect(new Set(signals).size).toBe(3);
    expect(signals.every((s) => s.aborted)).toBe(true);
    // No HTTP response arrived, so no row: the vendor never answered.
    expect(recordLlmCall).not.toHaveBeenCalled();
  });

  it("maps an AbortError from the transport to a timeout", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    const outcome = failure(askJev(PAIR, { deps: deps({ fetch: fetchMock }) }));
    await vi.advanceTimersByTimeAsync(3 * JEV_TIMEOUT_MS + 5_000);
    expect((await outcome).message).toBe("jev timeout");
  });

  it("times out a body that stalls after the headers, still recording the attempt", async () => {
    vi.useFakeTimers();
    const stalled = () => {
      const res = new Response("{}", { status: 200 });
      vi.spyOn(res, "json").mockReturnValue(new Promise(() => {}));
      return res;
    };
    const fetchMock = vi.fn(async () => stalled());
    const outcome = failure(askJev(PAIR, { deps: deps({ fetch: fetchMock }) }));
    await vi.advanceTimersByTimeAsync(3 * JEV_TIMEOUT_MS + 5_000);
    expect((await outcome).message).toBe("jev timeout");
    expect(rows()).toHaveLength(3);
    expect(rows()[0]!.cost_usd).toBeNull();
  });

  it("retries a body that fails to read after the headers, still recording each attempt", async () => {
    vi.useFakeTimers();
    const reset = () => {
      const res = new Response("{}", { status: 200 });
      vi.spyOn(res, "json").mockRejectedValue(new TypeError("terminated: connection reset"));
      return res;
    };
    const fetchMock = vi.fn(async () => reset());
    const outcome = failure(askJev(PAIR, { deps: deps({ fetch: fetchMock }) }));
    await vi.advanceTimersByTimeAsync(3 * JEV_TIMEOUT_MS + 5_000);
    const err = await outcome;
    expect(err).not.toBeInstanceOf(JevContractError);
    expect(err.message).toBe("jev body read failed");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(rows()).toHaveLength(3);
  });

  it("still treats a body that is not JSON as a contract break, without retrying", async () => {
    const fetchMock = vi.fn(async () => new Response("not json", { status: 200 }));
    const err = await failure(askJev(PAIR, { deps: deps({ fetch: fetchMock }) }));
    expect(err).toBeInstanceOf(JevContractError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("clears the deadline after a prompt answer", async () => {
    vi.useFakeTimers();
    await askJev(PAIR, { deps: deps() });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("pricing", () => {
  it("pins the jev-1.13.0 price slot, empty until the vendor's terms exist (GOO-997)", () => {
    expect(Object.keys(JEV_PRICES)).toEqual([JEV_MODEL]);
    expect(JEV_PRICES[JEV_MODEL]).toBeNull();
  });

  it("computes per-call plus per-token cost", () => {
    expect(jevCostUsd({ usdPerCall: 0.001, inputPerMillion: 2, outputPerMillion: 10 }, 1_000, 500)).toBeCloseTo(
      0.001 + 0.002 + 0.005,
      12,
    );
  });

  it("prices a call only when the counts it needs are known", () => {
    const mixed = { usdPerCall: 0.001, inputPerMillion: 2, outputPerMillion: 10 };
    const flat = { usdPerCall: 0.001, inputPerMillion: 0, outputPerMillion: 0 };
    expect(jevCallCostUsd(mixed, 1_000, 500)).toBeCloseTo(0.008, 12);
    expect(jevCallCostUsd(mixed, null, null)).toBeNull();
    expect(jevCallCostUsd(mixed, 1_000, null)).toBeNull();
    expect(jevCallCostUsd({ ...mixed, outputPerMillion: 0 }, 1_000, null)).toBeCloseTo(0.003, 12);
    expect(jevCallCostUsd(flat, null, null)).toBe(0.001);
  });

  it("refuses to call an unpriced model: no fetch, so no unpriced row can exist", async () => {
    const d = deps({ prices: JEV_PRICES });
    await expect(askJev(PAIR, { deps: d })).rejects.toThrow(/no price/);
    expect(d.fetch).not.toHaveBeenCalled();
    expect(recordLlmCall).not.toHaveBeenCalled();
  });

  it("checks the price only when enabled: an off flag never errors", async () => {
    expect(await askJev(PAIR, { deps: deps({ env: () => ({}), prices: JEV_PRICES }) })).toBeNull();
  });
});
