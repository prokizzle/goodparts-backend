import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ verify: true }));

vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
}));
// The verify step can be held back, so a test can read the sealed copy linkToConfirmed wrote
// before verify-and-repair compares it with the plaintext.
vi.mock("../../sealing/dual-verify.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sealing/dual-verify.ts")>();
  return {
    ...actual,
    verifyAndRepair: vi.fn((...args: Parameters<typeof actual.verifyAndRepair>) =>
      h.verify ? actual.verifyAndRepair(...args) : Promise.resolve([])),
  };
});

import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { unionCappedText } from "../../names/union-capped.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { resetDualVerifyReportsForTests, verifyAndRepair } from "../../sealing/dual-verify.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { EXTRACTOR_VERSION } from "../../part-suggestions/types.ts";
import { runSuggestParts } from "../../stages/suggest-parts.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, importEntriesAs, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 step 10 (GOO-1031), suggest-parts: union_capped_text's TypeScript twin, and the
 * link to a confirmed part through reconcile_part_v2 with its sealed list union and
 * verify-and-repair (GOO-1127).
 *
 * As in sealed-reads-9b.integration.test.ts, a value's `_enc` is rewritten under `app.seal_only`
 * to text its plaintext column does not hold, so a writer that unions it read the sealed copy.
 */

describeDb("union_capped_text parity (names/union-capped.ts)", () => {
  type Case = [base: (string | null)[] | null, add: (string | null)[] | null, cap: number | null];
  const many = Array.from({ length: 20 }, (_, i) => `Item ${i}`);
  const corpus: Case[] = [
    [["a", "B", ""], ["b", " c ", "A", "d"], 3],
    [["\ttab", "tab", "tab\t", "\t"], ["  tab  "], 16],
    [[" nbsp", "nbsp", "　", " em ", "em"], [" ", "\u0085"], 16],
    [["ÄRGER", "ärger", "Ärger"], ["STRASSE", "straße", "strasse"], 16],
    [["ΣΑΣ", "σας", "σασ", "ΣΑΣ ΣΑΣ"], ["σας σας"], 16],
    [["İstanbul", "i̇stanbul", "istanbul"], ["K", "k", "K"], 16],
    [["ǅ", "ǆ", "Ǆ"], ["ﬀ", "FF", "ff"], 16],
    [[null, "a", null, " ", "   "], [null], 16],
    [null, ["x"], 16],
    [["x"], null, 16],
    [null, null, 16],
    [many, many.map((s) => s.toLowerCase()), 16],
    [many, [], 30],
    [["a", "b"], ["c"], 0],
    [["a", "b"], ["c"], -2],
    [["a", "b"], ["c"], null],
    [["  lead and trail  ", "lead and trail"], ["LEAD AND TRAIL"], 16],
  ];

  it("agrees with the SQL function on every corpus case", async () => {
    for (const [base, add, cap] of corpus) {
      const [row] = await sql<{ v: string[] }[]>`
        select public.union_capped_text(${base}::text[], ${add}::text[], ${cap}::int) as v
      `;
      expect(unionCappedText(base, add, cap), JSON.stringify([base, add, cap])).toEqual(row?.v);
    }
  });
});

describeDb("suggest-parts links a confirmed part through reconcile_part_v2", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });
  const nameKeys = () => ({ enabled: true, keyring });

  /** Rewrite one row's sealed copy of `column` to `text`, leaving the plaintext as it was. */
  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  async function open(table: SealedTableName, column: string, value: Uint8Array | null): Promise<string | null> {
    if (value === null) return null;
    return openText(await keyring.currentKeys(fx.userId), { table, column }, value);
  }

  /**
   * A part, sealed, whose triggers' and name's sealed copies are decoys; a suggestion the user
   * confirmed onto it; and a second entry of the same import naming it.
   */
  async function seedConfirmed(): Promise<{ partId: string; entryId: string }> {
    const partId = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, triggers, beliefs)
      values (${partId}, ${fx.userId}, 'The Critic', public.canonicalize_part_name('The Critic'), 'MANAGER', 1,
              '{plain praise}', '{}')
    `;
    const text = "The critic would not let me rest, and deadlines made it worse.";
    const { importId, entries } = await importEntriesAs(fx, "journal_export", [
      { text, occurred_at: "2023-03-04T09:00:00+00:00" },
      { text: `${text} Again.`, occurred_at: "2023-03-05T09:00:00+00:00" },
    ]);
    const [run] = await sql<{ id: string }[]>`
      insert into public.part_suggestion_runs (user_id, source_kind, import_id, entry_count, extractor_version)
      values (${fx.userId}, 'journal_export', ${importId}, 2, ${EXTRACTOR_VERSION}) returning id
    `;
    const evidence = JSON.stringify([{ entry_id: entries[0]!.id, quote: "earlier" }]);
    await sql`
      insert into public.part_suggestions
        (user_id, run_id, source_kind, name, canonical_name, role_category, evidence, confidence, status,
         resolved_part_id, resolved_at)
      values (${fx.userId}, ${run!.id}, 'journal_export', 'The Critic', 'the_critic', 'MANAGER',
              ${evidence}::text::jsonb, 0.9, 'confirmed', ${partId}, now())
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "triggers", partId, '["sealed praise"]');
    await sealOnly("parts", "name", partId, "The Sealed Critic");
    vi.mocked(chat).mockReset().mockResolvedValue(JSON.stringify({ suggestions: [{
      name: "The Critic", roleCategory: "EXILE", triggers: ["deadlines"], beliefs: ["rest is lazy"],
      quote: "would not let me rest", confidence: 0.8,
    }] }));
    return { partId, entryId: entries[1]!.id };
  }

  async function run(entryId: string): Promise<void> {
    await runSuggestParts(
      { entryId, userId: fx.userId, transcript: "a page", cleanedTranscript: null, importSourceKind: "journal_export" },
      withKeys(),
      nameKeys(),
    );
  }

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    h.verify = true;
    resetDualVerifyReportsForTests();
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("calls reconcile_part_v2: the link carries its sealed quote and the opened part name", async () => {
    const { partId, entryId } = await seedConfirmed();
    await run(entryId);

    const [link] = await sql<{ name: string; name_enc: Uint8Array | null; quote_enc: Uint8Array | null; key_version: number | null }[]>`
      select name, name_enc, quote_enc, key_version from public.entry_parts where entry_id = ${entryId} and part_id = ${partId}
    `;
    // reconcile_part writes no quote_enc; v2 writes it in the insert, under the current version.
    expect(link?.key_version).toBe(1);
    expect(await open("entry_parts", "quote", link!.quote_enc)).toBe("would not let me rest");
    // The plaintext is the stored part name; the sealed copy is the part's opened one.
    expect(link?.name).toBe("The Critic");
    expect(await open("entry_parts", "name", link!.name_enc)).toBe("The Sealed Critic");
    const [part] = await sql<{ frequency: number; name: string; role_category: string }[]>`
      select frequency, name, role_category from public.parts where id = ${partId}
    `;
    expect(part).toEqual({ frequency: 2, name: "The Critic", role_category: "MANAGER" });
  });

  it("unions the lists' sealed copies over the opened stored lists, in the same statement", async () => {
    const { partId, entryId } = await seedConfirmed();
    h.verify = false;
    await run(entryId);

    const [part] = await sql<{ triggers: string[]; triggers_enc: Uint8Array | null; beliefs: string[]; beliefs_enc: Uint8Array | null }[]>`
      select triggers, triggers_enc, beliefs, beliefs_enc from public.parts where id = ${partId}
    `;
    // SQL unioned the plaintext; the worker unioned the opened copy, which holds the decoy.
    expect(part?.triggers).toEqual(["plain praise", "deadlines"]);
    expect(JSON.parse((await open("parts", "triggers", part!.triggers_enc))!)).toEqual(["sealed praise", "deadlines"]);
    expect(part?.beliefs).toEqual(["rest is lazy"]);
    expect(JSON.parse((await open("parts", "beliefs", part!.beliefs_enc))!)).toEqual(["rest is lazy"]);
  });

  it("then verifies them: the decoy's union disagrees with the plaintext and is nulled for the sealer", async () => {
    const { partId, entryId } = await seedConfirmed();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await run(entryId);

    const [part] = await sql<{ triggers: string[]; triggers_enc: Uint8Array | null; beliefs_enc: Uint8Array | null }[]>`
      select triggers, triggers_enc, beliefs_enc from public.parts where id = ${partId}
    `;
    expect(part?.triggers).toEqual(["plain praise", "deadlines"]);
    expect(part?.triggers_enc).toBeNull();
    expect(JSON.parse((await open("parts", "beliefs", part!.beliefs_enc))!)).toEqual(["rest is lazy"]);
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("dual_mismatch:parts.triggers");
    warn.mockRestore();

    // The sealer reseals it from the plaintext.
    await sealUser(sql, keyring, fx.userId);
    const [resealed] = await sql<{ triggers_enc: Uint8Array | null }[]>`select triggers_enc from public.parts where id = ${partId}`;
    expect(JSON.parse((await open("parts", "triggers", resealed!.triggers_enc))!)).toEqual(["plain praise", "deadlines"]);
  });

  it("a sealed-only list keeps its plaintext null; the union goes to its sealed copy (GOO-1146 B2b)", async () => {
    const { partId, entryId } = await seedConfirmed();
    const keys = await keyring.currentKeys(fx.userId);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set triggers = null,
                      triggers_enc = ${sealText(keys, { table: "parts", column: "triggers" }, '["sealed praise"]')}
                where id = ${partId}`;
    });
    await run(entryId);

    const [part] = await sql<{ triggers: string[] | null; triggers_enc: Uint8Array | null }[]>`
      select triggers, triggers_enc from public.parts where id = ${partId}
    `;
    expect(part?.triggers).toBeNull();
    expect(JSON.parse((await open("parts", "triggers", part!.triggers_enc))!)).toEqual(["sealed praise", "deadlines"]);
  });

  it("a list whose sealed copy does not open is left as it is, never resealed as the draft alone (GOO-1146 B2b)", async () => {
    const { partId, entryId } = await seedConfirmed();
    const other = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const stray = sealText(await other.currentKeys(randomUUID()), { table: "parts", column: "triggers" }, '["x"]');
    // Sealed-only, and its sealed copy does not open: the opened list reads as nothing.
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set triggers = null, triggers_enc = ${stray} where id = ${partId}`;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await run(entryId);
    warn.mockRestore();

    const [part] = await sql<{ triggers: string[] | null; triggers_enc: Uint8Array | null }[]>`
      select triggers, triggers_enc from public.parts where id = ${partId}
    `;
    expect(part?.triggers).toBeNull();
    expect(Buffer.from(part!.triggers_enc!)).toEqual(Buffer.from(stray));
  });

  it("a name that does not open does not stop the lists merging: only the lists' own open counts (GOO-1146 B2b review)", async () => {
    const { partId, entryId } = await seedConfirmed();
    // Lists back in sync; the name's sealed copy is another account's and does not open.
    await sealOnly("parts", "triggers", partId, '["plain praise"]');
    const other = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const stray = sealText(await other.currentKeys(randomUUID()), { table: "parts", column: "name" }, "x");
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update public.parts set name_enc = ${stray} where id = ${partId}`;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await run(entryId);
    warn.mockRestore();

    const [part] = await sql<{ triggers: string[] }[]>`select triggers from public.parts where id = ${partId}`;
    expect(part?.triggers).toEqual(["plain praise", "deadlines"]);
  });

  it("a list with a plaintext copy still merges when its sealed copy does not open (GOO-1146 B2b review)", async () => {
    const { partId, entryId } = await seedConfirmed();
    const other = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const stray = sealText(await other.currentKeys(randomUUID()), { table: "parts", column: "triggers" }, '["x"]');
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update public.parts set triggers_enc = ${stray} where id = ${partId}`;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await run(entryId);
    warn.mockRestore();

    const [part] = await sql<{ triggers: string[] }[]>`select triggers from public.parts where id = ${partId}`;
    expect(part?.triggers).toEqual(["plain praise", "deadlines"]);
  });

  it("verifyAndRepair nulls a crafted mismatch, keeps updated_at, and leaves app.seal_only unset", async () => {
    const partId = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, triggers, beliefs)
      values (${partId}, ${fx.userId}, 'Planner', 'planner', 'MANAGER', 1, '{a}', '{b}')
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "beliefs", partId, '["not b"]');
    const [before] = await sql<{ updated_at: Date }[]>`select updated_at from public.parts where id = ${partId}`;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const { repaired, mark, stamp } = await sql.begin(async (tx) => {
      const repaired = await verifyAndRepair(tx, fx.userId, "parts", partId, ["triggers", "beliefs"], withKeys());
      const [row] = await tx<{ mark: string | null; stamp: Date }[]>`
        select current_setting('app.seal_only', true) as mark, updated_at as stamp from public.parts where id = ${partId}
      `;
      // A later plaintext write in the same transaction is an ordinary edit, which S2 would refuse
      // under the mark.
      await tx`update public.parts set frequency = frequency + 1 where id = ${partId}`;
      return { repaired, mark: row?.mark ?? null, stamp: row!.stamp };
    });
    warn.mockRestore();

    expect(repaired).toEqual(["beliefs"]);
    expect(mark === null || mark === "").toBe(true);
    // The repair itself was seal-only (S3): it kept updated_at.
    expect(stamp.getTime()).toBe(before!.updated_at.getTime());
    const [after] = await sql<{ triggers_enc: Uint8Array | null; beliefs_enc: Uint8Array | null; frequency: number }[]>`
      select triggers_enc, beliefs_enc, frequency from public.parts where id = ${partId}
    `;
    expect(after?.beliefs_enc).toBeNull();
    expect(JSON.parse((await open("parts", "triggers", after!.triggers_enc))!)).toEqual(["a"]);
    expect(after?.frequency).toBe(2);
  });
});
