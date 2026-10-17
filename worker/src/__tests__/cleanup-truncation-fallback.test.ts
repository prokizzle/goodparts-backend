// GOO-888 item 1. Cleanup on Bedrock runs Qwen3 Next, whose output stops at 8K tokens where
// the gateway ladder allowed 16K, so a long entry's cleaned transcript can be cut off even
// after the truncation ladder. The stage then falls back to the raw transcript, records that
// it did (no content), and the entry carries on.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  copyTranscriptToCleaned: vi.fn(async () => true),
}));
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));
vi.mock("../stages/persons-roster.ts", () => ({
  loadPersonsRoster: vi.fn(async () => []),
  personsRosterBlock: vi.fn(() => ""),
}));
vi.mock("../observability.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability.ts")>();
  return { ...actual, recordLlmCall: vi.fn(async () => {}) };
});
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import type { StageContext } from "../stages/types.ts";

/** A word nobody would say, so any leak of the transcript into a log or report is greppable. */
const MARKER = "zqxjvelloquent";
/** 150 spoken words a minute; 45 minutes is past the 40 the issue names. */
const WORDS_PER_MINUTE = 150;
const MINUTES = 45;

function syntheticTranscript(): string {
  const sentence = `so today I kept thinking about the ${MARKER} planner part and the way it`;
  const perSentence = sentence.split(" ").length;
  const count = Math.ceil((WORDS_PER_MINUTE * MINUTES) / perSentence);
  return Array.from({ length: count }, (_, i) => `${sentence} turned up again at minute ${i}.`).join(" ");
}

function truncated(): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: `So today I kept thinking about the ${MARKER}` }, finish_reason: "length" }],
      model: "qwen.qwen3-next-80b-a3b",
      usage: { prompt_tokens: 9000, completion_tokens: 8192, total_tokens: 17192 },
    }),
    { status: 200 },
  );
}

type Call = [string, RequestInit];

async function loadUnderBedrock() {
  vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIATEST");
  vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
  vi.resetModules();
  const { cleanupStage } = await import("../stages/cleanup.ts");
  const db = await import("../db.ts");
  const { captureError } = await import("../sentry.ts");
  return { cleanupStage, db, captureError };
}

function ctx(transcript: string, overrides: Partial<StageContext> = {}): StageContext {
  return { entryId: "e1", userId: "u1", transcript, cleanedTranscript: null, attempt: 3, ...overrides };
}

let warn: MockInstance<typeof console.warn>;
let log: MockInstance<typeof console.log>;

beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("cleanup truncation fallback (Bedrock, 45-minute synthetic transcript)", () => {
  it("climbs the ladder to Qwen3 Next's 8K cap, then keeps the raw transcript and does not fail", async () => {
    const transcript = syntheticTranscript();
    expect(transcript.split(" ").length).toBeGreaterThan(WORDS_PER_MINUTE * 40);
    const fetchMock = vi.fn(async () => truncated());
    vi.stubGlobal("fetch", fetchMock);
    const { cleanupStage, db } = await loadUnderBedrock();

    const c = ctx(transcript);
    await expect(cleanupStage.run(c)).resolves.toBeUndefined();

    const budgets = (fetchMock.mock.calls as unknown as Call[]).map(
      (call) => (JSON.parse(String(call[1].body)) as { max_tokens: number }).max_tokens,
    );
    expect(budgets).toEqual([4096, 8192]);
    // Downstream stages read ctx.cleanedTranscript ?? transcript; both are now the raw text.
    expect(c.cleanedTranscript).toBe(transcript);
    // The stored transcript is copied in SQL: ctx.transcript is the opened value, and an opened
    // value never reaches a plaintext column (decision 031; GOO-1120 review).
    expect(db.copyTranscriptToCleaned).toHaveBeenCalledWith("e1", 3);
    expect(db.updateEntryForGeneration).not.toHaveBeenCalled();
  });

  it("records the fallback as a structured warning and a Sentry warning, with no content", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => truncated()));
    const { cleanupStage, captureError } = await loadUnderBedrock();

    await cleanupStage.run(ctx(syntheticTranscript()));

    const lines = warn.mock.calls.map((args: unknown[]) => args.map(String).join(" "));
    const line = lines.find((l: string) => l.includes("cleanup truncated"));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({
      severity: "WARNING",
      stage: "cleaning",
      entry_id: "e1",
      model: "qwen.qwen3-next-80b-a3b",
    });

    expect(captureError).toHaveBeenCalledTimes(1);
    const [err, tags, level] = vi.mocked(captureError).mock.calls[0]!;
    expect(level).toBe("warning");
    expect(tags).toMatchObject({ stage: "cleaning", model: "qwen.qwen3-next-80b-a3b" });

    const everything = [
      ...warn.mock.calls.flat().map(String),
      ...log.mock.calls.flat().map(String),
      String((err as Error).message),
      JSON.stringify(tags),
    ].join("\n");
    expect(everything).not.toContain(MARKER);
  });

  it("any other failure still fails the stage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: "bad" }), {
            status: 400,
            headers: { "x-amzn-errortype": "ValidationException:http://x" },
          }),
      ),
    );
    const { cleanupStage, db, captureError } = await loadUnderBedrock();
    const c = ctx("a short synthetic entry");
    await expect(cleanupStage.run(c)).rejects.toThrow("Bedrock chat 400: ValidationException");
    expect(c.cleanedTranscript).toBeNull();
    expect(db.updateEntryForGeneration).not.toHaveBeenCalled();
    expect(captureError).not.toHaveBeenCalled();
  });
});
