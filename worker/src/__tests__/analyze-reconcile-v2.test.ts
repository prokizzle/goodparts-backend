import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));

import { nameBlindIndex } from "../crypto/blind-index.ts";
import { openText, sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { NAME_ECHO_OUT_OF_SYNC } from "../names/echo.ts";
import { PART_NAME_MAX, parseAnalysis, upsertParts } from "../stages/analyze.ts";
import type { DetectedPart } from "../stages/types.ts";
import { type NameKeyring, type NameKeys, loadNameKeys } from "../sealing/name-keys.ts";
import { resetOpenerReportsForTests } from "../sealing/opener.ts";
import { FIXED_DEK, USER_A, USER_B } from "./crypto/fakes.ts";

/**
 * GOO-1126 parts (decision 031 step 10, GOO-1031): analyze reconciles a part through
 * reconcile_part_v2, which takes the worker's blind indexes and sealed values and returns the
 * part's sealed name and description. The opened values are what later stages read; the
 * plaintext is only the fallback. Names here are synthetic.
 */

const PART_NAME = { table: "parts", column: "name" } as const;
const PART_DESCRIPTION = { table: "parts", column: "description" } as const;
const ENTRY_PART_NAME = { table: "entry_parts", column: "name" } as const;
const ENTRY_PART_QUOTE = { table: "entry_parts", column: "quote" } as const;

type Call = { query: string; values: unknown[] };
type Stored = Record<string, unknown>;

let v1: KeySet;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  v1 = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetOpenerReportsForTests();
});
afterEach(() => warn.mockRestore());

/** The out-of-sync signal's outcomes (GOO-1139): a fixed code and the site, never a name. */
const echoes = () => {
  const lines = warn.mock.calls.map((c: unknown[]) => {
    try {
      return JSON.parse(String(c[0])) as Record<string, string>;
    } catch {
      return {};
    }
  });
  const signal = lines.filter((l: Record<string, string>) => l.code === NAME_ECHO_OUT_OF_SYNC);
  expect(JSON.stringify(signal)).not.toMatch(/Decoyed|Plain|Planner/);
  return signal.map((l: Record<string, string>) => `${l.site}:${l.outcome}`);
};

function ring(sets: KeySet[]): NameKeyring {
  return {
    currentKeys: async () => sets[0]!,
    liveVersions: async () => sets.map((k) => k.version),
    keysFor: async (_userId, version) => sets.find((k) => k.version === version)!,
  };
}

const sealedKeys = (): Promise<NameKeys> => loadNameKeys(USER_A, { enabled: true, keyring: ring([v1]) });
const offKeys = (): Promise<NameKeys> => loadNameKeys(USER_A, { enabled: false });

/**
 * A tx double: reconcile_part_v2 answers `stored`, the owner's parts and persons (the echo check,
 * GOO-1139) answer `partRows` and `personRows`, everything else answers no rows.
 */
function fakeTx(stored: Stored | null, partRows: Stored[] = [], personRows: Stored[] = []) {
  const calls: Call[] = [];
  const tx = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = strings.join("?");
    calls.push({ query, values });
    if (query.includes("reconcile_part_v2")) return Promise.resolve(stored ? [stored] : []);
    if (query.includes("from public.parts where user_id")) return Promise.resolve(partRows);
    if (query.includes("from public.persons where user_id")) return Promise.resolve(personRows);
    return Promise.resolve([]);
  };
  return { tx, calls };
}

const detected = (over: Partial<DetectedPart> = {}): DetectedPart => ({
  name: "The Planner",
  roleCategory: "MANAGER",
  description: "keeps lists",
  quote: "I made another list",
  sentiment: 0.2,
  stance: null,
  ...over,
});

const storedRow = (over: Stored = {}): Stored => ({
  part_id: "part-1",
  entry_part_id: "ep-1",
  created: false,
  matched_by: "canonical",
  role_category: "MANAGER",
  key_version: null,
  name_enc: null,
  description_enc: null,
  name: "The Planner",
  description: "keeps lists",
  ...over,
});

const reconcile = (calls: Call[]) => calls.filter((c) => c.query.includes("reconcile_part_v2"));
const entryPartUpdates = (calls: Call[]) => calls.filter((c) => c.query.includes("update public.entry_parts"));

describe("upsertParts with sealing off", () => {
  it("calls reconcile_part_v2 with no key version, no index and nothing sealed", async () => {
    const { tx, calls } = fakeTx(storedRow());
    const parts = [detected()];

    await upsertParts(tx, USER_A, "entry-1", parts, [], await offKeys());

    const [call] = reconcile(calls);
    expect(call!.query).not.toMatch(/reconcile_part\(/);
    // The first eight arguments are reconcile_part's, in its order.
    expect(call!.values.slice(0, 8)).toEqual([USER_A, "entry-1", "The Planner", "MANAGER", "keeps lists", 0.2, "I made another list", null]);
    expect(call!.values.slice(8)).toEqual([null, null, [], null, null, null, null]);
    expect(entryPartUpdates(calls)).toHaveLength(0);
  });

  it("uses the stored plaintext for later stages, as before", async () => {
    const { tx } = fakeTx(storedRow({ name: "The Stored Planner", description: "stored description", role_category: "PROTECTOR" }));
    const parts = [detected()];

    await upsertParts(tx, USER_A, "entry-1", parts, [], await offKeys());

    expect(parts[0]).toMatchObject({ name: "The Stored Planner", description: "stored description", roleCategory: "PROTECTOR" });
  });
});

describe("upsertParts with sealing on", () => {
  it("passes the name's blind indexes and the sealed name, description and quote", async () => {
    const { tx, calls } = fakeTx(storedRow());

    await upsertParts(tx, USER_A, "entry-1", [detected()], [], await sealedKeys());

    const values = reconcile(calls)[0]!.values;
    expect(values[8]).toBe(1);
    expect(values[9]).toEqual(nameBlindIndex(v1, "parts.name", "The Planner"));
    expect(values[10]).toEqual([nameBlindIndex(v1, "parts.name", "The Planner")!.toString("hex")]);
    expect(openText(v1, PART_NAME, values[11] as Buffer)).toBe("The Planner");
    expect(openText(v1, PART_DESCRIPTION, values[12] as Buffer)).toBe("keeps lists");
    expect(openText(v1, ENTRY_PART_QUOTE, values[13] as Buffer)).toBe("I made another list");
    // goodparts-b7f: a part this creates stores its (empty) alias list sealed, for the vault's next edit.
    expect(openText(v1, { table: "parts", column: "name_aliases" }, values[14] as Buffer)).toBe("[]");
  });

  it("uses the opened name and description, never the plaintext beside them", async () => {
    const { tx } = fakeTx(
      storedRow({
        key_version: 1,
        name_enc: sealText(v1, PART_NAME, "The Sealed Planner"),
        description_enc: sealText(v1, PART_DESCRIPTION, "sealed description"),
      }),
    );
    const parts = [detected()];

    await upsertParts(tx, USER_A, "entry-1", parts, [], await sealedKeys());

    expect(parts[0]).toMatchObject({ name: "The Sealed Planner", description: "sealed description" });
  });

  it("seals entry_parts.name from the opened part name, under its own column and the owner", async () => {
    const { tx, calls } = fakeTx(storedRow({ key_version: 1, name_enc: sealText(v1, PART_NAME, "The Sealed Planner") }));

    await upsertParts(tx, USER_A, "entry-1", [detected()], [], await sealedKeys());

    const [update] = entryPartUpdates(calls);
    expect(update).toBeDefined();
    expect(update!.query).toContain("name_enc is null");
    expect(update!.values).toContain("ep-1");
    expect(update!.values).toContain(USER_A);
    expect(update!.values).toContain(1);
    const sealed = update!.values.find((v) => Buffer.isBuffer(v)) as Buffer;
    expect(openText(v1, ENTRY_PART_NAME, sealed)).toBe("The Sealed Planner");
  });

  it("leaves entry_parts.name to the sealer when the part's name is not sealed", async () => {
    const { tx, calls } = fakeTx(storedRow());

    await upsertParts(tx, USER_A, "entry-1", [detected()], [], await sealedKeys());

    expect(entryPartUpdates(calls)).toHaveLength(0);
  });

  it("falls back to the plaintext, and seals nothing from it, when the part's name does not open", async () => {
    const other = KeySet.fromDek(Buffer.alloc(32, 9), USER_A, 1);
    const { tx, calls } = fakeTx(storedRow({ key_version: 1, name_enc: sealText(other, PART_NAME, "The Sealed Planner") }));
    const parts = [detected()];

    await upsertParts(tx, USER_A, "entry-1", parts, [], await sealedKeys());

    expect(parts[0]!.name).toBe("The Planner");
    expect(entryPartUpdates(calls)).toHaveLength(0);
  });

  it("a label resolved from the roster writes its stored name, and matches on both names (GOO-1120)", async () => {
    // Each roster row's sealed name opens to a decoy its stored plaintext does not hold.
    const roster = [
      { id: "part-editor", name: "Decoyed Vigilant Editor", stored_name: "Plain Vigilant Editor", role_category: "MANAGER" },
      { id: "part-critic", name: "Decoyed Critic", stored_name: "Plain Critic", role_category: "MANAGER" },
    ];
    const { tx, calls } = fakeTx(storedRow({ part_id: "part-critic", name: "Plain Critic" }));

    await upsertParts(
      tx,
      USER_A,
      "entry-1",
      [detected({ name: "Decoyed Vigilant Editor", userLabel: "the critic" })],
      roster,
      await sealedKeys(),
    );

    const values = reconcile(calls)[0]!.values;
    expect(values[2]).toBe("Plain Critic");
    expect(values[9]).toEqual(nameBlindIndex(v1, "parts.name", "Plain Critic"));
    expect([...(values[10] as string[])].sort()).toEqual(
      [
        nameBlindIndex(v1, "parts.name", "Decoyed Critic")!.toString("hex"),
        nameBlindIndex(v1, "parts.name", "Plain Critic")!.toString("hex"),
      ].sort(),
    );
    expect(openText(v1, PART_NAME, values[11] as Buffer)).toBe("Plain Critic");
  });

  /** A part row whose sealed name opens to `opened`, a value its plaintext `name` does not hold. */
  const partRow = (name: string, opened: string, aliases: string[] = []): Stored => ({
    name,
    name_enc: sealText(v1, PART_NAME, opened),
    name_aliases: aliases,
    name_aliases_enc: null,
  });

  it("a no-label echo of an opened part name writes the part's stored name (GOO-1139)", async () => {
    const { tx, calls } = fakeTx(storedRow({ name: "Plain Vigilant Editor" }), [
      partRow("Plain Vigilant Editor", "Decoyed Vigilant Editor"),
    ]);

    await upsertParts(tx, USER_A, "entry-1", [detected({ name: "Decoyed Vigilant Editor" })], [], await sealedKeys());

    const values = reconcile(calls)[0]!.values;
    expect(values[2]).toBe("Plain Vigilant Editor");
    expect(values[9]).toEqual(nameBlindIndex(v1, "parts.name", "Plain Vigilant Editor"));
    // The echo still decides: its index rides beside the stored name's.
    expect([...(values[10] as string[])].sort()).toEqual(
      [
        nameBlindIndex(v1, "parts.name", "Decoyed Vigilant Editor")!.toString("hex"),
        nameBlindIndex(v1, "parts.name", "Plain Vigilant Editor")!.toString("hex"),
      ].sort(),
    );
    expect(openText(v1, PART_NAME, values[11] as Buffer)).toBe("Plain Vigilant Editor");
    expect(echoes()).toEqual(["analyze:mapped"]);
  });

  it("skips a no-label echo of a part that stores no name (GOO-1139)", async () => {
    const { tx, calls } = fakeTx(storedRow(), [partRow("", "Decoyed Vigilant Editor")]);

    await upsertParts(tx, USER_A, "entry-1", [detected({ name: "Decoyed Vigilant Editor" })], [], await sealedKeys());

    expect(reconcile(calls)).toHaveLength(0);
    expect(echoes()).toEqual(["analyze:withheld"]);
  });

  it("skips a part named with a person's opened name (GOO-1139)", async () => {
    // The prompt shows the persons roster too: that mention names no part, and its text is opened.
    const person: Stored = {
      name: "Plain Neighbor",
      name_enc: sealText(v1, { table: "persons", column: "name" }, "Decoyed Neighbor"),
      name_aliases: [],
      name_aliases_enc: null,
    };
    const { tx, calls } = fakeTx(storedRow(), [], [person]);

    await upsertParts(tx, USER_A, "entry-1", [detected({ name: "Decoyed Neighbor" })], [], await sealedKeys());

    expect(reconcile(calls)).toHaveLength(0);
    expect(echoes()).toEqual(["analyze:withheld"]);
  });

  it("writes an in-sync echo as the model gave it, casing and all (GOO-1139)", async () => {
    const { tx, calls } = fakeTx(storedRow(), [partRow("The Planner", "The Planner")]);

    await upsertParts(tx, USER_A, "entry-1", [detected({ name: "the planner" })], [], await sealedKeys());

    const values = reconcile(calls)[0]!.values;
    expect(values[2]).toBe("the planner");
    expect(openText(v1, PART_NAME, values[11] as Buffer)).toBe("the planner");
    expect(echoes()).toEqual([]);
  });

  it("indexes and seals nothing for another owner (a claim moved the entry)", async () => {
    const { tx, calls } = fakeTx(storedRow());

    await upsertParts(tx, USER_B, "entry-1", [detected()], [], (await sealedKeys()).forOwner(USER_B));

    expect(reconcile(calls)[0]!.values.slice(8)).toEqual([null, null, [], null, null, null, null]);
  });
});

// GOO-1134: reconcile_part_v2 inserts p_name as given, and the worker seals and indexes the same
// string, so the bound rename_part and confirm_part_suggestion apply in SQL is applied here, to
// the name reconcile_part_v2 actually gets: after the role suffix is stripped and a label is
// turned into a name, so neither step can push a name past the bound or cut a suffix in half.
describe("the part name bound", () => {
  it("strips a role suffix before bounding, so a long name keeps its identity", async () => {
    const base = `The ${"Long".repeat(48)}Keeper`.slice(0, 195);
    const { tx, calls } = fakeTx(storedRow({ name: base }));

    const { parts } = parseAnalysis(JSON.stringify({ parts: [{ name: `${base} (MANAGER)`, roleCategory: "MANAGER" }] }));
    await upsertParts(tx, USER_A, "entry-1", parts, [], await offKeys());

    expect(PART_NAME_MAX).toBe(200);
    expect(reconcile(calls)[0]!.values[2]).toBe(base);
  });

  it("bounds a label that overrides a roster name, after it becomes a part name", async () => {
    const roster = [{ id: "part-worrier", name: "The Worrier", stored_name: "The Worrier", role_category: "MANAGER" }];
    const label = "q".repeat(PART_NAME_MAX);
    const { tx, calls } = fakeTx(storedRow({ part_id: "part-new" }));

    await upsertParts(tx, USER_A, "entry-1", [detected({ name: "The Worrier", userLabel: label })], roster, await offKeys());

    const written = reconcile(calls)[0]!.values[2] as string;
    expect([...written]).toHaveLength(PART_NAME_MAX);
    expect(written).toBe(`The Q${"q".repeat(PART_NAME_MAX - 5)}`);
  });

  it("counts characters as SQL's left() does, never splitting a surrogate pair", async () => {
    const name = "x".repeat(PART_NAME_MAX - 1) + "\u{1F319}\u{1F319}";
    const { tx, calls } = fakeTx(storedRow());

    await upsertParts(tx, USER_A, "entry-1", [detected({ name })], [], await offKeys());

    const written = reconcile(calls)[0]!.values[2] as string;
    expect([...written]).toHaveLength(PART_NAME_MAX);
    expect(written.endsWith("\u{1F319}")).toBe(true);
  });

  it("leaves a roster part's stored name as it is, whatever its length", async () => {
    const longStored = "The " + "Archivist".repeat(30);
    const roster = [
      { id: "part-worrier", name: "The Worrier", stored_name: "The Worrier", role_category: "MANAGER" },
      { id: "part-archivist", name: "The Archivist", stored_name: longStored, role_category: "MANAGER" },
    ];
    const { tx, calls } = fakeTx(storedRow({ part_id: "part-archivist", name: longStored }));

    await upsertParts(tx, USER_A, "entry-1", [detected({ name: "The Worrier", userLabel: "my archivist" })], roster, await offKeys());

    expect(reconcile(calls)[0]!.values[2]).toBe(longStored);
  });
});

describe("matched_by telemetry", () => {
  it("reports a blind-index-only match by a fixed code, with no name in it", async () => {
    const { tx } = fakeTx(storedRow({ matched_by: "bidx", name: "The Planner" }));

    await upsertParts(tx, USER_A, "entry-1", [detected()], [], await sealedKeys());

    const logged = warn.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(logged.some((l: string) => l.includes("reconcile_part_bidx_only"))).toBe(true);
    expect(logged.join("\n")).not.toContain("Planner");
  });

  it("says nothing for a canonical match", async () => {
    const { tx } = fakeTx(storedRow({ matched_by: "both" }));

    await upsertParts(tx, USER_A, "entry-1", [detected()], [], await sealedKeys());

    expect(warn).not.toHaveBeenCalled();
  });
});
