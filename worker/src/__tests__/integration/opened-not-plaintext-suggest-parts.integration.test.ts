import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
}));
// A hook run once, right after the first echo read: a value changing between that read and the
// prompt's own name read.
const between = vi.hoisted(() => ({ once: null as null | (() => Promise<unknown>) }));
vi.mock("../../names/echo.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../names/echo.ts")>();
  return {
    ...actual,
    loadPartEchoSources: async (...args: Parameters<typeof actual.loadPartEchoSources>) => {
      const sources = await actual.loadPartEchoSources(...args);
      const hook = between.once;
      between.once = null;
      if (hook) await hook();
      return sources;
    },
  };
});

import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { runSuggestParts } from "../../stages/suggest-parts.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, importEntriesAs, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1146: suggest-parts shows the model the user's opened part names. A suggestion that echoes
 * one is written as that part's stored name and canonical, never as the opened text; the match
 * to the part still runs over the opened name.
 *
 * A value's `_enc` is rewritten under `app.seal_only` to a decoy its plaintext does not hold, as
 * in the sealed-reads-9b suites. Synthetic names only.
 */

const DECOY = "Decoyed";

describeDb("opened values never reach a plaintext column: suggest-parts", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });
  const nameKeys = () => ({ enabled: true, keyring });

  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  /** A part stored as "Plain Planner" whose sealed name opens to the decoy, and an imported entry. */
  async function seed(): Promise<{ partId: string; entryId: string }> {
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency)
      values (${fx.userId}, 'Plain Planner', public.canonicalize_part_name('Plain Planner'), 'MANAGER', 1)
      returning id
    `;
    const { entries } = await importEntriesAs(fx, "journal_export", [
      { text: "A synthetic page about plans.", occurred_at: "2023-03-04T09:00:00+00:00" },
    ]);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", part!.id, `${DECOY} Planner`);
    return { partId: part!.id, entryId: entries[0]!.id };
  }

  function modelSuggests(...names: string[]): void {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        suggestions: names.map((name) => ({
          name, roleCategory: "MANAGER", triggers: [], beliefs: [], quote: "about plans", confidence: 0.8,
        })),
      }),
    );
  }

  const suggestions = () =>
    sql<{ name: string; canonical_name: string; existing_part_id: string | null }[]>`
      select name, canonical_name, existing_part_id from public.part_suggestions
       where user_id = ${fx.userId} order by name
    `;

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    between.once = null;
    vi.mocked(chat).mockReset();
    await teardown(fx);
  });

  it("writes an echo of a part's opened name as its stored name and canonical, still matched to the part", async () => {
    const { partId, entryId } = await seed();
    modelSuggests(`${DECOY} Planner`, "Fresh Voice");

    await runSuggestParts(
      { entryId, userId: fx.userId, transcript: "a page", cleanedTranscript: null, importSourceKind: "journal_export" },
      withKeys(),
      nameKeys(),
    );

    const [canonical] = await sql<{ c: string }[]>`select public.canonicalize_part_name('Plain Planner') as c`;
    const [fresh] = await sql<{ c: string }[]>`select public.canonicalize_part_name('Fresh Voice') as c`;
    expect(await suggestions()).toEqual([
      { name: "Fresh Voice", canonical_name: fresh!.c, existing_part_id: null },
      { name: "Plain Planner", canonical_name: canonical!.c, existing_part_id: partId },
    ]);
  });

  it("still writes the stored name when the part is deleted while the model answers", async () => {
    const { partId, entryId } = await seed();
    vi.mocked(chat).mockImplementation(async () => {
      // delete_part takes the account lock but does not advance the content epoch.
      await sql`delete from public.parts where id = ${partId}`;
      return JSON.stringify({
        suggestions: [{ name: `${DECOY} Planner`, roleCategory: "MANAGER", triggers: [], beliefs: [], quote: "about plans", confidence: 0.8 }],
      });
    });

    await runSuggestParts(
      { entryId, userId: fx.userId, transcript: "a page", cleanedTranscript: null, importSourceKind: "journal_export" },
      withKeys(),
      nameKeys(),
    );

    expect((await suggestions()).map((r) => r.name)).toEqual(["Plain Planner"]);
  });

  it("checks against the prompt's parts when the write-time keys fail for now, instead of failing the entry", async () => {
    const { partId, entryId } = await seed();
    modelSuggests(`${DECOY} Planner`, "Fresh Voice");
    // The prompt read opened the names through the shared keyring; the name keys, loaded before the
    // lock, then fail for a reason that may pass. post-enrichment never retries, so throwing here
    // would lose the entry's suggestions for good.
    const outage = {
      currentKeys: async () => {
        throw new Error("connect ETIMEDOUT");
      },
      liveVersions: async () => [],
      keysFor: async () => {
        throw new Error("connect ETIMEDOUT");
      },
    };

    await runSuggestParts(
      { entryId, userId: fx.userId, transcript: "a page", cleanedTranscript: null, importSourceKind: "journal_export" },
      withKeys(),
      { enabled: true, keyring: outage },
    );

    expect((await suggestions()).map((r) => [r.name, r.existing_part_id])).toEqual([
      ["Fresh Voice", null],
      ["Plain Planner", partId],
    ]);
  });

  const run = (entryId: string) =>
    runSuggestParts(
      { entryId, userId: fx.userId, transcript: "a page", cleanedTranscript: null, importSourceKind: "journal_export" },
      withKeys(),
      nameKeys(),
    );

  it("catches a name sealed anew between the echo read and the prompt's names, with the lock's keys down", async () => {
    const { partId, entryId } = await seed();
    between.once = () => sealOnly("parts", "name", partId, `${DECOY} Planner Two`);
    modelSuggests(`${DECOY} Planner Two`);
    // Settlement then checks against the prompt's reads alone (its own read cannot open).
    const down = async () => {
      throw new Error("connect ETIMEDOUT");
    };

    await runSuggestParts(
      { entryId, userId: fx.userId, transcript: "a page", cleanedTranscript: null, importSourceKind: "journal_export" },
      withKeys(),
      { enabled: true, keyring: { currentKeys: down, liveVersions: async () => [], keysFor: down } },
    );

    expect((await suggestions()).map((r) => r.name)).toEqual(["Plain Planner"]);
  });

  it("checks a long opened name the model copied whole, before the parser cuts it to 60 characters", async () => {
    const { partId, entryId } = await seed();
    const long = `${DECOY} ${"Planner ".repeat(9)}`.trim();
    expect(long.length).toBeGreaterThan(60);
    await sealOnly("parts", "name", partId, long);
    modelSuggests(long);

    await run(entryId);

    expect((await suggestions()).map((r) => r.name)).toEqual(["Plain Planner"]);
  });

  it("skips an echo whose stored name is past the suggestion's 60 characters, and keeps the rest", async () => {
    const { partId, entryId } = await seed();
    const longStored = `Plain ${"Planner ".repeat(9)}`.trim();
    expect(longStored.length).toBeGreaterThan(60);
    await sql`update public.parts set name = ${longStored}, canonical_name = public.canonicalize_part_name(${longStored}) where id = ${partId}`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, `${DECOY} Planner`);
    modelSuggests(`${DECOY} Planner`, "Fresh Voice");

    await run(entryId);

    expect((await suggestions()).map((r) => r.name)).toEqual(["Fresh Voice"]);
  });

  it("skips a cut name that echoes an opened name whose stored name is past 60 characters", async () => {
    const { partId, entryId } = await seed();
    const longStored = `Plain ${"Planner ".repeat(9)}`.trim();
    await sql`update public.parts set name = ${longStored}, canonical_name = public.canonicalize_part_name(${longStored}) where id = ${partId}`;
    await sealUser(sql, keyring, fx.userId);
    // Exactly 60 characters: the parser's cut of the model's longer, new name lands on it.
    const opened = `${DECOY} ${"x".repeat(60 - DECOY.length - 1)}`;
    expect(opened.length).toBe(60);
    await sealOnly("parts", "name", partId, opened);
    modelSuggests(`${opened} and more words`, "Fresh Voice");

    await run(entryId);

    expect((await suggestions()).map((r) => r.name)).toEqual(["Fresh Voice"]);
  });
});

