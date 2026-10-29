import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The suggest-parts post-enrichment stage (GOO-785), with the database doubled at the tag and the
 * model stubbed. What it must hold:
 *   * it runs only for a suggest-only import, and a redelivery that finds its ledger row makes no
 *     model call and writes nothing;
 *   * every path it controls settles the entry in the ledger (suggested, empty, unparseable,
 *     crisis, skipped, failed), so the batch leaves 'pending', and a 'failed' row is the one a
 *     later delivery replaces;
 *   * no path creates a part, and an unparseable answer writes no suggestion either. The one
 *     parts write links a later entry to a suggestion the user already confirmed;
 *   * the writes go under the owner writeUnderEntryOwner re-read, fenced on the delivery's
 *     generation.
 */

interface Call {
  text: string;
  values: unknown[];
}

const h = vi.hoisted(() => {
  const state = {
    calls: [] as { text: string; values: unknown[] }[],
    /** The owner writeUnderEntryOwner hands the write, when a test moves the entry. */
    owner: null as string | null,
    /** True while writeUnderEntryOwner's write runs: the account lock is held. */
    inLock: false,
    respond: (_text: string, _values: unknown[]): unknown[] => [],
  };
  function tag(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> {
    // `sql(identifier)` is a fragment, not a query: hand it back to the template it goes into.
    if (!Array.isArray(strings)) return strings as unknown as Promise<unknown[]>;
    const text = strings.join("?").replace(/\s+/g, " ").trim();
    state.calls.push({ text, values });
    return Promise.resolve(state.respond(text, values));
  }
  return { state, tag };
});

vi.mock("../db.ts", () => ({ sql: h.tag }));
vi.mock("../llm.ts", () => ({ chat: vi.fn() }));
vi.mock("../stages/entry-owner-lock.ts", () => ({
  writeUnderEntryOwner: vi.fn(
    async (_entryId: string, guessed: string, _attempt: number | undefined, write: (tx: unknown, owner: string) => Promise<void>) => {
      h.state.inLock = true;
      try {
        await write(h.tag, h.state.owner ?? guessed);
      } finally {
        h.state.inLock = false;
      }
    },
  ),
}));

import { chat } from "../llm.ts";
import { writeUnderEntryOwner } from "../stages/entry-owner-lock.ts";
import { runSuggestParts, SUGGEST_PARTS_STAGE_NAME, suggestPartsStage } from "../stages/suggest-parts.ts";
import { nameBlindIndex } from "../crypto/blind-index.ts";
import { openText, sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";
import { EXTRACTOR_VERSION } from "../part-suggestions/types.ts";
import type { StageContext } from "../stages/types.ts";

const RUN = "r-1";
const IMPORT = "i-1";

interface World {
  batch: boolean;
  sourceKind: string;
  run: { settled: boolean; dismissed: boolean } | null;
  /** The ledger row appears between the pre-check and the locked write (a concurrent delivery). */
  settledUnderLock: boolean;
  newerGeneration: boolean;
  parts: { id: string; canonical_name: string; name: string; name_aliases: string[] }[];
  suggestion: Record<string, unknown> | null;
}

let world: World;

function respond(text: string): unknown[] {
  // GOO-1120: the key versions preloaded before the account lock (sealing/preload.ts).
  if (text.includes("select distinct key_version from")) return [{ key_version: 1 }];
  if (text.includes("from public.entries e join public.entry_imports i")) {
    return world.batch ? [{ import_id: IMPORT, source_kind: world.sourceKind, entry_count: 3 }] : [];
  }
  if (text.includes("from public.part_suggestion_runs r where r.import_id")) {
    return world.run ? [world.run] : [];
  }
  if (text.includes("from public.pipeline_jobs")) return world.newerGeneration ? [{ "?column?": 1 }] : [];
  if (text.startsWith("insert into public.part_suggestion_runs")) return [];
  if (text.includes("select id, dismissed_at is not null as dismissed from public.part_suggestion_runs")) {
    return [{ id: RUN, dismissed: world.run?.dismissed ?? false }];
  }
  if (text.includes("from public.part_suggestion_run_entries where run_id")) {
    return world.settledUnderLock || world.run?.settled ? [{ "?column?": 1 }] : [];
  }
  if (text.includes("from public.parts where user_id")) return world.parts;
  if (text.includes("from public.part_suggestions where run_id")) return world.suggestion ? [world.suggestion] : [];
  return [];
}

function ctx(over: Partial<StageContext> = {}): StageContext {
  return {
    entryId: "e-1",
    userId: "u-1",
    transcript: "The critic would not let me rest that whole spring, and deadlines made it worse.",
    cleanedTranscript: null,
    importSourceKind: "journal_export",
    deliveryGeneration: 2,
    ...over,
  };
}

const calls = (): Call[] => h.state.calls;
const writes = (): Call[] => calls().filter((c) => /^(insert|update|delete)\b/i.test(c.text));
const ledger = (): Call[] => writes().filter((c) => c.text.startsWith("insert into public.part_suggestion_run_entries"));
const suggestionWrites = (): Call[] =>
  writes().filter((c) => /^(insert into|update) public\.part_suggestions\b/.test(c.text));

function outcomeOf(call: Call | undefined): unknown {
  return call?.values[call.values.length - 1];
}

function answer(suggestions: unknown[]): string {
  return JSON.stringify({ suggestions });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.state.calls.length = 0;
  h.state.owner = null;
  h.state.respond = respond;
  world = {
    batch: true,
    sourceKind: "journal_export",
    run: null,
    settledUnderLock: false,
    newerGeneration: false,
    parts: [],
    suggestion: null,
  };
  vi.mocked(chat).mockReset();
});

describe("which entries it runs for", () => {
  it("is a post-enrichment stage with its own name", () => {
    expect(suggestPartsStage.name).toBe(SUGGEST_PARTS_STAGE_NAME);
    expect(SUGGEST_PARTS_STAGE_NAME).toBe("suggesting_parts");
  });

  it("does nothing at all for an entry that is not from a suggest-only import", async () => {
    for (const kind of [undefined, null, "text", "chatgpt", "file"]) {
      await suggestPartsStage.run(ctx({ importSourceKind: kind }));
    }
    expect(calls()).toEqual([]);
    expect(chat).not.toHaveBeenCalled();
  });

  it("does nothing when the entry has no import batch any more", async () => {
    world.batch = false;
    await suggestPartsStage.run(ctx());
    expect(chat).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("trusts the batch's own class over the context's", async () => {
    world.sourceKind = "text";
    await suggestPartsStage.run(ctx());
    expect(chat).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("a redelivery whose entry is already settled makes no model call and writes nothing", async () => {
    world.run = { settled: true, dismissed: false };
    await suggestPartsStage.run(ctx());
    expect(chat).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });
});

describe("every path it controls settles the entry", () => {
  it("a dismissed batch settles the entry as skipped without a model call", async () => {
    world.run = { settled: false, dismissed: true };
    await suggestPartsStage.run(ctx());
    expect(chat).not.toHaveBeenCalled();
    expect(ledger()).toHaveLength(1);
    expect(outcomeOf(ledger()[0])).toBe("skipped");
    expect(suggestionWrites()).toEqual([]);
  });

  it("a crisis entry is settled as crisis without a model call", async () => {
    await suggestPartsStage.run(ctx({ transcript: "I want to die" }));
    expect(chat).not.toHaveBeenCalled();
    expect(outcomeOf(ledger()[0])).toBe("crisis");
    expect(suggestionWrites()).toEqual([]);
  });

  it("a model failure is settled as failed, not unparseable, and not thrown", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(chat).mockRejectedValue(new Error("gateway 503"));
    await expect(suggestPartsStage.run(ctx())).resolves.toBeUndefined();
    expect(outcomeOf(ledger()[0])).toBe("failed");
    expect(suggestionWrites()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("suggest-parts"),
      expect.objectContaining({ code: "part_suggestions_model_failed", entryId: "e-1" }),
    );
    warn.mockRestore();
  });

  it("an unparseable answer writes no suggestion, no part and no link, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(chat).mockResolvedValue("Sorry, I cannot help with that.");
    await suggestPartsStage.run(ctx());
    expect(outcomeOf(ledger()[0])).toBe("unparseable");
    expect(suggestionWrites()).toEqual([]);
    expect(calls().some((c) => /reconcile_part|public\.parts\b.*insert|insert into public\.(parts|entry_parts)\b/.test(c.text))).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("suggest-parts"),
      expect.objectContaining({ code: "part_suggestions_unparseable", reason: "no_json", importId: IMPORT }),
    );
    warn.mockRestore();
  });

  it("a readable answer with nothing in it is settled as empty", async () => {
    vi.mocked(chat).mockResolvedValue(answer([]));
    await suggestPartsStage.run(ctx());
    expect(outcomeOf(ledger()[0])).toBe("empty");
    expect(suggestionWrites()).toEqual([]);
  });
});

describe("writing suggestions", () => {
  const critic = { name: "The Critic", roleCategory: "MANAGER", description: "keeps you working", triggers: ["deadlines"],
    beliefs: ["rest is lazy"], quote: "would not let me rest", confidence: 0.8 };
  const dreamer = { name: "The Dreamer", roleCategory: "EXILE", confidence: 0.7 };

  it("asks the model with its own prompt and the user's part names", async () => {
    world.parts = [{ id: "p-1", canonical_name: "the_planner", name: "The Planner", name_aliases: [] }];
    vi.mocked(chat).mockResolvedValue(answer([]));
    await suggestPartsStage.run(ctx({ cleanedTranscript: "cleaned page" }));
    const opts = vi.mocked(chat).mock.calls[0]?.[0];
    expect(opts?.system).toContain('"suggestions"');
    expect(opts?.user).toContain("- The Planner");
    expect(opts?.user).toContain("JOURNAL ENTRY:\ncleaned page");
    expect(opts?.json).toBe(true);
  });

  it("creates the run with the batch's class and the extractor version, under the owner", async () => {
    h.state.owner = "u-owner";
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    const run = writes().find((c) => c.text.startsWith("insert into public.part_suggestion_runs"));
    expect(run?.values).toEqual(["u-owner", "journal_export", IMPORT, 3, EXTRACTOR_VERSION]);
    expect(run?.text).toContain("on conflict (import_id) do nothing");
  });

  it("inserts one suggestion per new name and settles the entry as suggested, all under the owner", async () => {
    h.state.owner = "u-owner";
    world.parts = [{ id: "p-org", canonical_name: "planner", name: "Planner", name_aliases: ["The Dreamer"] }];
    vi.mocked(chat).mockResolvedValue(answer([critic, dreamer]));
    await suggestPartsStage.run(ctx());

    expect(writeUnderEntryOwner).toHaveBeenCalledWith("e-1", "u-1", undefined, expect.any(Function), undefined);
    const inserts = suggestionWrites();
    expect(inserts).toHaveLength(2);
    expect(inserts.every((c) => c.text.startsWith("insert into public.part_suggestions"))).toBe(true);
    const [first, second] = inserts;
    // user_id, run_id, source_kind, name, canonical_name, role, description, triggers, beliefs,
    // evidence, evidence_entry_ids, confidence, existing_part_id
    expect(first?.values).toEqual([
      "u-owner", RUN, "journal_export", "The Critic", "the_critic", "MANAGER", "keeps you working",
      ["deadlines"], ["rest is lazy"], JSON.stringify([{ entry_id: "e-1", quote: "would not let me rest" }]), ["e-1"],
      0.8, null,
    ]);
    // The Dreamer is an alias of the user's Planner: "adds to", not a new part.
    expect(second?.values[3]).toBe("The Dreamer");
    expect(second?.values[12]).toBe("p-org");
    expect(ledger()[0]?.values).toEqual([RUN, "e-1", "u-owner", "suggested"]);
    // The parts the model saw and the parts matched against are both read under the owner.
    const partsRead = calls().filter((c) => c.text.includes("from public.parts where user_id"));
    expect(partsRead.at(-1)?.values[0]).toBe("u-owner");
  });

  it("merges into the batch's open suggestion of the same name instead of inserting", async () => {
    world.suggestion = {
      id: "s-1", status: "open", name: "The Critic", canonical_name: "the_critic", role_category: "MANAGER",
      description: "keeps you working", triggers: ["praise"], beliefs: [], confidence: 0.9,
      evidence: [{ entry_id: "e-0", quote: "earlier" }], existing_part_id: null,
    };
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    const [update] = suggestionWrites();
    expect(update?.text.startsWith("update public.part_suggestions")).toBe(true);
    expect(update?.values).toEqual([
      "MANAGER", "keeps you working", ["praise", "deadlines"], ["rest is lazy"],
      JSON.stringify([{ entry_id: "e-0", quote: "earlier" }, { entry_id: "e-1", quote: "would not let me rest" }]),
      ["e-0", "e-1"], 0.9, null, "s-1", "u-1",
    ]);
  });

  it("leaves a suggestion the user already confirmed or dismissed alone", async () => {
    world.suggestion = {
      id: "s-1", status: "dismissed", name: "The Critic", canonical_name: "the_critic", role_category: "MANAGER",
      description: null, triggers: [], beliefs: [], confidence: 0.9, evidence: [{ entry_id: "e-0", quote: null }],
      existing_part_id: null,
    };
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    expect(suggestionWrites()).toEqual([]);
    expect(outcomeOf(ledger()[0])).toBe("suggested");
  });

  it("a batch dismissed while the model was answering takes nothing, and settles as skipped", async () => {
    vi.mocked(chat).mockImplementation(async () => {
      world.run = { settled: false, dismissed: true };
      return answer([critic]);
    });
    await suggestPartsStage.run(ctx());
    expect(suggestionWrites()).toEqual([]);
    expect(outcomeOf(ledger()[0])).toBe("skipped");
  });

  it("a batch dismissed while an empty answer came back keeps the empty outcome", async () => {
    vi.mocked(chat).mockImplementation(async () => {
      world.run = { settled: false, dismissed: true };
      return answer([]);
    });
    await suggestPartsStage.run(ctx());
    expect(outcomeOf(ledger()[0])).toBe("empty");
  });

  it("reads a stored row with no quote and a part with no alias list", async () => {
    world.parts = [{ id: "p-1", canonical_name: "the_planner", name: "The Planner", name_aliases: null as never }];
    world.suggestion = {
      id: "s-1", status: "open", name: "The Critic", canonical_name: "the_critic", role_category: "MANAGER",
      description: null, triggers: [], beliefs: [], confidence: "0.7",
      evidence: [{ entry_id: "e-0" }], existing_part_id: null,
    };
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    const [update] = suggestionWrites();
    expect(update?.values[4]).toBe(
      JSON.stringify([{ entry_id: "e-0", quote: null }, { entry_id: "e-1", quote: "would not let me rest" }]),
    );
    expect(update?.values[5]).toEqual(["e-0", "e-1"]);
    expect(update?.values[6]).toBe(0.8);
  });

  it("a batch deleted under the lock (the import undone) takes no ledger row", async () => {
    h.state.respond = (text) =>
      text.includes("select id, dismissed_at is not null as dismissed from public.part_suggestion_runs") ? [] : respond(text);
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    expect(ledger()).toEqual([]);
    expect(suggestionWrites()).toEqual([]);
  });

  it("a model failure that is not an Error is still settled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(chat).mockRejectedValue("socket hang up");
    await suggestPartsStage.run(ctx());
    expect(outcomeOf(ledger()[0])).toBe("failed");
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: "socket hang up" }));
    warn.mockRestore();
  });

  it("a delivery superseded by a reanalysis writes nothing", async () => {
    world.newerGeneration = true;
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    expect(writes()).toEqual([]);
    const fence = calls().find((c) => c.text.includes("from public.pipeline_jobs"));
    expect(fence?.values).toEqual(["e-1", 2]);
  });

  it("a legacy delivery with no generation writes unfenced", async () => {
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx({ deliveryGeneration: undefined }));
    expect(calls().some((c) => c.text.includes("from public.pipeline_jobs"))).toBe(false);
    expect(suggestionWrites()).toHaveLength(1);
  });

  it("a concurrent delivery that settled the entry first wins: this one writes nothing", async () => {
    world.settledUnderLock = true;
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    expect(suggestionWrites()).toEqual([]);
    expect(ledger()).toEqual([]);
  });

  it("the part-name read degrades to none rather than failing the stage", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let failed = false;
    h.state.respond = (text, values) => {
      if (!failed && text.includes("from public.parts where user_id")) {
        failed = true;
        throw new Error("connection reset");
      }
      return respond(text);
    };
    vi.mocked(chat).mockResolvedValue(answer([]));
    await suggestPartsStage.run(ctx());
    expect(vi.mocked(chat).mock.calls[0]?.[0].user).toBe(`JOURNAL ENTRY:\n${ctx().transcript}`);
    expect(outcomeOf(ledger()[0])).toBe("empty");
    warn.mockRestore();
  });
});

describe("a failed entry can be tried again", () => {
  it("the pre-check and the locked check both ignore a failed row", async () => {
    vi.mocked(chat).mockResolvedValue(answer([]));
    await suggestPartsStage.run(ctx());
    const pre = calls().find((c) => c.text.includes("from public.part_suggestion_runs r where r.import_id"));
    expect(pre?.text).toContain("x.outcome <> 'failed'");
    const locked = calls().find((c) => c.text.includes("from public.part_suggestion_run_entries where run_id"));
    expect(locked?.text).toContain("outcome <> 'failed'");
  });

  it("the ledger write replaces a failed row and nothing else", async () => {
    vi.mocked(chat).mockResolvedValue(answer([]));
    await suggestPartsStage.run(ctx());
    expect(ledger()[0]?.text).toContain(
      "on conflict (run_id, entry_id) do update set outcome = excluded.outcome, created_at = now() where part_suggestion_run_entries.outcome = 'failed'",
    );
  });
});

describe("a throw inside the stage still settles the entry", () => {
  const critic = { name: "The Critic", roleCategory: "MANAGER", confidence: 0.8 };

  it("settles the entry as failed in a fresh write, then rethrows", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let thrown = false;
    h.state.respond = (text) => {
      if (!thrown && text.startsWith("insert into public.part_suggestions")) {
        thrown = true;
        throw new Error("lock timeout");
      }
      return respond(text);
    };
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await expect(suggestPartsStage.run(ctx())).rejects.toThrow("lock timeout");
    expect(writeUnderEntryOwner).toHaveBeenCalledTimes(2);
    expect(ledger()).toHaveLength(1);
    expect(outcomeOf(ledger()[0])).toBe("failed");
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("suggest-parts"),
      expect.objectContaining({ code: "part_suggestions_stage_failed", error: "lock timeout", importId: IMPORT }),
    );
    warn.mockRestore();
  });

  it("a throw from the pre-check read is settled the same way", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let thrown = false;
    h.state.respond = (text) => {
      if (!thrown && text.includes("from public.part_suggestion_runs r where r.import_id")) {
        thrown = true;
        throw "connection reset";
      }
      return respond(text);
    };
    await expect(suggestPartsStage.run(ctx())).rejects.toBe("connection reset");
    expect(chat).not.toHaveBeenCalled();
    expect(outcomeOf(ledger()[0])).toBe("failed");
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error: "connection reset" }));
    warn.mockRestore();
  });

  it("when the fallback write fails too, it says the batch stays pending and rethrows the first error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.state.respond = (text) => {
      if (text.startsWith("insert into public.part_suggestion_runs")) throw new Error("database gone");
      return respond(text);
    };
    vi.mocked(chat).mockResolvedValue(answer([]));
    await expect(suggestPartsStage.run(ctx())).rejects.toThrow("database gone");
    expect(ledger()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("stays pending"),
      expect.objectContaining({ code: "part_suggestions_settle_failed", error: "database gone" }),
    );
    warn.mockRestore();
  });

  it("a non-Error from the fallback write is reported as text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.state.respond = (text) => {
      if (text.startsWith("insert into public.part_suggestion_runs")) throw "gone";
      return respond(text);
    };
    vi.mocked(chat).mockResolvedValue(answer([]));
    await expect(suggestPartsStage.run(ctx())).rejects.toBe("gone");
    expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ code: "part_suggestions_settle_failed", error: "gone" }));
    warn.mockRestore();
  });
});

describe("an entry that names a suggestion the user already confirmed", () => {
  const critic = { name: "The Critic", roleCategory: "EXILE", triggers: ["deadlines"], beliefs: ["rest is lazy"],
    quote: "would not let me rest", confidence: 0.8 };
  const confirmed = {
    id: "s-1", status: "confirmed", name: "The Critic", canonical_name: "the_critic", role_category: "MANAGER",
    description: null, triggers: [], beliefs: [], confidence: 0.9, evidence: [{ entry_id: "e-0", quote: "earlier" }],
    existing_part_id: null, resolved_part_id: "p-critic",
  };
  let linked: boolean;
  let partRow: unknown[];

  beforeEach(() => {
    linked = false;
    partRow = [{
      id: "p-critic", name: "Critic", plain_name: "Critic", role_category: "PROTECTOR", key_version: null,
      triggers: [], beliefs: [],
    }];
    h.state.respond = (text) => {
      if (text.includes("from public.parts where id =")) return partRow;
      if (text.includes("from public.entry_parts where entry_id")) return linked ? [{ "?column?": 1 }] : [];
      return respond(text);
    };
    world.suggestion = confirmed;
  });

  it("links the entry to the confirmed part through reconcile_part_v2, under the owner", async () => {
    h.state.owner = "u-owner";
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());

    const read = calls().find((c) => c.text.includes("from public.parts where id ="));
    expect(read?.values).toEqual(["p-critic", "u-owner"]);
    expect(calls().some((c) => c.text.includes("public.reconcile_part("))).toBe(false);
    const reconcile = calls().find((c) => c.text.includes("public.reconcile_part_v2("));
    // owner, entry, the part's current name, its current role (not this entry's), quote; sealing
    // is off, so the sealed half (version, bidx, bidxs, name_enc, quote_enc) is empty.
    expect(reconcile?.values).toEqual(["u-owner", "e-1", "Critic", "PROTECTOR", "would not let me rest", null, null, [], null, null, null]);
    const lists = writes().find((c) => c.text.startsWith("update public.parts"));
    expect(lists?.text).toContain("public.union_capped_text(triggers");
    // Plaintext only: no key version, so the sealed copies stay as they are.
    expect(lists?.values).toEqual([["deadlines"], 16, ["rest is lazy"], 16, null, null, null, null, "p-critic", "u-owner"]);
    // Nothing sealed was written, so there is nothing to verify.
    expect(calls().some((c) => c.text.includes("app.seal_only"))).toBe(false);
    const [evidence] = suggestionWrites();
    expect(evidence?.text).toContain("set evidence =");
    expect(evidence?.values).toEqual([
      JSON.stringify([{ entry_id: "e-0", quote: "earlier" }, { entry_id: "e-1", quote: "would not let me rest" }]),
      ["e-0", "e-1"], "s-1", "u-owner",
    ]);
    expect(outcomeOf(ledger()[0])).toBe("suggested");
  });

  it("does not link an entry that is already linked to the part", async () => {
    linked = true;
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    expect(calls().some((c) => c.text.includes("reconcile_part"))).toBe(false);
    expect(suggestionWrites()).toEqual([]);
  });

  it("does nothing when the confirmed part has been deleted since", async () => {
    world.suggestion = { ...confirmed, resolved_part_id: null };
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    expect(calls().some((c) => c.text.includes("from public.parts where id ="))).toBe(false);
    expect(calls().some((c) => c.text.includes("reconcile_part"))).toBe(false);
    expect(outcomeOf(ledger()[0])).toBe("suggested");
  });

  it("does nothing when the part is no longer the owner's", async () => {
    partRow = [];
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await suggestPartsStage.run(ctx());
    expect(calls().some((c) => c.text.includes("reconcile_part"))).toBe(false);
    expect(suggestionWrites()).toEqual([]);
  });
});

describe("sealed reads (GOO-1120)", () => {
  const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  const withKeys = { enabled: true, keysFor: async () => keys };
  /** The locked write's keys (sealing/name-keys.ts): version 1 only. */
  const nameKeys = { enabled: true, keyring: { currentKeys: async () => keys, liveVersions: async () => [1], keysFor: async () => keys } };
  const seal = (table: string, column: string, text: string) => sealText(keys, { table, column }, text);
  const critic = { name: "The Critic", roleCategory: "MANAGER", description: "keeps you working", triggers: ["deadlines"],
    beliefs: ["rest is lazy"], quote: "would not let me rest", confidence: 0.8 };

  it("finds the run's draft by its blind index as well as by canonical name (GOO-1031)", async () => {
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await runSuggestParts(ctx({ userId: USER_A }), withKeys, nameKeys);
    const read = calls().find((c) => c.text.includes("from public.part_suggestions where run_id"));
    expect(read?.text).toMatch(/or name_bidx = any\(/);
    const bidx = nameBlindIndex(keys, "parts.name", "The Critic")!.toString("hex");
    expect(read?.values).toContainEqual([bidx]);
  });

  it("shows the model the parts' opened names, and matches against their opened aliases", async () => {
    world.parts = [{
      id: "p-1", canonical_name: "the_planner", name: "stale name", name_enc: seal("parts", "name", "The Planner"),
      name_aliases: [], name_aliases_enc: seal("parts", "name_aliases", '["The Critic"]'),
    } as World["parts"][number]];
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await runSuggestParts(ctx({ userId: USER_A }), withKeys, nameKeys);

    const read = calls().find((c) => c.text.includes("from public.parts where user_id"));
    expect(read?.text).toContain("name_enc");
    expect(read?.text).toContain("name_aliases_enc");
    expect(vi.mocked(chat).mock.calls[0]?.[0].user).toContain("- The Planner");
    expect(vi.mocked(chat).mock.calls[0]?.[0].user).not.toContain("stale name");
    // The sealed alias matched the draft, so the new suggestion adds to the existing part.
    const [insert] = suggestionWrites();
    expect(insert?.values[insert.values.length - 1]).toBe("p-1");
  });

  it("loads every key before the account lock, and none under it", async () => {
    world.parts = [{
      id: "p-1", canonical_name: "the_planner", name: "stale name", name_enc: seal("parts", "name", "The Planner"),
      name_aliases: [], name_aliases_enc: null,
    } as World["parts"][number]];
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    const underLock: boolean[] = [];
    const counted = <T>(value: T) => vi.fn(async () => {
      underLock.push(h.state.inLock);
      return value;
    });
    const keyring = { currentKeys: counted(keys), liveVersions: counted([1]), keysFor: counted(keys) };
    await runSuggestParts(ctx({ userId: USER_A }), { enabled: true, keysFor: counted(keys) }, { enabled: true, keyring });
    expect(keyring.currentKeys).toHaveBeenCalled();
    expect(underLock.length).toBeGreaterThan(1);
    expect(underLock.every((held) => !held)).toBe(true);
  });

  it("merges the plaintext columns over the stored plaintext, never over the opened copy", async () => {
    world.suggestion = {
      id: "s-1", status: "open", name: "The Critic", name_enc: null, canonical_name: "the_critic", role_category: "MANAGER",
      description: null, description_enc: seal("part_suggestions", "description", "sealed note"),
      triggers: [], triggers_enc: seal("part_suggestions", "triggers", '["praise"]'), beliefs: [], beliefs_enc: null,
      confidence: 0.9, evidence: [], evidence_enc: seal("part_suggestions", "evidence", '[{"entry_id":"e-0","quote":"earlier"}]'),
      existing_part_id: null,
    };
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await runSuggestParts(ctx({ userId: USER_A }), withKeys, nameKeys);

    const read = calls().find((c) => c.text.includes("from public.part_suggestions where run_id"));
    for (const col of ["name_enc", "description_enc", "triggers_enc", "beliefs_enc", "evidence_enc"]) expect(read?.text).toContain(col);
    const [update] = suggestionWrites();
    // Only stored plaintext and this draft reach the plaintext columns (decision 031: no
    // plaintext is ever derived from a decrypted value), and the write names its owner.
    expect(update?.values.slice(1, 5)).toEqual([
      "keeps you working", ["deadlines"], ["rest is lazy"],
      JSON.stringify([{ entry_id: "e-1", quote: "would not let me rest" }]),
    ]);
    expect(JSON.stringify(update?.values)).not.toMatch(/sealed note|praise|earlier/);
    expect(update?.text).toMatch(/and user_id = \?/);
  });

  it("links a confirmed suggestion's entry by its stored name and the opened name's blind index", async () => {
    world.suggestion = {
      id: "s-1", status: "confirmed", name: "The Critic", canonical_name: "the_critic", role_category: "MANAGER",
      description: null, triggers: [], beliefs: [], confidence: 0.9, evidence: [], existing_part_id: null,
      resolved_part_id: "p-critic",
    };
    const nameEnc = seal("parts", "name", "Critic");
    h.state.respond = (text) => {
      if (text.includes("from public.parts where id =")) {
        return [{
          id: "p-critic", name: "stale", plain_name: "stale", name_enc: nameEnc, role_category: "PROTECTOR", key_version: 1,
          triggers: ["plain praise"], triggers_enc: seal("parts", "triggers", '["sealed praise"]'), beliefs: [], beliefs_enc: null,
        }];
      }
      if (text.includes("public.reconcile_part_v2(")) return [{ entry_part_id: "ep-1", name_enc: nameEnc }];
      return respond(text);
    };
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await runSuggestParts(ctx({ userId: USER_A }), withKeys, nameKeys);

    const read = calls().find((c) => c.text.includes("from public.parts where id ="));
    for (const col of ["name_enc", "triggers_enc", "beliefs_enc", "key_version"]) expect(read?.text).toContain(col);
    const reconcile = calls().find((c) => c.text.includes("public.reconcile_part_v2("));
    // The plaintext arm gets the stored plaintext, never the opened name; the sealed arm its index.
    expect(reconcile?.values[2]).toBe("stale");
    expect(reconcile?.values.slice(5, 8)).toEqual([1, nameBlindIndex(keys, "parts.name", "Critic"), [
      nameBlindIndex(keys, "parts.name", "Critic")!.toString("hex"),
    ]]);
    expect(openText(keys, { table: "parts", column: "name" }, reconcile?.values[8] as Buffer)).toBe("Critic");
    expect(openText(keys, { table: "entry_parts", column: "quote" }, reconcile?.values[9] as Buffer)).toBe("would not let me rest");

    // entry_parts.name gets the opened part name, sealed under its own column.
    const entryPart = writes().find((c) => c.text.startsWith("update public.entry_parts set name_enc"));
    expect(openText(keys, { table: "entry_parts", column: "name" }, entryPart?.values[0] as Buffer)).toBe("Critic");
    expect(entryPart?.values.slice(1)).toEqual([1, "ep-1", USER_A, 1]);

    // The sealed lists are the union over the opened stored list, in the same statement.
    const lists = writes().find((c) => c.text.startsWith("update public.parts"));
    expect(openText(keys, { table: "parts", column: "triggers" }, lists?.values[5] as Buffer)).toBe('["sealed praise","deadlines"]');
    expect(openText(keys, { table: "parts", column: "beliefs" }, lists?.values[7] as Buffer)).toBe('["rest is lazy"]');
    expect(lists?.values[4]).toBe(1);
    // Then verified against the plaintext SQL wrote (sealing/dual-verify.ts reads the row back).
    const verify = calls().findIndex((c) => c.text === "select ? from ? where id = ? and user_id = ?" && c.values.includes("public.parts"));
    expect(verify).toBeGreaterThan(calls().indexOf(lists!));
  });

  it("seals nothing for an owner a claim moved the entry to: the keys are the old user's", async () => {
    world.suggestion = {
      id: "s-1", status: "confirmed", name: "The Critic", canonical_name: "the_critic", role_category: "MANAGER",
      description: null, triggers: [], beliefs: [], confidence: 0.9, evidence: [], existing_part_id: null,
      resolved_part_id: "p-critic",
    };
    h.state.owner = "u-claimed";
    h.state.respond = (text) =>
      text.includes("from public.parts where id =")
        ? [{ id: "p-critic", name: "Critic", plain_name: "Critic", name_enc: null, role_category: "PROTECTOR", key_version: 1,
            triggers: [], triggers_enc: null, beliefs: [], beliefs_enc: null }]
        : respond(text);
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await runSuggestParts(ctx({ userId: USER_A }), withKeys, nameKeys);

    const reconcile = calls().find((c) => c.text.includes("public.reconcile_part_v2("));
    expect(reconcile?.values[0]).toBe("u-claimed");
    expect(reconcile?.values.slice(5)).toEqual([null, null, [], null, null, null]);
    const lists = writes().find((c) => c.text.startsWith("update public.parts"));
    expect(lists?.values.slice(4, 8)).toEqual([null, null, null, null]);
  });

  it("writes the lists' plaintext alone when the part is under another key version", async () => {
    world.suggestion = {
      id: "s-1", status: "confirmed", name: "The Critic", canonical_name: "the_critic", role_category: "MANAGER",
      description: null, triggers: [], beliefs: [], confidence: 0.9, evidence: [], existing_part_id: null,
      resolved_part_id: "p-critic",
    };
    h.state.respond = (text) =>
      text.includes("from public.parts where id =")
        ? [{ id: "p-critic", name: "Critic", plain_name: "Critic", name_enc: null, role_category: "PROTECTOR", key_version: 2,
            triggers: [], triggers_enc: null, beliefs: [], beliefs_enc: null }]
        : respond(text);
    vi.mocked(chat).mockResolvedValue(answer([critic]));
    await runSuggestParts(ctx({ userId: USER_A }), withKeys, nameKeys);

    const lists = writes().find((c) => c.text.startsWith("update public.parts"));
    expect(lists?.values.slice(4, 8)).toEqual([1, null, 1, null]);
    expect(calls().some((c) => c.text.includes("app.seal_only"))).toBe(false);
  });
});
