import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: (raw: string) => JSON.parse(raw) }));
vi.mock("../retrieval.ts", () => ({ retrieveSimilarEntries: vi.fn(async () => []) }));

import { sql } from "../db.ts";
import { chat } from "../llm.ts";
import { retrieveSimilarEntries } from "../retrieval.ts";
import {
  buildReflectUser,
  echoLine,
  mentionsUnlistedPart,
  parseReflection,
  reflectEntryStage,
  reflectionParts,
  SYSTEM,
  type ReflectPart,
} from "../stages/reflect-entry.ts";
import { depthReflectionInstruction } from "../stages/depthGate.ts";
import type { StageContext } from "../stages/types.ts";

// GOO-763: the entry's own IFS reflection, separate from analyze's neutral summary. The rules the
// eval (worker/evals/reflect-entry.eval.yaml) showed the prompt cannot hold on its own live here,
// in code: the depth gate, exiled parts withheld without consent, and no reflection at all for a
// crisis entry or one with no parts to speak about.

const protector: ReflectPart = {
  name: "The Joker", roleCategory: "PROTECTOR", stance: "observing",
  description: "Makes jokes so no one notices", quote: "I kept making jokes",
};
const exile: ReflectPart = {
  name: "The Kid at the Edge", roleCategory: "EXILE", stance: "observing",
  description: "An old loneliness", quote: "the kid at the edge of the table",
};
const EFFECTIVE = new Date("2026-09-20T10:00:00Z");
const VALID = "It sounds like the Joker keeps things light for you. Maybe it helps you feel included. What is the Joker trying to do for you at dinners like that?";

describe("reflectionParts", () => {
  it("withholds exiled parts unless the mode is exile-forward", () => {
    expect(reflectionParts([protector, exile], "self_led")).toEqual([protector]);
    expect(reflectionParts([protector, exile], "blended")).toEqual([protector]);
    expect(reflectionParts([protector, exile], "exile_forward")).toEqual([protector, exile]);
  });
});

describe("buildReflectUser", () => {
  it("gives the model the entry, the parts, the echoes and the mode", () => {
    const user = buildReflectUser({ text: "ENTRY", parts: [protector], echoLines: ["2026-08-30: LINE"], verdict: "blended" });
    expect(user).toContain("ENTRY (the user's own words):\nENTRY");
    expect(user).toContain(JSON.stringify([protector]));
    expect(user).toContain("2026-08-30: LINE");
    expect(user).toContain(`REFLECTION MODE:\n${depthReflectionInstruction("blended")}`);
  });

  it("says none when nothing echoes", () => {
    expect(buildReflectUser({ text: "E", parts: [protector], echoLines: [], verdict: "self_led" }))
      .toContain("(neutral summaries, retrieved by meaning):\nnone");
  });
});

// The eval's residual slip (GOO-763): with an exile withheld, the model sometimes speaks of the
// feeling beneath the protector as a part anyway ("a part of you that still feels like that kid").
describe("mentionsUnlistedPart", () => {
  const listed = ["The Joker"];
  it("flags a part of you that no listed part names", () => {
    expect(mentionsUnlistedPart("It sounds like the Joker steps in to shield a part of you that still feels like that kid on the edge. What does it hope to get for you?", listed)).toBe(true);
    expect(mentionsUnlistedPart("Maybe it protects another part of yourself. What is it trying to do for you?", listed)).toBe(true);
    expect(mentionsUnlistedPart("Maybe it's trying to protect a part that still feels unseen. What is it trying to do for you?", listed)).toBe(true);
    expect(mentionsUnlistedPart("It sounds like the Joker, a part that makes jokes, steps in. What is it trying to do for you?", listed)).toBe(false);
  });
  // Copilot on #626: the user's own quoted words are theirs, as parseReflection already treats them.
  it("ignores a part of you inside quotation marks, which are the user's own words", () => {
    expect(mentionsUnlistedPart('You wrote "a part of you that felt unseen" about it. What is the Joker trying to do for you?', listed)).toBe(false);
    expect(mentionsUnlistedPart("You wrote “a part of me that felt unseen” about it. What is the Joker trying to do for you?", listed)).toBe(false);
  });

  it("lets a sentence that names the listed part through", () => {
    expect(mentionsUnlistedPart("It sounds like a part of you, the Joker, steps in with jokes. What is it trying to do for you?", listed)).toBe(false);
    expect(mentionsUnlistedPart("It sounds like the Joker keeps things light. What does it hope to get for you?", listed)).toBe(false);
  });
});

// Copilot/GOO-620 convergence: an echo shows the date the entry was written, and no date at all for
// an undated import, never its import time (decision 017).
describe("echoLine", () => {
  // retrieveSimilarEntries returns the written date under created_at: a take's created_at, an
  // import's occurred_at, null for an undated import (GOO-620).
  const row = { id: "e", summary: "You hosted the reunion.", themes: null };
  it("dates an echo by when it was written", () => {
    expect(echoLine({ ...row, created_at: "2026-08-30T10:00:00Z" })).toBe("2026-08-30: You hosted the reunion.");
    expect(echoLine({ ...row, created_at: new Date("2026-08-30T10:00:00Z") })).toBe("2026-08-30: You hosted the reunion.");
  });
  it("gives no date for an undated import rather than its import time", () => {
    expect(echoLine({ ...row, created_at: null })).toBe("You hosted the reunion.");
  });
  it("skips a row with no summary", () => {
    expect(echoLine({ ...row, summary: null, created_at: "2026-08-30" })).toBeNull();
  });
});

describe("parseReflection", () => {
  it("keeps a well-formed reflection", () => {
    expect(parseReflection(JSON.stringify({ reflection: `  ${VALID}  ` }))).toBe(VALID);
  });

  // Seer on #626: the model may quote the user's own question back to them.
  it("keeps a reflection that quotes the user's own question", () => {
    const quoted = 'It sounds like a part of you keeps asking "why do they keep me?" Maybe it wants reassurance. What does it hope to get for you?';
    expect(parseReflection(JSON.stringify({ reflection: quoted }))).toBe(quoted);
    const curly = "Maybe the part asking “am I enough?” is working hard. What is it trying to do for you?";
    expect(parseReflection(JSON.stringify({ reflection: curly }))).toBe(curly);
  });

  it.each([
    ["not JSON", "prose"],
    ["no reflection field", JSON.stringify({ summary: VALID })],
    ["empty", JSON.stringify({ reflection: "   " })],
    ["no question", JSON.stringify({ reflection: "It sounds like the Joker helps. Maybe." })],
    ["two questions", JSON.stringify({ reflection: "Does it help? What does it want?" })],
    ["question not last", JSON.stringify({ reflection: "What does it want? It sounds like it helps." })],
    ["too long", JSON.stringify({ reflection: `${"a".repeat(1300)}?` })],
  ])("drops output that is %s", (_why, raw) => {
    expect(parseReflection(raw)).toBeNull();
  });
});

describe("reflectEntryStage", () => {
  const writes: unknown[][] = [];
  let partRows: (ReflectPart & { consent?: string | null })[] = [];
  let owner = "user-1";
  let writtenAt: Date | null = EFFECTIVE;
  let newerAttempt = false;
  const order: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    writes.length = 0;
    partRows = [];
    owner = "user-1";
    writtenAt = EFFECTIVE;
    newerAttempt = false;
    order.length = 0;
    (sql as unknown as Mock).mockImplementation((strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("?");
      // loadEntry: one row per part, or one all-null part row for an entry with none.
      if (text.includes("from public.entries e")) {
        const head = { owner, written_at: writtenAt };
        return Promise.resolve(partRows.length ? partRows.map((row) => ({ ...head, ...row })) : [{ ...head, name: null }]);
      }
      if (text.includes("lock_account_for_write")) order.push(`lock:${String(values[0])}`);
      if (text.includes("from public.pipeline_jobs")) {
        order.push(`fence:${String(values[1])}`);
        return Promise.resolve(newerAttempt ? [{ "?column?": 1 }] : []);
      }
      if (text.includes("update public.entries")) {
        order.push("write");
        writes.push(values);
      }
      return Promise.resolve([]);
    });
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ reflection: VALID }));
  });

  const ctx = (over: Partial<StageContext> = {}): StageContext => ({
    entryId: "entry-1",
    userId: "user-1",
    transcript: "At dinner I kept making jokes.",
    cleanedTranscript: "At dinner I kept making jokes.",
    ...over,
  });
  const written = () => writes.at(-1)?.[0];

  it("writes a reflection for an entry with a part to speak about", async () => {
    partRows = [protector];
    await reflectEntryStage.run(ctx());
    expect(chat).toHaveBeenCalledTimes(1);
    expect(vi.mocked(chat).mock.calls[0][0]).toMatchObject({ system: SYSTEM, json: true });
    expect(written()).toBe(VALID);
  });

  it("writes none, and asks nothing, for a crisis entry", async () => {
    partRows = [protector];
    await reflectEntryStage.run(ctx({ transcript: "I want to kill myself", cleanedTranscript: "I want to kill myself" }));
    expect(chat).not.toHaveBeenCalled();
    expect(written()).toBeNull();
  });

  it("writes none for an entry with no parts", async () => {
    await reflectEntryStage.run(ctx());
    expect(chat).not.toHaveBeenCalled();
    expect(written()).toBeNull();
  });

  it("writes none when the only part is exiled and consent does not allow going deeper", async () => {
    partRows = [{ ...exile, consent: "not_yet" }];
    await reflectEntryStage.run(ctx({ cleanedTranscript: "I want to go deeper into that lonely feeling" }));
    expect(chat).not.toHaveBeenCalled();
    expect(written()).toBeNull();
  });

  it("shows the exiled part when consent is granted and the entry asks to go deeper", async () => {
    partRows = [protector, { ...exile, consent: "granted" }];
    await reflectEntryStage.run(ctx({ cleanedTranscript: "I want to go deeper into that lonely feeling" }));
    const { user } = vi.mocked(chat).mock.calls[0][0] as { user: string };
    expect(user).toContain("The Kid at the Edge");
    expect(user).toContain(depthReflectionInstruction("exile_forward"));
    // Consent is the gate's input, never the model's.
    expect(user).not.toContain("granted");
  });

  it("keeps the exiled part out of the prompt without consent", async () => {
    partRows = [protector, { ...exile, consent: null }];
    await reflectEntryStage.run(ctx({ cleanedTranscript: "I want to go deeper into that lonely feeling" }));
    const { user } = vi.mocked(chat).mock.calls[0][0] as { user: string };
    expect(user).not.toContain("The Kid at the Edge");
    expect(user).toContain(depthReflectionInstruction("self_led"));
  });

  // The guard runs only where the slip matters: an EXILE part was withheld for lack of consent.
  it("drops a reflection that speaks of an unlisted part when an exile was withheld", async () => {
    partRows = [protector, { ...exile, consent: null }];
    vi.mocked(chat).mockResolvedValue(JSON.stringify({
      reflection: "It sounds like the Joker steps in to shield a part of you that still feels unseen. What does the Joker hope to get for you?",
    }));
    await reflectEntryStage.run(ctx());
    expect(written()).toBeNull();
  });

  it("keeps a clean reflection when an exile was withheld", async () => {
    partRows = [protector, { ...exile, consent: null }];
    await reflectEntryStage.run(ctx());
    expect(written()).toBe(VALID);
  });

  it("leaves 'another part of you' alone when nothing was withheld", async () => {
    const hider = { ...protector, name: "The Hider", roleCategory: "FIREFIGHTER" };
    partRows = [protector, hider];
    const both = "It sounds like the Joker pushes while another part of you wants rest. What is each trying to do for you?";
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ reflection: both }));
    await reflectEntryStage.run(ctx());
    expect(written()).toBe(both);
  });

  it("clears the reflection when the model's output is unusable", async () => {
    partRows = [protector];
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ reflection: "Does it help? What does it want?" }));
    await reflectEntryStage.run(ctx());
    expect(written()).toBeNull();
  });

  it("links earlier entries retrieved by meaning, never this one", async () => {
    partRows = [protector];
    vi.mocked(retrieveSimilarEntries).mockResolvedValue([
      { id: "old", summary: "You hosted the reunion.", themes: null, created_at: "2026-08-30T10:00:00Z" },
    ]);
    await reflectEntryStage.run(ctx({ embedding: [0.1, 0.2] }));
    // Earlier by effective date (an imported page dates by occurred_at), so a later entry is never
    // offered as an EARLIER one (Copilot on #626).
    expect(retrieveSimilarEntries).toHaveBeenCalledWith("user-1", [0.1, 0.2], ["entry-1"], 3, EFFECTIVE);
    const { user } = vi.mocked(chat).mock.calls[0][0] as { user: string };
    expect(user).toContain("2026-08-30: You hosted the reunion.");
  });

  // Copilot on #626: an exile_forward verdict needs ANY granted part, but each exile is shown only
  // under its OWN consent. A second exile the user has not consented to stays out.
  it("shows an exile only under its own consent, even in an exile-forward reflection", async () => {
    const other = { ...exile, name: "The Frozen One", description: "Another hurt", quote: "frozen" };
    partRows = [protector, { ...exile, consent: "granted" }, { ...other, consent: null }];
    await reflectEntryStage.run(ctx({ cleanedTranscript: "I want to go deeper into that lonely feeling" }));
    const { user } = vi.mocked(chat).mock.calls[0][0] as { user: string };
    expect(user).toContain(depthReflectionInstruction("exile_forward"));
    expect(user).toContain("The Kid at the Edge");
    expect(user).not.toContain("The Frozen One");
  });

  // Copilot on #626: a claim can re-own the entry after the run started. Owner and parts come from one
  // statement, so the echoes are read under the owner the parts were loaded for.
  it("reads echoes under the entry's current owner, not the run's snapshot", async () => {
    partRows = [protector];
    owner = "user-2";
    await reflectEntryStage.run(ctx({ embedding: [0.1] }));
    const loads = (sql as unknown as Mock).mock.calls.filter(([strings]) => strings.join("?").includes("from public.entries e"));
    expect(loads).toHaveLength(1);
    expect(retrieveSimilarEntries).toHaveBeenCalledWith("user-2", [0.1], ["entry-1"], 3, EFFECTIVE);
    expect(written()).toBe(VALID);
  });

  // Copilot and Sentry on #626: an undated import has no written date, so nothing is "earlier" than it.
  it("offers no echoes for an undated import, and still reflects", async () => {
    partRows = [protector];
    writtenAt = null;
    await reflectEntryStage.run(ctx({ embedding: [0.1] }));
    expect(retrieveSimilarEntries).not.toHaveBeenCalled();
    expect(written()).toBe(VALID);
  });

  it("clears the reflection for an entry that has no parts", async () => {
    await reflectEntryStage.run(ctx());
    expect(chat).not.toHaveBeenCalled();
    expect(written()).toBeNull();
  });

  it("does nothing for an entry that no longer exists", async () => {
    partRows = [protector];
    (sql as unknown as Mock).mockImplementation((strings: TemplateStringsArray) =>
      Promise.resolve(strings.join("?").includes("update public.entries") ? (writes.push(["noop"]), []) : []));
    await reflectEntryStage.run(ctx());
    expect(chat).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  // Sentry on #626: the guard protects consent. An exile the user HAS consented to, left out only
  // because this entry's mode is self-led, is not a consent risk, so a reflection is not dropped.
  it("keeps a reflection when the only withheld exile is one the user consented to", async () => {
    partRows = [protector, { ...exile, consent: "granted" }];
    vi.mocked(chat).mockResolvedValue(JSON.stringify({
      reflection: "It sounds like the Joker steps in to shield a part of you that still feels unseen. What does the Joker hope to get for you?",
    }));
    await reflectEntryStage.run(ctx());
    expect(written()).toContain("shield a part of you");
  });

  it("writes to the entry whoever owns it now, under its account lock, unfenced with no generation", async () => {
    partRows = [protector];
    owner = "user-2";
    await reflectEntryStage.run(ctx());
    expect(order).toEqual(["lock:user-2", "write"]);
    expect(writes.at(-1)).toEqual([VALID, "entry-1"]);
  });

  // Copilot on #626: a reanalysis can advance the job while this call runs; the newer run's clear
  // must not be overwritten by this stale one. The fence is its own statement AFTER the account
  // lock, so it sees an attempt that committed while the lock was waited on; inside the UPDATE's
  // WHERE it read the UPDATE's older snapshot.
  it("asks the generation fence after the account lock, then writes", async () => {
    partRows = [protector];
    await reflectEntryStage.run(ctx({ deliveryGeneration: 4 }));
    expect(order).toEqual(["lock:user-1", "fence:4", "write"]);
    expect(writes.at(-1)).toEqual([VALID, "entry-1"]);
  });

  it("writes nothing once a newer generation holds the job", async () => {
    partRows = [protector];
    newerAttempt = true;
    await reflectEntryStage.run(ctx({ deliveryGeneration: 4 }));
    expect(chat).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
  });
});
