import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  epoch: 1,
  latest: [{ id: "y", transcript: "a take", cleaned_transcript: null }] as unknown[],
  steps: [] as string[],
  contexts: [] as unknown[],
  loads: [] as string[],
  rosterTaints: false,
  taintSeen: [] as boolean[],
}));

vi.mock("../db.ts", () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    if (text.includes("content_epoch")) return [{ content_epoch: h.epoch }];
    if (text.includes("from public.entries")) return h.latest;
    if (text.includes("from public.parts")) return [{ id: "p1", user_id: "u", name: "Critic", role_category: "MANAGER", description: null, frequency: 1 }];
    if (text.includes("from public.persons")) return [{ id: "q1", name: "Sam", kind: "person", relationship: null, frequency: 1 }];
    return [];
  }),
  handOffMessage: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
}));
vi.mock("../withdrawalGate.ts", () => ({ collectionGate: vi.fn(async () => "proceed") }));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));
vi.mock("../resynthesisOwed.ts", () => ({ parkResynthesis: vi.fn(async () => "parked") }));
vi.mock("../names/echo.ts", () => ({
  loadPartEchoSources: vi.fn(async () => {
    h.loads.push("echoes");
    return [{ openedName: "Guard", openedAliases: [], storedName: "Guard", storedAliases: [] }];
  }),
}));
vi.mock("../stages/parts-roster.ts", () => ({
  loadPartsRoster: vi.fn(async () => {
    h.loads.push("roster");
    // As the opener marks the run's scope when the roster opened a value its plaintext lacks.
    if (h.rosterTaints) (await import("../sealing/taint.ts")).markTainted();
    return [];
  }),
  partsRosterBlock: vi.fn(() => null),
}));
vi.mock("../stages/rederive-part-profile.ts", () => ({
  loadRederiveParts: vi.fn(async (_u: string, ids: string[]) => ids.map((id) => ({ id }))),
  rederivePartProfile: vi.fn(async (_p: unknown, _r: unknown, ctx: unknown) => {
    h.steps.push("rederive");
    h.taintSeen.push((await import("../sealing/taint.ts")).isTainted());
    h.contexts.push(ctx);
    return true;
  }),
}));
vi.mock("../stages/summarize-parts.ts", () => ({
  summarizeOnePart: vi.fn(async () => {
    h.steps.push("part");
    return true;
  }),
}));
vi.mock("../stages/summarize-persons.ts", () => ({
  summarizePersons: vi.fn(async (): Promise<string[]> => {
    h.steps.push("persons");
    return [];
  }),
}));
vi.mock("../stages/forecast.ts", () => ({
  forecastStage: { name: "forecasting", run: vi.fn(async () => void h.steps.push("forecast")) },
}));
vi.mock("../stages/synthesize-memory.ts", () => ({
  synthesizeMemoryStage: { name: "synthesizing", run: vi.fn(async () => void h.steps.push("memory")) },
}));

import { config } from "../config.ts";
import { handOffMessage, userExists, type ResynthesisMessage } from "../db.ts";
import { parkResynthesis } from "../resynthesisOwed.ts";
import {
  RESYNTHESIS_POISON_RESENDS,
  RESYNTHESIS_STEP_RETRIES,
  STEP_RETRY_MAX_DELAY_SECONDS,
  handlePoisonResynthesis,
  processResynthesis,
  stepRetryDelaySeconds,
} from "../resynthesis.ts";
import { captureError } from "../sentry.ts";
import {
  ContentEpochMovedError,
  EPOCH_ABORT_MAX_DELAY_SECONDS,
  EPOCH_ABORT_REPORT_AT,
  epochAbortDelaySeconds,
} from "../stages/entry-alive-fence.ts";
import { forecastStage } from "../stages/forecast.ts";
import { loadRederiveParts, rederivePartProfile } from "../stages/rederive-part-profile.ts";
import { summarizeOnePart } from "../stages/summarize-parts.ts";
import { summarizePersons } from "../stages/summarize-persons.ts";
import { synthesizeMemoryStage } from "../stages/synthesize-memory.ts";
import { collectionGate } from "../withdrawalGate.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const P1 = "11111111-1111-1111-1111-111111111111";
const P2 = "33333333-3333-3333-3333-333333333333";
const Q1 = "22222222-2222-2222-2222-222222222222";

const message = (over: Partial<ResynthesisMessage> = {}): ResynthesisMessage => ({
  msgId: 7,
  readCt: 1,
  userId: USER,
  partIds: [P1],
  personIds: [Q1],
  epoch: 1,
  epochAborts: 0,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  h.epoch = 1;
  h.latest = [{ id: "y", transcript: "a take", cleaned_transcript: null }];
  h.steps = [];
  h.contexts = [];
  h.loads = [];
  h.rosterTaints = false;
  h.taintSeen = [];
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("processResynthesis (GOO-1040)", () => {
  it("rebuilds descriptions, part and person summaries, the forecast and the memory, in that order", async () => {
    expect(await processResynthesis(message())).toBe("done");
    expect(h.steps).toEqual(["rederive", "part", "persons", "forecast", "memory"]);
  });

  it("is one taint scope: the shared roster taints the rebuild, and the next run starts clean (GOO-1146 B2)", async () => {
    h.rosterTaints = true;
    await processResynthesis(message());
    h.rosterTaints = false;
    await processResynthesis(message());
    expect(h.taintSeen).toEqual([true, false]);
  });

  it("hands the rederive the parts the roster could show, read around the roster (GOO-1146)", async () => {
    await processResynthesis(message());
    // Before and after the roster's own read: a value changed between the two is in the second.
    expect(h.loads).toEqual(["echoes", "roster", "echoes"]);
    expect(vi.mocked(rederivePartProfile).mock.calls[0]![4]).toEqual([
      { openedName: "Guard", openedAliases: [], storedName: "Guard", storedAliases: [] },
      { openedName: "Guard", openedAliases: [], storedName: "Guard", storedAliases: [] },
    ]);
  });

  it("fences every step on the account and the epoch it read, with no triggering entry to anchor on", async () => {
    h.epoch = 5;
    await processResynthesis(message());
    expect(h.contexts[0]).toMatchObject({ userId: USER, accountScoped: true, contentEpoch: { userId: USER, value: 5 } });
    const forecastCtx = vi.mocked(forecastStage.run).mock.calls[0]![0];
    expect(forecastCtx).toMatchObject({ entryId: "y", accountScoped: true, contentEpoch: { value: 5 } });
    expect(vi.mocked(synthesizeMemoryStage.run).mock.calls[0]![0]).toBe(forecastCtx);
  });

  it("re-reads the latest take after the rebuild: a delete begun on it meanwhile never reaches the memory model", async () => {
    // The rebuild is minutes of model calls. begin_entry_delete on the newest take does not move
    // the epoch, so only a fresh read (filtered on deleting_at) keeps it out of LATEST ENTRY.
    vi.mocked(summarizePersons).mockImplementationOnce(async () => {
      h.steps.push("persons");
      h.latest = [{ id: "x", transcript: "an older take", cleaned_transcript: null }];
      return [];
    });
    expect(await processResynthesis(message())).toBe("done");
    expect(vi.mocked(forecastStage.run).mock.calls[0]![0]).toMatchObject({ entryId: "x", transcript: "an older take" });
    expect(vi.mocked(synthesizeMemoryStage.run).mock.calls[0]![0]).toMatchObject({ entryId: "x" });
  });

  it("passes over a crisis take for LATEST: the memory stage writes nothing for one, and the rebuild would retire unrun", async () => {
    h.latest = [
      { id: "c", transcript: "I want to die", cleaned_transcript: null, summary: null },
      { id: "x", transcript: "an older take", cleaned_transcript: null, summary: "a walk" },
    ];
    expect(await processResynthesis(message())).toBe("done");
    expect(vi.mocked(synthesizeMemoryStage.run).mock.calls[0]![0]).toMatchObject({ entryId: "x", transcript: "an older take" });
  });

  it("passes over a take whose stored summary carries the crisis signal", async () => {
    h.latest = [
      { id: "c", transcript: "a take", cleaned_transcript: null, summary: "they said they want to die" },
      { id: "x", transcript: "an older take", cleaned_transcript: null, summary: "a walk" },
    ];
    await processResynthesis(message());
    expect(vi.mocked(synthesizeMemoryStage.run).mock.calls[0]![0]).toMatchObject({ entryId: "x" });
  });

  it("with only crisis takes left keeps the newest, and the memory stage decides", async () => {
    h.latest = [{ id: "c", transcript: "I want to die", cleaned_transcript: null, summary: null }];
    await processResynthesis(message());
    expect(vi.mocked(synthesizeMemoryStage.run).mock.calls[0]![0]).toMatchObject({ entryId: "c" });
  });

  it("skips the forecast and the memory when the only take left came under a delete during the rebuild", async () => {
    vi.mocked(summarizePersons).mockImplementationOnce(async () => {
      h.steps.push("persons");
      h.latest = [];
      return [];
    });
    expect(await processResynthesis(message())).toBe("done");
    expect(h.steps).toEqual(["rederive", "part", "persons"]);
  });

  it("with no take left rebuilds the summaries but no forecast or memory", async () => {
    h.latest = [];
    expect(await processResynthesis(message())).toBe("done");
    expect(h.steps).toEqual(["rederive", "part", "persons"]);
  });

  it("a failing step is reported, the next one still runs, and the failed part is re-sent", async () => {
    vi.mocked(summarizeOnePart).mockRejectedValueOnce(new Error("model down"));
    expect(await processResynthesis(message())).toBe("resent");
    expect(h.steps).toEqual(["rederive", "persons", "forecast", "memory"]);
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ flow: "resynthesis", stage: "summarizing_parts" }));
  });

  it("a moved epoch stops the run and re-sends the same ids with one more abort, retired atomically", async () => {
    vi.mocked(summarizePersons).mockRejectedValueOnce(new ContentEpochMovedError(USER, 1, 2));
    expect(await processResynthesis(message())).toBe("resent");
    expect(h.steps).toEqual(["rederive", "part"]);
    expect(handOffMessage).toHaveBeenCalledWith(
      config.queues.resynthesis,
      7,
      { user_id: USER, part_ids: [P1], person_ids: [Q1], epoch: 1, epoch_aborts: 1 },
      epochAbortDelaySeconds(0),
    );
    expect(captureError).not.toHaveBeenCalled();
  });

  it("never retires the rebuild on a moved epoch: it is re-sent later each time, up to the cap", async () => {
    // Nothing else re-derives a cleared description, triggers or beliefs, so dropping it would
    // leave them empty for good.
    vi.mocked(forecastStage.run).mockRejectedValueOnce(new ContentEpochMovedError(USER, 1, 2));
    expect(await processResynthesis(message({ epochAborts: 12 }))).toBe("resent");
    expect(handOffMessage).toHaveBeenCalledWith(
      config.queues.resynthesis,
      7,
      { user_id: USER, part_ids: [P1], person_ids: [Q1], epoch: 1, epoch_aborts: 13 },
      EPOCH_ABORT_MAX_DELAY_SECONDS,
    );
    expect(captureError).not.toHaveBeenCalled();
  });

  it("reports a chain once, at warning level, when it reaches EPOCH_ABORT_REPORT_AT", async () => {
    vi.mocked(forecastStage.run).mockRejectedValueOnce(new ContentEpochMovedError(USER, 1, 2));
    expect(await processResynthesis(message({ epochAborts: EPOCH_ABORT_REPORT_AT - 1 }))).toBe("resent");
    expect(captureError).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ flow: "resynthesis" }), "warning");
  });

  it("keeps the message when the re-send fails", async () => {
    vi.mocked(forecastStage.run).mockRejectedValueOnce(new ContentEpochMovedError(USER, 1, 2));
    vi.mocked(handOffMessage).mockRejectedValueOnce(new Error("pgmq down"));
    expect(await processResynthesis(message())).toBe("retry");
  });

  it("drops the run for a withdrawn account, and leaves it on an unknown gate", async () => {
    vi.mocked(collectionGate).mockResolvedValueOnce("stop" as never);
    expect(await processResynthesis(message())).toBe("parked");
    vi.mocked(collectionGate).mockResolvedValueOnce("unknown" as never);
    expect(await processResynthesis(message())).toBe("retry");
    expect(h.steps).toEqual([]);
  });

  // GOO-1048: retired with its ids owed, in one transaction, so a reinstatement re-sends it.
  it("owes a withdrawal-dropped run's parts and persons to the account, retiring it", async () => {
    vi.mocked(collectionGate).mockResolvedValueOnce("stop" as never);
    const m = message();
    expect(await processResynthesis(m)).toBe("parked");
    expect(parkResynthesis).toHaveBeenCalledWith(m.msgId, USER, m.partIds, m.personIds);
    expect(captureError).not.toHaveBeenCalled();
  });

  it("leaves a dropped run for redelivery when its ids could not be owed", async () => {
    vi.mocked(collectionGate).mockResolvedValueOnce("stop" as never);
    vi.mocked(parkResynthesis).mockRejectedValueOnce(new Error("db down"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await processResynthesis(message())).toBe("retry");
    expect(h.steps).toEqual([]);
  });

  it("asks the part summary to throw on an unusable reply, so a cleared summary is re-sent", async () => {
    await processResynthesis(message());
    expect(vi.mocked(summarizeOnePart).mock.calls[0]![3]).toEqual({ requireSummary: true });
  });

  it("answers gone for a deleted account, retry for a failed lookup, malformed for no user", async () => {
    vi.mocked(userExists).mockResolvedValueOnce(false);
    expect(await processResynthesis(message())).toBe("gone");
    vi.mocked(userExists).mockRejectedValueOnce(new Error("db"));
    expect(await processResynthesis(message())).toBe("retry");
    expect(await processResynthesis(message({ userId: "" }))).toBe("malformed");
    expect(h.steps).toEqual([]);
  });

  it("carries the poison re-send count through an epoch re-send", async () => {
    vi.mocked(forecastStage.run).mockRejectedValueOnce(new ContentEpochMovedError(USER, 1, 2));
    expect(await processResynthesis(message({ poisonResends: 1 }))).toBe("resent");
    expect(vi.mocked(handOffMessage).mock.calls[0]![2]).toMatchObject({ poison_resends: 1, epoch_aborts: 1 });
  });
});

describe("handlePoisonResynthesis (GOO-1040)", () => {
  // A delivery that never finished its steps (a redeploy, a crash, a lost lease, a lookup that
  // answered retry) raises read_ct like a failure does. Retiring at the read_ct ceiling dropped the
  // only rebuild of a cleared description, triggers and beliefs, silently.
  it("re-sends a fresh copy, later, instead of dropping the only rebuild", async () => {
    expect(await handlePoisonResynthesis(message({ readCt: config.maxAttempts + 1 }))).toBe("resent");
    expect(handOffMessage).toHaveBeenCalledWith(
      config.queues.resynthesis,
      7,
      { user_id: USER, part_ids: [P1], person_ids: [Q1], epoch: 1, poison_resends: 1 },
      EPOCH_ABORT_MAX_DELAY_SECONDS,
    );
    expect(h.steps).toEqual([]);
    expect(captureError).not.toHaveBeenCalled();
  });

  it("gives up only after RESYNTHESIS_POISON_RESENDS fresh copies, and reports what stays cleared", async () => {
    const m = message({ readCt: config.maxAttempts + 1, poisonResends: RESYNTHESIS_POISON_RESENDS });
    expect(await handlePoisonResynthesis(m)).toBe("abandoned");
    expect(handOffMessage).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "resynthesisPoison", userId: USER, partIds: P1, personIds: Q1 }),
      "warning",
    );
  });

  it("keeps the message when the fresh copy cannot be sent", async () => {
    vi.mocked(handOffMessage).mockRejectedValueOnce(new Error("pgmq down"));
    expect(await handlePoisonResynthesis(message({ readCt: config.maxAttempts + 1 }))).toBe("retry");
  });
});

describe("a step failure re-sends what it left unbuilt (GOO-1040)", () => {
  // Nothing else re-derives a cleared description, triggers or beliefs, so a transient model error
  // on one part must neither cost the other parts their rebuild nor retire the message as done.
  const resentPayload = () => vi.mocked(handOffMessage).mock.calls[0]![2];

  it("one part's model error costs no other part, and only that part is re-sent", async () => {
    vi.mocked(rederivePartProfile).mockRejectedValueOnce(new Error("model down"));
    expect(await processResynthesis(message({ partIds: [P1, P2] }))).toBe("resent");
    // P1 threw before its push; P2 was still re-derived, and every later step ran.
    expect(h.steps).toEqual(["rederive", "part", "persons", "forecast", "memory"]);
    expect(handOffMessage).toHaveBeenCalledWith(
      config.queues.resynthesis,
      7,
      { user_id: USER, part_ids: [P1], person_ids: [], epoch: 1, step_retries: 1 },
      stepRetryDelaySeconds(0),
    );
  });

  it("a failed load re-sends every id the step was given", async () => {
    vi.mocked(loadRederiveParts).mockRejectedValueOnce(new Error("db blip"));
    expect(await processResynthesis(message({ partIds: [P1, P2] }))).toBe("resent");
    expect(resentPayload()).toMatchObject({ part_ids: [P1, P2], person_ids: [], step_retries: 1 });
  });

  it("asks summarizePersons for a usable summary, as it asks summarizeOnePart", async () => {
    await processResynthesis(message());
    expect(vi.mocked(summarizePersons).mock.calls[0]![3]).toEqual({ requireSummary: true });
    expect(vi.mocked(summarizeOnePart).mock.calls[0]![3]).toEqual({ requireSummary: true });
  });

  it("re-sends the persons summarizePersons could not summarize", async () => {
    vi.mocked(summarizePersons).mockImplementationOnce(async () => {
      h.steps.push("persons");
      return [Q1];
    });
    expect(await processResynthesis(message())).toBe("resent");
    expect(resentPayload()).toMatchObject({ part_ids: [], person_ids: [Q1], step_retries: 1 });
  });

  it("a failed memory step re-sends the run with no ids, so the memory is synthesized again", async () => {
    vi.mocked(synthesizeMemoryStage.run).mockRejectedValueOnce(new Error("unusable reply"));
    expect(await processResynthesis(message())).toBe("resent");
    expect(resentPayload()).toMatchObject({ part_ids: [], person_ids: [], step_retries: 1 });
  });

  it("backs off per retry and carries the count", async () => {
    vi.mocked(forecastStage.run).mockRejectedValueOnce(new Error("timeout"));
    expect(await processResynthesis(message({ stepRetries: 1 }))).toBe("resent");
    expect(vi.mocked(handOffMessage).mock.calls[0]![3]).toBe(stepRetryDelaySeconds(1));
    expect(resentPayload()).toMatchObject({ step_retries: 2 });
  });

  it("holds each step re-send at least the epoch-abort cap, so the budget outlasts a provider outage of an hour", () => {
    // A model-provider 5xx or timeout fails every part at once; the epoch-abort ramp (30 s
    // doubling) spent three re-sends in about 3.5 minutes and lost what delete_entry cleared.
    const delays = Array.from({ length: RESYNTHESIS_STEP_RETRIES }, (_, n) => stepRetryDelaySeconds(n));
    for (const d of delays) expect(d).toBeGreaterThanOrEqual(EPOCH_ABORT_MAX_DELAY_SECONDS);
    expect(delays.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3600);
    for (let n = 1; n < delays.length; n++) expect(delays[n]).toBeGreaterThanOrEqual(delays[n - 1]!);
    expect(stepRetryDelaySeconds(50)).toBe(STEP_RETRY_MAX_DELAY_SECONDS);
  });

  it("gives up after RESYNTHESIS_STEP_RETRIES and reports what stays unbuilt", async () => {
    vi.mocked(rederivePartProfile).mockRejectedValueOnce(new Error("model down"));
    expect(await processResynthesis(message({ stepRetries: RESYNTHESIS_STEP_RETRIES }))).toBe("done");
    expect(handOffMessage).not.toHaveBeenCalled();
    expect(captureError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ flow: "resynthesisStepAbandoned", userId: USER, partIds: P1, personIds: "" }),
      "warning",
    );
  });

  it("an epoch re-send keeps the step retry count", async () => {
    vi.mocked(forecastStage.run).mockRejectedValueOnce(new ContentEpochMovedError(USER, 1, 2));
    expect(await processResynthesis(message({ stepRetries: 2 }))).toBe("resent");
    expect(resentPayload()).toMatchObject({ part_ids: [P1], person_ids: [Q1], step_retries: 2, epoch_aborts: 1 });
  });

  it("a clean run is still done", async () => {
    expect(await processResynthesis(message({ stepRetries: 2 }))).toBe("done");
    expect(handOffMessage).not.toHaveBeenCalled();
  });
});
