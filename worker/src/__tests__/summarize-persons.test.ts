import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";

// summarize-persons.ts imports sql from db.ts and chat from llm.ts; the test file also
// imports pipeline.ts below, which pulls in every stage module (and THEIR db.ts /
// storage.ts / assemblyai.ts / sentry.ts imports) — mock shape copied verbatim from
// post-enrichment-concurrency.test.ts, which solves the same "ESM named-import
// validation needs every binding" problem for the same import graph.
vi.mock("../db.ts", () => ({
  sql: vi.fn(),
  claimJob: vi.fn(async () => ({ attempt: 1, ownerId: "u1" })),
  getEntryAudio: vi.fn(async () => null),
  getEntry: vi.fn(async () => null),
  completeJob: vi.fn(async () => true),
  enqueue: vi.fn(async () => {}),
  chargeTrialOnce: vi.fn(async () => true),
  updateEntry: vi.fn(async () => {}),
  updateEntryForGeneration: vi.fn(async () => true),
  userExists: vi.fn(async () => true),
  setJobStage: vi.fn(async () => {}),
  failEntryAndJob: vi.fn(async () => true),
  handOffMessage: vi.fn(async () => true),
  StaleGenerationError: class StaleGenerationError extends Error {},
}));
vi.mock("../storage.ts", () => ({
  openAudioStream: vi.fn(async () => ({ body: new ReadableStream<Uint8Array>(), contentLength: 1 })),
  deleteAudio: vi.fn(async () => {}),
}));
vi.mock("../assemblyai.ts", () => ({ submitTranscription: vi.fn(async () => "t_1") }));
vi.mock("../sentry.ts", () => ({
  captureError: vi.fn(),
  initSentry: vi.fn(),
  flushSentry: vi.fn(async () => {}),
}));
// Only `chat` needs to be controllable per test; extractJsonObject/embed/toVectorLiteral
// stay real (importOriginal) so parsePersonSummary's own parsing is exercised for real
// rather than re-implemented in the mock.
vi.mock("../llm.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../llm.ts")>();
  return { ...actual, chat: vi.fn() };
});

import { buildSummaryPrompt, buildSummarySystem, parsePersonSummary, summarizePersonsStage } from "../stages/summarize-persons.ts";
import { ENTRY_STAGES, POST_ENRICHMENT_STAGES } from "../pipeline.ts";
import { failEntryAndJob, sql } from "../db.ts";
import { chat } from "../llm.ts";
import { captureError } from "../sentry.ts";
import type { StageContext } from "../stages/types.ts";
import { DeleteBegunError } from "../stages/entry-alive-fence.ts";

beforeEach(() => vi.clearAllMocks());

describe("parsePersonSummary", () => {
  it("extracts the summary string", () => {
    expect(parsePersonSummary('{"summary":"They are a steady presence."}')).toBe(
      "They are a steady presence.",
    );
  });

  it("trims whitespace", () => {
    expect(parsePersonSummary('{"summary":"  padded  "}')).toBe("padded");
  });

  it("returns empty string when summary is missing", () => {
    expect(parsePersonSummary("{}")).toBe("");
  });

  it("coerces a non-string summary", () => {
    expect(parsePersonSummary('{"summary":42}')).toBe("42");
  });

  it("handles fenced JSON", () => {
    expect(parsePersonSummary('```json\n{"summary":"fenced"}\n```')).toBe("fenced");
  });

  it("returns empty string on malformed output instead of throwing", () => {
    // Before this change extractJsonObject's throw propagated out of the stage. The
    // stage sat in ENTRY_STAGES (terminal on failure), so one malformed LLM response
    // marked the whole entry failed and discarded the cleanup+analyze+detect spend.
    // Its sibling parsePartSummary already catches; this pins the parity.
    expect(parsePersonSummary("no json here at all")).toBe("");
    expect(parsePersonSummary('{"summary": unbalanced')).toBe("");
  });
});

describe("buildSummaryPrompt", () => {
  it("renders persons, relationship, count, and numbered mentions with parts", () => {
    const prompt = buildSummaryPrompt({
      subjectName: "Mom",
      kind: "person",
      relationship: "mother",
      frequency: 3,
      mentions: [
        { context: "She called about dinner.", triggeredParts: ["The Pleaser", "The Critic"] },
        { context: "We argued.", triggeredParts: [] },
      ],
    });
    expect(prompt).toContain("SUBJECT: Mom");
    expect(prompt).toContain("RELATIONSHIP: mother");
    expect(prompt).toContain("MENTION COUNT: 3");
    expect(prompt).toContain('1. "She called about dinner." [parts: The Pleaser, The Critic]');
    expect(prompt).toContain('2. "We argued."');
    expect(prompt).not.toContain("2. \"We argued.\" [parts:");
  });

  it("falls back to 'unspecified' for a missing or blank relationship", () => {
    expect(
      buildSummaryPrompt({ subjectName: "X", kind: "person", relationship: null, frequency: 1, mentions: [] }),
    ).toContain("RELATIONSHIP: unspecified");
    expect(
      buildSummaryPrompt({ subjectName: "X", kind: "person", relationship: "   ", frequency: 1, mentions: [] }),
    ).toContain("RELATIONSHIP: unspecified");
  });
});

describe("kind-aware register (GOO-459)", () => {
  it("pets and places carry a KIND line instead of a person-only RELATIONSHIP line", () => {
    const pet = buildSummaryPrompt({ subjectName: "Rex", kind: "pet", relationship: null, frequency: 2, mentions: [] });
    expect(pet).toContain("KIND: pet");
    expect(pet).not.toContain("RELATIONSHIP:");
    const place = buildSummaryPrompt({ subjectName: "The lake house", kind: "place", relationship: null, frequency: 1, mentions: [] });
    expect(place).toContain("KIND: place");
  });

  it("situations carry the KIND line too — never the person RELATIONSHIP register (GOO-461)", () => {
    const situation = buildSummaryPrompt({ subjectName: "The standup", kind: "situation", relationship: null, frequency: 3, mentions: [] });
    expect(situation).toContain("KIND: situation");
    expect(situation).not.toContain("RELATIONSHIP:");
  });

  it("system prompt register follows kind; unknown kinds read as person", () => {
    expect(buildSummarySystem("person")).toContain("person's role in the user's inner world");
    expect(buildSummarySystem("pet")).toContain("animal companion");
    expect(buildSummarySystem("place")).toContain("what this\nplace holds for the user");
    expect(buildSummarySystem("situation")).toContain("recurring situation");
    expect(buildSummarySystem("mystery")).toContain("person's role");
  });

  it("every kind's system prompt keeps the voice block and the JSON contract", () => {
    for (const kind of ["person", "pet", "place", "situation"]) {
      const system = buildSummarySystem(kind);
      expect(system).toContain('as "you"');
      expect(system).toContain("Return ONLY JSON");
    }
  });
});

describe("stage placement", () => {
  it("summarize-persons is post-enrichment, not entry-fatal", () => {
    // Identity, not name equality: after the rename below, no ENTRY_STAGES stage is
    // named "summarizing_persons" either, so a name-based check on ENTRY_STAGES would
    // pass vacuously. The object itself must not be in that array.
    expect(ENTRY_STAGES).not.toContain(summarizePersonsStage);
    expect(POST_ENRICHMENT_STAGES).toContain(summarizePersonsStage);
  });

  it("embed stays first in post-enrichment (task 3 depends on it)", () => {
    expect(POST_ENRICHMENT_STAGES[0]?.name).toBe("embedding");
  });
});

describe("summarizePersonsStage.run — one person's chat() rejecting (I1)", () => {
  // 4 persons at mapWithConcurrency's fanout of 4 (see the stage's run()) means all 4
  // workers start together — exactly the shape the bug report describes: one rejects,
  // the other three are still mid-await when that rejection would otherwise propagate.
  const PERSONS = [
    { id: "p-alice", name: "Alice", relationship: null, frequency: 2 },
    { id: "p-bob", name: "Bob", relationship: null, frequency: 1 },
    { id: "p-carol", name: "Carol", relationship: null, frequency: 3 },
    { id: "p-dave", name: "Dave", relationship: null, frequency: 1 },
  ];
  const MENTIONS: Record<string, { context: string; triggered_parts: string[] }[]> = {
    "p-alice": [{ context: "Alice helped me cook dinner.", triggered_parts: [] }],
    "p-bob": [{ context: "Bob was late again.", triggered_parts: [] }],
    "p-carol": [{ context: "Carol called to check in.", triggered_parts: [] }],
    "p-dave": [{ context: "Dave lent me his car.", triggered_parts: [] }],
  };
  const CTX: StageContext = { entryId: "e1", userId: "u1", transcript: "t", cleanedTranscript: null };

  /** Route the stage's three query shapes to fixture data; record writes for assertions.
   *  Cast through `Mock` rather than `vi.mocked(sql)`: postgres.js's `Sql` type is a
   *  deeply overloaded callable (tagged template + `.begin`/`.unsafe`/`.array`/…), and
   *  matching a mock implementation against its full overload set blows TypeScript's
   *  instantiation depth (TS2589) — the runtime value is a plain `vi.fn()` either way
   *  (see the `../db.ts` mock factory above). */
  function installSqlMock(writes: { personId: string; summary: string }[]) {
    (sql as unknown as Mock).mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("");
      if (text.includes("name_aliases")) return [];
      if (text.includes("distinct p.id")) {
        return PERSONS; // the stage's own "who was mentioned in this entry" query
      }
      if (text.includes("ep.context, ep.triggered_parts")) {
        return MENTIONS[values[0] as string] ?? []; // per-person mention lookup
      }
      if (text.includes("update public.persons set summary")) {
        writes.push({ summary: values[0] as string, personId: values[1] as string });
        return [];
      }
      throw new Error(`unexpected sql call in test: ${text}`);
    }));
  }

  it("resolves, writes the other three persons' summaries, and reports the failing one instead of orphaning workers", async () => {
    const writes: { personId: string; summary: string }[] = [];
    installSqlMock(writes);
    vi.mocked(chat).mockImplementation(async (opts) => {
      if (opts.user.startsWith("SUBJECT: Bob")) {
        throw new Error("gateway boom");
      }
      const name = opts.user.match(/^SUBJECT: (\S+)/)?.[1] ?? "?";
      return JSON.stringify({ summary: `${name} shows up as a steady presence.` });
    });

    // A real, unfixed mapWithConcurrency call here would let Bob's rejection propagate
    // out of run() while Alice/Carol/Dave's calls are still in flight, unawaited — catch
    // any escaping rejection at the process level as a second, independent signal
    // alongside the direct resolves/rejects assertion below.
    let escaped: unknown = "not called";
    const onUnhandledRejection = (reason: unknown) => {
      escaped = reason;
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      await expect(summarizePersonsStage.run(CTX)).resolves.toBeUndefined();
      // Give any straggling promise a turn to settle (and, in the unfixed code, to
      // surface as an unhandled rejection) before asserting nothing escaped.
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
    expect(escaped).toBe("not called");

    const writtenIds = writes.map((w) => w.personId).sort();
    expect(writtenIds).toEqual(["p-alice", "p-carol", "p-dave"]);
    expect(writes.some((w) => w.personId === "p-bob")).toBe(false);

    expect(vi.mocked(captureError)).toHaveBeenCalledTimes(1);
    const [reportedErr, tags] = vi.mocked(captureError).mock.calls[0]!;
    expect((reportedErr as Error).message).toBe("gateway boom");
    expect(tags).toMatchObject({
      flow: "postEnrichment",
      stage: "summarizing_persons",
      personId: "p-bob",
      entryId: "e1",
      userId: "u1",
    });
  });
  // GOO-1040 (Copilot, PR #967): the model gate's refusal is not one person's failure. Degrading it
  // to PERSON_FAILED let the stage carry on and reported a refusal as a stage failure.
  it("rethrows a begun delete from one person's chat() instead of degrading it", async () => {
    const writes: { personId: string; summary: string }[] = [];
    installSqlMock(writes);
    vi.mocked(chat).mockImplementation(async (opts) => {
      if (opts.user.startsWith("SUBJECT: Bob")) throw new DeleteBegunError("u1", 0);
      const name = opts.user.match(/^SUBJECT: (\S+)/)?.[1] ?? "?";
      return JSON.stringify({ summary: `${name} shows up as a steady presence.` });
    });
    await expect(summarizePersonsStage.run(CTX)).rejects.toBeInstanceOf(DeleteBegunError);
    expect(writes).toEqual([]);
    expect(vi.mocked(captureError)).not.toHaveBeenCalled();
  });
});

describe("the roster load is fatal, not per-person (review catch on #482)", () => {
  const CTX2: StageContext = { entryId: "e1", userId: "u1", transcript: "t", cleanedTranscript: null };

  it("rejects the stage when corrections cannot be read, instead of summarizing without them", async () => {
    // withPartsRoster fails closed on purpose: unavailable corrections must not look like
    // no corrections. Loading it inside summarizeOnePerson's guard undid that -- the guard
    // is for transient per-person failures, and it would log the database error and then
    // summarize every remaining person as though the user had never corrected anything.
    (sql as unknown as Mock).mockImplementation((async (strings: TemplateStringsArray) => {
      const text = strings.join("");
      if (text.includes("from public.parts where user_id")) throw new Error("roster offline");
      if (text.includes("distinct p.id")) return [{ id: "p1", name: "Alice", kind: "person", relationship: null, frequency: 1 }];
      return [];
    }));

    await expect(summarizePersonsStage.run(CTX2)).rejects.toThrow("roster offline");
    // Nothing was summarized on the way out, and the failure was not swallowed into Sentry
    // as a per-person warning -- it belongs at the stage boundary.
    expect(vi.mocked(chat)).not.toHaveBeenCalled();
    expect(vi.mocked(captureError)).not.toHaveBeenCalled();
  });

  it("reads the roster once for the whole stage, not once per person", async () => {
    const rosterReads: string[] = [];
    (sql as unknown as Mock).mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("");
      if (text.includes("from public.parts where user_id")) {
        rosterReads.push(String(values[1] ?? values[0]));
        return [];
      }
      if (text.includes("distinct p.id")) {
        return [
          { id: "p1", name: "Alice", kind: "person", relationship: null, frequency: 1 },
          { id: "p2", name: "Bob", kind: "person", relationship: null, frequency: 1 },
          { id: "p3", name: "Carol", kind: "person", relationship: null, frequency: 1 },
        ];
      }
      if (text.includes("ep.context, ep.triggered_parts")) return [{ context: "They called.", triggered_parts: [] }];
      return [];
    }));
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "steady" }));

    await summarizePersonsStage.run(CTX2);

    expect(rosterReads).toHaveLength(1);
  });
});

describe("summarizePersons — the fenced writes (GOO-1040)", () => {
  const PEOPLE = ["Alice", "Bob", "Carol", "Dave"].map((name, i) => ({
    id: `p${i}`,
    name,
    kind: "person",
    relationship: null,
    frequency: 1,
  }));

  /** A fenced run: every write goes through sql.begin, the account lock and the epoch re-read. */
  function installFencedSql(epochNow: () => number) {
    const calls = { begins: 0, locks: 0, writes: [] as string[] };
    (sql as unknown as Mock).mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("");
      if (text.includes("lock_account_for_write")) {
        calls.locks++;
        return [];
      }
      if (text.includes("content_epoch")) return [{ content_epoch: epochNow() }];
      if (text.includes("from public.entries where id")) return [{ "?column?": 1 }];
      if (text.includes("ep.context, ep.triggered_parts")) return [{ context: "They called.", triggered_parts: [] }];
      if (text.includes("update public.persons set summary")) {
        calls.writes.push(values[1] as string);
        return [];
      }
      return [];
    }));
    (sql as unknown as { begin: unknown }).begin = vi.fn(async (fn: (tx: unknown) => unknown) => {
      calls.begins++;
      return fn(sql);
    });
    return calls;
  }

  const FENCE = { entryId: "e1", userId: "u1", contentEpoch: { userId: "u1", value: 1 } };

  it("writes every person's summary in one transaction: one account lock, one epoch check", async () => {
    const calls = installFencedSql(() => 1);
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "steady" }));
    const { summarizePersons } = await import("../stages/summarize-persons.ts");

    await summarizePersons(PEOPLE, null, FENCE);

    expect(calls.writes.sort()).toEqual(["p0", "p1", "p2", "p3"]);
    // Not one pooled transaction per person, each queued on the same account lock.
    expect(calls.begins).toBe(1);
    expect(calls.locks).toBe(1);
  });

  it("writes nothing at all once the epoch moved, and rethrows the abort", async () => {
    const calls = installFencedSql(() => 2);
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "steady" }));
    const { summarizePersons } = await import("../stages/summarize-persons.ts");
    const { ContentEpochMovedError } = await import("../stages/entry-alive-fence.ts");

    await expect(summarizePersons(PEOPLE, null, FENCE)).rejects.toBeInstanceOf(ContentEpochMovedError);
    expect(calls.writes).toEqual([]);
    expect(vi.mocked(captureError)).not.toHaveBeenCalled();
  });
});

describe("summarizePersons — requireSummary for the resynthesis (GOO-1040)", () => {
  const PEOPLE = [
    { id: "p-alice", name: "Alice", kind: "person", relationship: null, frequency: 1 },
    { id: "p-bob", name: "Bob", kind: "person", relationship: null, frequency: 1 },
  ];
  const FENCE = { entryId: "", userId: "u1", contentEpoch: { userId: "u1", value: 1 }, accountScoped: true };

  function installSql(mentionsFor: (personId: string) => { context: string; triggered_parts: string[] }[]) {
    const writes: string[] = [];
    (sql as unknown as Mock).mockImplementation((async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join("");
      if (text.includes("content_epoch")) return [{ content_epoch: 1 }];
      if (text.includes("ep.context, ep.triggered_parts")) return mentionsFor(values[0] as string);
      if (text.includes("update public.persons set summary")) {
        writes.push(values[1] as string);
        return [];
      }
      return [];
    }));
    (sql as unknown as { begin: unknown }).begin = vi.fn(async (fn: (tx: unknown) => unknown) => fn(sql));
    return writes;
  }

  it("returns a person with mentions but an unusable reply as failed, so the cleared summary is re-sent", async () => {
    const writes = installSql(() => [{ context: "They called.", triggered_parts: [] }]);
    vi.mocked(chat).mockImplementation(async (opts) =>
      opts.user.startsWith("SUBJECT: Bob") ? "not json at all" : JSON.stringify({ summary: "steady" }),
    );
    const { summarizePersons } = await import("../stages/summarize-persons.ts");

    expect(await summarizePersons(PEOPLE, null, FENCE, { requireSummary: true })).toEqual(["p-bob"]);
    expect(writes).toEqual(["p-alice"]);
  });

  it("treats an empty summary as unusable too", async () => {
    installSql(() => [{ context: "They called.", triggered_parts: [] }]);
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "" }));
    const { summarizePersons } = await import("../stages/summarize-persons.ts");

    expect((await summarizePersons(PEOPLE, null, FENCE, { requireSummary: true })).sort()).toEqual(["p-alice", "p-bob"]);
  });

  it("a person with no surviving mention has nothing to rebuild and is not failed", async () => {
    installSql((id) => (id === "p-alice" ? [{ context: "They called.", triggered_parts: [] }] : []));
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "steady" }));
    const { summarizePersons } = await import("../stages/summarize-persons.ts");

    expect(await summarizePersons(PEOPLE, null, FENCE, { requireSummary: true })).toEqual([]);
  });

  it("without the option an unusable reply stays best-effort, as in post-enrichment", async () => {
    installSql(() => [{ context: "They called.", triggered_parts: [] }]);
    vi.mocked(chat).mockResolvedValue("not json at all");
    const { summarizePersons } = await import("../stages/summarize-persons.ts");

    expect(await summarizePersons(PEOPLE, null, FENCE)).toEqual([]);
  });
});
