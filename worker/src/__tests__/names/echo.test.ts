import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import {
  type EchoSource,
  echoVerdict,
  loadPartEchoSources,
  loadPersonEchoSources,
  loadPromptEchoes,
  NAME_ECHO_OUT_OF_SYNC,
  plaintextFor,
  storedEcho,
  writtenDescriptionFor,
  writtenNameFor,
} from "../../names/echo.ts";
import { echoSourcesOf, loadPersonRoster } from "../../names/reconcile-person/roster.ts";
import { resetOpenerReportsForTests, SealingKeysUnavailableError } from "../../sealing/opener.ts";
import { FIXED_DEK, USER_A } from "../crypto/fakes.ts";

/**
 * GOO-1139: a model name that echoes an opened roster value is written as the row's stored
 * plaintext, never as the opened text. Synthetic names only.
 */

const inSync = (name: string, aliases: string[] = []): EchoSource => ({
  openedName: name,
  openedAliases: aliases,
  storedName: name,
  storedAliases: aliases,
});

/** A row whose sealed copy opens to a decoy the plaintext never held (a seal-only write). */
const decoy: EchoSource = {
  openedName: "Marisol",
  openedAliases: ["Mari"],
  storedName: "Quillon",
  storedAliases: [],
};

describe("storedEcho", () => {
  it("leaves new model output alone", () => {
    expect(storedEcho("Tobias", [inSync("Robin"), decoy])).toEqual({ kind: "free" });
  });

  it("leaves a name the stored plaintext already holds alone, whatever its casing", () => {
    // The opened value equals the stored one, so the echo shows nothing the plaintext does not.
    expect(storedEcho("robin", [inSync("Robin")])).toEqual({ kind: "free" });
    expect(storedEcho("ROBBIE", [inSync("Robin", ["Robbie"])])).toEqual({ kind: "free" });
  });

  it("is the identity on a roster whose every row opens to its stored plaintext", () => {
    const roster = [inSync("Robin", ["Robbie"]), inSync("Inner Critic"), inSync("Mom")];
    for (const name of ["Robin", "robbie", "the inner critic", "MOM", "Tobias", ""]) {
      expect(plaintextFor(name, roster)).toBe(name);
    }
  });

  it("maps an echo of an opened name to the row's stored name", () => {
    expect(storedEcho("marisol", [inSync("Robin"), decoy])).toEqual({ kind: "stored", name: "Quillon" });
  });

  it("maps an echo of an opened alias to the row's stored name", () => {
    expect(storedEcho("Mari", [decoy])).toEqual({ kind: "stored", name: "Quillon" });
  });

  it("prefers a name hit over an alias hit on another row", () => {
    const other: EchoSource = { openedName: "Wren", openedAliases: ["Marisol"], storedName: "Ash", storedAliases: [] };
    expect(storedEcho("Marisol", [other, decoy])).toEqual({ kind: "stored", name: "Quillon" });
  });

  it("lets stored plaintext on any row cover the echo", () => {
    // Another row stores the same canonical name: writing it reveals nothing new.
    expect(storedEcho("Marisol", [decoy, inSync("Marisol")])).toEqual({ kind: "free" });
    const storedAlias: EchoSource = { openedName: "Ash", openedAliases: [], storedName: "Ash", storedAliases: ["Mari"] };
    expect(storedEcho("Mari", [decoy, storedAlias])).toEqual({ kind: "free" });
  });

  it("withholds an echo whose row has no stored name", () => {
    const empty: EchoSource = { openedName: "Marisol", openedAliases: [], storedName: " ", storedAliases: [] };
    expect(storedEcho("Marisol", [empty])).toEqual({ kind: "withheld" });
    expect(plaintextFor("Marisol", [empty])).toBeNull();
  });

  it("matches on the canonical name, as reconcile does", () => {
    expect(storedEcho("  MARISOL (protector) ", [decoy])).toEqual({ kind: "stored", name: "Quillon" });
    expect(storedEcho("   ", [decoy])).toEqual({ kind: "free" });
  });
});

describe("plaintextFor", () => {
  it("returns the model text, the stored name, or null", () => {
    expect(plaintextFor("Tobias", [decoy])).toBe("Tobias");
    expect(plaintextFor("Marisol", [decoy])).toBe("Quillon");
  });

  it("withholds an echo of the other kind's opened name: no row of this kind is meant", () => {
    // A part's opened alias filed as a person: writing the part's stored name would name a person
    // after a part, so nothing is written.
    expect(plaintextFor("Mari", [inSync("Robin")], [decoy])).toBeNull();
    expect(plaintextFor("Marisol", [decoy], [decoy])).toBe("Quillon");
    expect(plaintextFor("Tobias", [inSync("Robin")], [decoy])).toBe("Tobias");
    // Stored text of the other kind covers the echo as well.
    expect(plaintextFor("Marisol", [decoy], [inSync("Marisol")])).toBe("Marisol");
  });
});

/** A row whose sealed copy did not open: what the model was shown from it is not known. */
const unopened: EchoSource = { ...inSync("Quillon"), unopened: true };

describe("a row whose sealed copy did not open (fail closed)", () => {
  it("leaves free only what some stored plaintext holds", () => {
    expect(storedEcho("quillon", [unopened])).toEqual({ kind: "free" });
    expect(storedEcho("Robin", [inSync("Robin"), unopened])).toEqual({ kind: "free" });
    expect(storedEcho("Tobias", [inSync("Robin"), unopened])).toEqual({ kind: "unverified" });
    expect(plaintextFor("Tobias", [unopened])).toBeNull();
    expect(plaintextFor("Tobias", [inSync("Robin")], [unopened])).toBeNull();
  });

  it("still maps an echo another row explains: the text written is stored either way", () => {
    expect(storedEcho("Marisol", [decoy, unopened])).toEqual({ kind: "stored", name: "Quillon" });
  });
});

describe("the out-of-sync signal", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());
  const lines = () => warn.mock.calls.map((c: unknown[]) => JSON.parse(String(c[0])) as Record<string, string>);

  it("logs a fixed code, the site and the outcome whenever the written name is not the model's", () => {
    const empty: EchoSource = { openedName: "Marisol", openedAliases: [], storedName: "", storedAliases: [] };
    expect(writtenNameFor("analyze", "Tobias", [inSync("Robin")])).toBe("Tobias");
    expect(writtenNameFor("analyze", "Robin", [inSync("Robin")])).toBe("Robin");
    expect(writtenNameFor("analyze", "Marisol", [decoy])).toBe("Quillon");
    expect(writtenNameFor("detect_persons", "Marisol", [empty])).toBeNull();
    expect(writtenNameFor("detect_persons", "Mari", [inSync("Robin")], [decoy])).toBeNull();
    expect(writtenNameFor("detect_duplicates", "Tobias", [unopened])).toBeNull();
    expect(lines()).toEqual([
      expect.objectContaining({ code: NAME_ECHO_OUT_OF_SYNC, site: "analyze", outcome: "mapped" }),
      expect.objectContaining({ code: NAME_ECHO_OUT_OF_SYNC, site: "detect_persons", outcome: "withheld" }),
      expect.objectContaining({ code: NAME_ECHO_OUT_OF_SYNC, site: "detect_persons", outcome: "withheld" }),
      expect.objectContaining({ code: NAME_ECHO_OUT_OF_SYNC, site: "detect_duplicates", outcome: "unverified" }),
    ]);
    expect(JSON.stringify(lines())).not.toMatch(/Marisol|Mari|Quillon|Tobias|Robin/);
  });

  it("echoVerdict logs the same way for the stages that only drop or fall back", () => {
    expect(echoVerdict("detect_rename_candidates", "Tobias", [inSync("Robin")])).toEqual({ kind: "free" });
    expect(echoVerdict("detect_rename_candidates", "Mari", [decoy])).toEqual({ kind: "stored", name: "Quillon" });
    expect(echoVerdict("detect_duplicates", "Tobias", [unopened])).toEqual({ kind: "unverified" });
    expect(lines()).toEqual([
      expect.objectContaining({ code: NAME_ECHO_OUT_OF_SYNC, site: "detect_rename_candidates", outcome: "mapped" }),
      expect.objectContaining({ code: NAME_ECHO_OUT_OF_SYNC, site: "detect_duplicates", outcome: "unverified" }),
    ]);
  });
});

describe("the loaders mark a row whose sealed copy did not open", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    resetOpenerReportsForTests();
  });
  afterEach(() => warn.mockRestore());

  const held = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  const missing = KeySet.fromDek(FIXED_DEK, USER_A, 2);
  const deps = {
    enabled: true,
    keysFor: async (_: string, version: number) => {
      if (version === 1) return held;
      throw new KeyNotFoundError(version);
    },
  };
  const sealed = (keys: KeySet, table: "parts" | "persons", name: string) =>
    sealText(keys, { table, column: "name" }, name);

  it("parts", async () => {
    const db = async () => [
      { name: "Quillon", name_enc: sealed(held, "parts", "Marisol"), name_aliases: [], name_aliases_enc: null },
      { name: "Robin", name_enc: sealed(missing, "parts", "Wren"), name_aliases: [], name_aliases_enc: null },
    ];
    const sources = await loadPartEchoSources(db, USER_A, deps);
    expect(sources.map((s) => [s.openedName, s.storedName, s.unopened])).toEqual([
      ["Marisol", "Quillon", false],
      ["Robin", "Robin", true],
    ]);
    expect(plaintextFor("Tobias", sources)).toBeNull();
  });

  it("persons, through the roster", async () => {
    const row = (id: string, name: string, enc: Uint8Array) => ({
      id, name, name_enc: enc, name_aliases: [], name_aliases_enc: null, relationship: null, relationship_enc: null,
      relationship_set_by: "model", kind: "person", frequency: 1, last_mentioned_us: "1", updated_at: "t0",
    });
    const tx = async () => [row("a", "Quillon", sealed(held, "persons", "Marisol")), row("b", "Robin", sealed(missing, "persons", "Wren"))];
    const roster = await loadPersonRoster(tx as never, USER_A, deps);
    expect(echoSourcesOf(roster).map((s) => s.unopened)).toEqual([false, true]);
  });

  it("persons: a relationship that does not open leaves the row's opened name trusted", async () => {
    // KNOWN SUBJECTS showed the name, which opened; the relationship says nothing about it.
    const tx = async () => [
      {
        id: "a", name: "Quillon", name_enc: sealed(held, "persons", "Marisol"), name_aliases: [], name_aliases_enc: null,
        relationship: "friend", relationship_enc: sealText(missing, { table: "persons", column: "relationship" }, "sister"),
        relationship_set_by: "model", kind: "person", frequency: 1, last_mentioned_us: "1", updated_at: "t0",
      },
    ];
    const roster = await loadPersonRoster(tx as never, USER_A, deps);
    expect(roster.map((p) => [p.name, p.relationship, p.unopened])).toEqual([["Marisol", "friend", false]]);
    expect(plaintextFor("Tobias", echoSourcesOf(roster))).toBe("Tobias");
  });
});

describe("the loaders throw when a key may come back (GOO-1139)", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    resetOpenerReportsForTests();
  });
  afterEach(() => warn.mockRestore());

  // A transient keyring failure would otherwise fail closed and drop every new name for good.
  const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  const outage = {
    enabled: true,
    keysFor: async () => {
      throw new Error("connect ETIMEDOUT");
    },
  };
  const row = (table: "parts" | "persons") => [
    { name: "Robin", name_enc: sealText(keys, { table, column: "name" }, "Robin"), name_aliases: [], name_aliases_enc: null },
  ];

  it("parts, persons and the prompt snapshot", async () => {
    await expect(loadPartEchoSources(async () => row("parts"), USER_A, outage)).rejects.toBeInstanceOf(
      SealingKeysUnavailableError,
    );
    await expect(loadPersonEchoSources(async () => row("persons"), USER_A, outage)).rejects.toBeInstanceOf(
      SealingKeysUnavailableError,
    );
    await expect(loadPromptEchoes(async () => row("parts"), USER_A, outage)).rejects.toBeInstanceOf(
      SealingKeysUnavailableError,
    );
  });

  it("the person roster, whose names the echo check reads (GOO-1146)", async () => {
    // Keys that could not be had rethrow their load's failure (name-keys.ts): a plain read would
    // mark every sealed person unopened and drop each new name without a retry.
    const person = {
      id: "a", name: "Robin", name_enc: sealText(keys, { table: "persons", column: "name" }, "Robin"), name_aliases: [],
      name_aliases_enc: null, relationship: null, relationship_enc: null, relationship_set_by: "model", kind: "person",
      frequency: 1, last_mentioned_us: "1", updated_at: "t0",
    };
    await expect(loadPersonRoster((async () => [person]) as never, USER_A, outage)).rejects.toBeInstanceOf(
      SealingKeysUnavailableError,
    );
  });

  it("a part's description too (GOO-1146)", async () => {
    const described = [
      {
        name: "Robin", name_enc: null, name_aliases: [], name_aliases_enc: null,
        description: "Keeps watch.", description_enc: sealText(keys, { table: "parts", column: "description" }, "Keeps watch."),
      },
    ];
    await expect(loadPartEchoSources(async () => described, USER_A, outage)).rejects.toBeInstanceOf(
      SealingKeysUnavailableError,
    );
  });
});

describe("writtenDescriptionFor (GOO-1146)", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  const LONG = "w".repeat(450);
  /** A part whose sealed description opens to text its plaintext never held. */
  const described = (opened: string | null, stored: string | null, unopened = false): EchoSource => ({
    ...inSync("Robin"),
    openedDescription: opened,
    storedDescription: stored,
    descriptionUnopened: unopened,
  });

  it("leaves new model output alone, and what a stored description holds", () => {
    const sources = [described("A guard of the gate.", "Keeps watch.")];
    expect(writtenDescriptionFor("analyze", "Plans every morning.", sources)).toBe("Plans every morning.");
    expect(writtenDescriptionFor("analyze", "  keeps   WATCH. ", sources)).toBe("  keeps   WATCH. ");
    expect(writtenDescriptionFor("analyze", undefined, sources)).toBeUndefined();
  });

  it("is the identity on parts whose descriptions open to their stored text", () => {
    const sources = [described("Keeps watch.", "Keeps watch."), described(null, null)];
    for (const d of ["Keeps watch.", "keeps watch.", "Something new."]) {
      expect(writtenDescriptionFor("analyze", d, sources)).toBe(d);
    }
  });

  it("writes an echo of an opened description as the part's stored one, or nothing", () => {
    expect(writtenDescriptionFor("analyze", "a guard of the GATE.", [described("A guard of the gate.", "Keeps watch.")])).toBe(
      "Keeps watch.",
    );
    expect(writtenDescriptionFor("analyze", "A guard of the gate.", [described("A guard of the gate.", null)])).toBeUndefined();
  });

  it("catches the 400-character cut the roster block shows", () => {
    expect(writtenDescriptionFor("analyze", "w".repeat(400), [described(LONG, "Keeps watch.")])).toBe("Keeps watch.");
  });

  it("fails closed beside a description that did not open", () => {
    const sources = [described("Keeps watch.", "Keeps watch."), described("x", "Hidden.", true)];
    expect(writtenDescriptionFor("analyze", "Something new.", sources)).toBeUndefined();
    expect(writtenDescriptionFor("analyze", "keeps watch.", sources)).toBe("keeps watch.");
  });

  it("logs the outcome by code, never the text", () => {
    writtenDescriptionFor("analyze", "A guard of the gate.", [described("A guard of the gate.", "Keeps watch.")]);
    const lines = warn.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(lines.map((l: string) => JSON.parse(l))).toEqual([
      expect.objectContaining({ code: NAME_ECHO_OUT_OF_SYNC, site: "analyze", outcome: "mapped" }),
    ]);
    expect(lines.join("\n")).not.toMatch(/guard|watch/i);
  });
});

describe("loadPartEchoSources reads descriptions apart from names (GOO-1146)", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    resetOpenerReportsForTests();
  });
  afterEach(() => warn.mockRestore());

  const held = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  const missing = KeySet.fromDek(FIXED_DEK, USER_A, 2);
  const deps = {
    enabled: true,
    keysFor: async (_: string, version: number) => {
      if (version === 1) return held;
      throw new KeyNotFoundError(version);
    },
  };
  const DESC = { table: "parts", column: "description" } as const;

  it("opens the description beside its stored text; one that does not open leaves the names trusted", async () => {
    const db = async () => [
      {
        name: "Robin", name_enc: null, name_aliases: [], name_aliases_enc: null,
        description: "Keeps watch.", description_enc: sealText(held, DESC, "A guard of the gate."),
      },
      {
        name: "Wren", name_enc: null, name_aliases: [], name_aliases_enc: null,
        description: "Hidden.", description_enc: sealText(missing, DESC, "x"),
      },
    ];
    const sources = await loadPartEchoSources(db, USER_A, deps);
    expect(sources.map((s) => [s.openedDescription, s.storedDescription, s.descriptionUnopened, s.unopened])).toEqual([
      ["A guard of the gate.", "Keeps watch.", false, false],
      ["Hidden.", "Hidden.", true, false],
    ]);
  });
});

