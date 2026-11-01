import { describe, expect, it, vi } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { type EchoSource, NAME_ECHO_OUT_OF_SYNC } from "../names/echo.ts";
import {
  type LoadedDupPart,
  replaceOpenPartDisambiguations,
  resolveConfirmed as resolveConfirmedParts,
  writtenSuggestedName,
} from "../stages/detect-duplicates.ts";
import {
  type LoadedDupPerson,
  replaceOpenPersonDisambiguations,
  resolveConfirmed as resolveConfirmedPeople,
} from "../stages/detect-person-duplicates.ts";
import { type LoadedRenamePart, replaceOpenRenamePrompts, resolveRenames } from "../stages/detect-rename-candidates.ts";
import { loadNameKeys } from "../sealing/name-keys.ts";

/**
 * Decision 031 (GOO-1120): the duplicate and rename stages read OPENED names for the model and the
 * matching, but the prompts they write are plaintext columns, so the text and the payload carry
 * the STORED names only. Each fixture's opened name is a decoy its stored name does not hold.
 * Synthetic names only.
 */

const DECOY = "Decoyed";
const off = { enabled: false };
/** Sealing off: the prompt writers insert plaintext, as before goodparts-cje. */
const noKeys = await loadNameKeys("user", { enabled: false });

/** A transaction handle recording each query's text and values; every query returns no rows. */
function fakeTx() {
  const calls: { query: string; values: unknown[] }[] = [];
  const tx = (strings: TemplateStringsArray | unknown[], ...values: unknown[]) => {
    if (!("raw" in strings)) return strings;
    calls.push({ query: strings.join("?"), values });
    return Promise.resolve([]);
  };
  const inserts = () => calls.filter((c) => c.query.includes("insert into public.prompts"));
  return { tx, inserts };
}

const part = (id: string, stored: string): LoadedDupPart => ({
  id,
  name: `${DECOY} ${stored}`,
  stored_name: stored,
  canonical_name: stored.toLowerCase().replace(/\s+/g, "_"),
  role_category: "MANAGER",
  description: null,
  frequency: 1,
  embedding: null,
  embedding_hash: null,
});

const person = (id: string, stored: string): LoadedDupPerson => ({
  id,
  name: `${DECOY} ${stored}`,
  stored_name: stored,
  canonical_name: stored.toLowerCase().replace(/\s+/g, "_"),
  relationship: "friend",
  frequency: 1,
  embedding: null,
  embedding_hash: null,
});

/** GOO-1139: the echo source of a fixture row, opened to its decoy beside its stored name. */
const echoOf = (row: { name: string; stored_name: string }, openedAliases: string[] = []): EchoSource => ({
  openedName: row.name,
  openedAliases,
  storedName: row.stored_name,
  storedAliases: [],
});

const inSync = (name: string): EchoSource => ({ openedName: name, openedAliases: [], storedName: name, storedAliases: [] });

const confirmedNoName = [{ pair: 0, isDuplicate: true, confidence: 0.9, suggestedName: "", reason: "same" }];

describe("detect-duplicates", () => {
  it("falls back to the first part's stored name when the model proposes none", () => {
    const [c] = resolveConfirmedParts(confirmedNoName, [{ a: part("a", "Plain Planner"), b: part("b", "Plain Voice"), score: 1 }]);
    expect(c?.suggestedName).toBe("Plain Planner");
  });

  it("keeps the model's own suggested name: model output, not a copied value", () => {
    const [c] = resolveConfirmedParts(
      [{ ...confirmedNoName[0]!, suggestedName: "The Organizer" }],
      [{ a: part("a", "Plain Planner"), b: part("b", "Plain Voice"), score: 1 }],
    );
    expect(c?.suggestedName).toBe("The Organizer");
  });

  describe("an echoed suggestedName (GOO-1139)", () => {
    const a = part("a", "Plain Planner");
    const b = part("b", "Plain Voice");
    const third = part("c", "Plain Keeper");
    const roster = [a, b, third].map((p) => ({ id: p.id, canonical_name: p.canonical_name }));
    const sources = [echoOf(a), echoOf(b, [`${DECOY} Alias`]), echoOf(third, [`${DECOY} Other`])];
    const confirmed = (suggestedName: string) => ({ a, b, suggestedName, confidence: 0.9, reason: "same" });

    it("writes the stored name for an echo of an opened name", () => {
      expect(writtenSuggestedName(confirmed(`${DECOY} Plain Voice`), roster, sources)).toBe("Plain Voice");
    });

    it("writes the stored name for an echo of an opened alias", () => {
      expect(writtenSuggestedName(confirmed(`${DECOY} Alias`), roster, sources)).toBe("Plain Voice");
    });

    it("falls back for an echo of a third part's alias: its stored name would collide in merge_parts", () => {
      expect(writtenSuggestedName(confirmed(`${DECOY} Other`), roster, sources)).toBe("Plain Planner");
    });

    it("falls back as an empty suggestion does when the echoed row stores no name", () => {
      const withheld = [...sources, { openedName: `${DECOY} Ghost`, openedAliases: [], storedName: "", storedAliases: [] }];
      expect(writtenSuggestedName(confirmed(`${DECOY} Ghost`), roster, withheld)).toBe("Plain Planner");
    });

    it("leaves model output and an in-sync name in another casing unchanged", () => {
      expect(writtenSuggestedName(confirmed("The Organizer"), roster, sources)).toBe("The Organizer");
      expect(writtenSuggestedName(confirmed("plain planner"), roster, [inSync("Plain Planner")])).toBe("plain planner");
    });

    it("still refuses a name that collides with a third part, on the model's own text", () => {
      const taken = [...roster, { id: "d", canonical_name: "the_organizer" }];
      expect(writtenSuggestedName(confirmed("The Organizer"), taken, sources)).toBeNull();
    });
  });

  it("writes the merge question from the stored names", async () => {
    const { tx, inserts } = fakeTx();
    const a = part("a", "Plain Planner");
    const b = part("b", "Plain Voice");
    await replaceOpenPartDisambiguations(tx, "user", [{ a, b, suggestedName: "Plain Planner", confidence: 0.9, reason: "same" }], "entry", off, noKeys);

    const [insert] = inserts();
    expect(insert?.values[1]).toBe('"Plain Planner" and "Plain Voice" seem like the same part. Merge them?');
    expect(JSON.stringify(insert?.values)).not.toContain(DECOY);
  });
});

describe("detect-person-duplicates", () => {
  it("carries no merged name, opened or stored (GOO-1134)", () => {
    const [c] = resolveConfirmedPeople(confirmedNoName, [
      { a: person("a", "Plain Avery"), b: person("b", "Plain Avery Stone"), score: 1 },
    ]);
    expect(c).not.toHaveProperty("suggestedName");
  });

  it("writes the merge question from the stored names", async () => {
    const { tx, inserts } = fakeTx();
    const a = person("a", "Plain Avery");
    const b = person("b", "Plain Avery Stone");
    await replaceOpenPersonDisambiguations(tx, "user", [{ a, b, confidence: 0.9, reason: "same" }], "entry", noKeys);

    const [insert] = inserts();
    expect(insert?.values[1]).toBe('"Plain Avery" and "Plain Avery Stone" might be the same person. Merge them?');
    expect(JSON.stringify(insert?.values)).not.toContain(DECOY);
    expect(JSON.stringify(insert?.values)).not.toContain("suggestedName");
  });
});

describe("detect-rename-candidates", () => {
  describe("a suggestion echoing an opened value (GOO-1139)", () => {
    const p: LoadedRenamePart = {
      id: "p",
      name: `${DECOY} Voice`,
      stored_name: "Voice",
      canonical_name: "decoyed_voice",
      role_category: "MANAGER",
      description: null,
    };
    const rename = (suggestedName: string, sources: EchoSource[]) =>
      resolveRenames([{ index: 0, shouldRename: true, suggestedName, confidence: 0.9, reason: "lists" }], [p], new Set(), sources);

    it("drops an echo of another part's opened alias: renaming to it is no new output", () => {
      const other: EchoSource = { openedName: "Plain Keeper", openedAliases: [`${DECOY} Keeper`], storedName: "Plain Keeper", storedAliases: [] };
      expect(rename(`${DECOY} Keeper`, [echoOf({ name: p.name, stored_name: p.stored_name }), other])).toEqual([]);
    });

    it("keeps model output, and an in-sync alias in another casing", () => {
      expect(rename("The List Keeper", [echoOf({ name: p.name, stored_name: p.stored_name })])[0]?.suggestedName).toBe("The List Keeper");
      const synced: EchoSource = { openedName: "Plain Keeper", openedAliases: ["Old Keeper"], storedName: "Plain Keeper", storedAliases: ["Old Keeper"] };
      expect(rename("old keeper", [synced])[0]?.suggestedName).toBe("old keeper");
    });
  });

  it("names the part in the rename question by its stored name", async () => {
    const { tx, inserts } = fakeTx();
    const p: LoadedRenamePart = {
      id: "p",
      name: `${DECOY} Voice`,
      stored_name: "Voice",
      canonical_name: "voice",
      role_category: "MANAGER",
      description: null,
    };
    await replaceOpenRenamePrompts(
      tx,
      "user",
      [{ part: p, suggestedName: "The List Keeper", suggestedCanonical: "the_list_keeper", confidence: 0.9, reason: "lists" }],
      "entry",
      noKeys,
    );

    const [insert] = inserts();
    expect(insert?.values[1]).toBe('Your part "Voice" could use a clearer name. Does "The List Keeper" fit — or what would you call it?');
    expect(JSON.stringify(insert?.values)).not.toContain(DECOY);
  });
});

describe("an echo check whose own load did not open a sealed value (GOO-1139, fail closed)", () => {
  // The prompt's load opened the rows; the check's later load missed a key, so one row read as its
  // plaintext. A name no stored value holds may be that row's opened value: not written, and logged.
  const unopened = (name: string): EchoSource => ({ ...inSync(name), unopened: true });
  const logged = (warn: ReturnType<typeof vi.spyOn>) =>
    warn.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, string>);

  it("detect-duplicates falls back to the first part's stored name", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = part("a", "Plain Planner");
    const b = part("b", "Plain Voice");
    const roster = [a, b].map((p) => ({ id: p.id, canonical_name: p.canonical_name }));
    const pair = { a, b, suggestedName: "The Organizer", confidence: 0.9, reason: "same" };
    expect(writtenSuggestedName(pair, roster, [echoOf(a), unopened("Plain Voice")])).toBe("Plain Planner");
    expect(logged(warn)).toEqual([expect.objectContaining({ code: NAME_ECHO_OUT_OF_SYNC, site: "detect_duplicates", outcome: "unverified" })]);
    warn.mockRestore();
  });

  it("detect-rename-candidates drops the suggestion", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const p: LoadedRenamePart = {
      id: "p", name: "Voice", stored_name: "Voice", canonical_name: "voice", role_category: "MANAGER", description: null,
    };
    const renames = resolveRenames([{ index: 0, shouldRename: true, suggestedName: "The List Keeper", confidence: 0.9, reason: "lists" }], [p], new Set(), [
      unopened("Voice"),
    ]);
    expect(renames).toEqual([]);
    expect(logged(warn)).toEqual([
      expect.objectContaining({ code: NAME_ECHO_OUT_OF_SYNC, site: "detect_rename_candidates", outcome: "unverified" }),
    ]);
    expect(JSON.stringify(logged(warn))).not.toMatch(/Voice|Keeper|Avery|Organizer/);
    warn.mockRestore();
  });
});
