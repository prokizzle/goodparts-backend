import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
}));

import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { EXTRACTOR_VERSION } from "../../part-suggestions/types.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import type { NameKeysDeps } from "../../sealing/name-keys.ts";
import { resetSealedOnlyReportsForTests } from "../../sealing/sealed-only.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { withTaintScope } from "../../sealing/taint.ts";
import { runSuggestParts } from "../../stages/suggest-parts.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, importEntriesAs, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1155 (decision 031): suggest-parts' prompt shows the user's opened part names, so a tainted
 * run's drafts are model output that may carry opened text. Their prose never reaches a plaintext
 * column:
 *
 * - An open suggestion keeps its name (the echo check, GOO-1146), role, confidence and the entry
 *   in its evidence, and the draft's description, lists and quote are withheld: confirm copies
 *   them into the part in SQL, which cannot carry a sealed copy across columns.
 * - A suggestion the user already confirmed links the entry with its quote sealed-only, and the
 *   draft's lists join the part's sealed copies alone. Without keys nothing of them is written.
 *
 * The run is tainted the way the sealed-reads suites do it: a sealed copy rewritten under
 * `app.seal_only` to a decoy its plaintext does not hold. Each run is in its own taint scope, as
 * processPostEnrichment runs it. Synthetic names only.
 */

describeDb("suggest-parts writes a tainted run's drafts without their prose in plaintext", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });
  const nameKeys = () => ({ enabled: true, keyring });
  const down = async () => {
    throw new Error("connect ETIMEDOUT");
  };
  const keysDown = (): NameKeysDeps => ({ enabled: true, keyring: { currentKeys: down, liveVersions: async () => [], keysFor: down } });

  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  async function open(table: SealedTableName, column: string, value: Uint8Array | null): Promise<string | null> {
    if (value === null) return null;
    return openText(await keyring.currentKeys(fx.userId), { table, column }, value);
  }

  function modelSuggests(name: string, extra: Record<string, unknown> = {}): void {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        suggestions: [{
          name, roleCategory: "MANAGER", description: "keeps the plans tidy", triggers: ["deadlines"],
          beliefs: ["rest is lazy"], quote: "about plans", confidence: 0.8, ...extra,
        }],
      }),
    );
  }

  const run = (entryId: string, nameKeysDeps: NameKeysDeps = nameKeys()) =>
    withTaintScope(() =>
      runSuggestParts(
        { entryId, userId: fx.userId, transcript: "a page", cleanedTranscript: null, importSourceKind: "journal_export" },
        withKeys(),
        nameKeysDeps,
      ),
    );

  /**
   * A sealed part stored as "Plain Planner", and an import of two entries; `decoy` taints the
   * part's name, which the prompt shows.
   */
  async function seedOpen(decoy: boolean): Promise<{ entryId: string; laterEntryId: string; taint(): Promise<void> }> {
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency)
      values (${fx.userId}, 'Plain Planner', public.canonicalize_part_name('Plain Planner'), 'MANAGER', 1)
      returning id
    `;
    const { entries } = await importEntriesAs(fx, "journal_export", [
      { text: "A synthetic page about plans, and how the planner kept every list tidy.", occurred_at: "2023-03-04T09:00:00+00:00" },
      { text: "Another synthetic page, where the plans slipped and the lists grew long.", occurred_at: "2023-03-05T09:00:00+00:00" },
    ]);
    await sealUser(sql, keyring, fx.userId);
    const taint = () => sealOnly("parts", "name", part!.id, "Decoy Planner");
    if (decoy) await taint();
    return { entryId: entries[0]!.id, laterEntryId: entries[1]!.id, taint };
  }

  type SuggestionRow = {
    name: string;
    role_category: string;
    description: string | null;
    description_enc: Uint8Array | null;
    triggers: string[] | null;
    triggers_enc: Uint8Array | null;
    beliefs: string[] | null;
    beliefs_enc: Uint8Array | null;
    evidence: { entry_id: string; quote: string | null }[];
  };
  const suggestion = async (name: string) =>
    (
      await sql<SuggestionRow[]>`
        select name, role_category, description, description_enc, triggers, triggers_enc, beliefs, beliefs_enc, evidence
          from public.part_suggestions where user_id = ${fx.userId} and name = ${name}
      `
    )[0];

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    resetSealedOnlyReportsForTests();
  });

  afterEach(async () => {
    vi.mocked(chat).mockReset();
    vi.restoreAllMocks();
    await teardown(fx);
  });

  it("writes an untainted run's draft in plaintext, as before", async () => {
    const { entryId } = await seedOpen(false);
    modelSuggests("Fresh Voice");

    await run(entryId);

    expect(await suggestion("Fresh Voice")).toMatchObject({
      role_category: "MANAGER",
      description: "keeps the plans tidy",
      triggers: ["deadlines"],
      beliefs: ["rest is lazy"],
      evidence: [{ entry_id: entryId, quote: "about plans" }],
    });
  });

  it("withholds a tainted draft's description, lists and quote, and keeps the suggestion", async () => {
    const { entryId } = await seedOpen(true);
    modelSuggests("Fresh Voice");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await run(entryId);

    expect(await suggestion("Fresh Voice")).toEqual({
      name: "Fresh Voice",
      role_category: "MANAGER",
      description: null,
      description_enc: null,
      triggers: [],
      triggers_enc: null,
      beliefs: [],
      beliefs_enc: null,
      evidence: [{ entry_id: entryId, quote: null }],
    });
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tainted_withheld:suggest_parts");
  });

  it("keeps what an earlier untainted entry wrote to the suggestion, and adds the tainted entry's evidence", async () => {
    const { entryId, laterEntryId, taint } = await seedOpen(false);
    modelSuggests("Fresh Voice");
    await run(entryId);
    await taint();
    modelSuggests("Fresh Voice", { description: "a second reading", triggers: ["noise"], quote: "another page" });

    await run(laterEntryId);

    expect(await suggestion("Fresh Voice")).toMatchObject({
      description: "keeps the plans tidy",
      triggers: ["deadlines"],
      beliefs: ["rest is lazy"],
      evidence: [{ entry_id: entryId, quote: "about plans" }, { entry_id: laterEntryId, quote: null }],
    });
  });

  /**
   * A sealed part the user confirmed a suggestion onto, and a second entry of the same import
   * naming it. The part's name (which the prompt shows) and its triggers' sealed copies are decoys.
   */
  async function seedConfirmed(): Promise<{ partId: string; entryId: string; suggestionId: string }> {
    const partId = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, triggers, beliefs)
      values (${partId}, ${fx.userId}, 'The Critic', public.canonicalize_part_name('The Critic'), 'MANAGER', 1,
              '{plain praise}', '{plain belief}')
    `;
    const text = "The critic would not let me rest, and deadlines made it worse.";
    const { importId, entries } = await importEntriesAs(fx, "journal_export", [
      { text, occurred_at: "2023-03-04T09:00:00+00:00" },
      { text: `${text} Again.`, occurred_at: "2023-03-05T09:00:00+00:00" },
    ]);
    const [runRow] = await sql<{ id: string }[]>`
      insert into public.part_suggestion_runs (user_id, source_kind, import_id, entry_count, extractor_version)
      values (${fx.userId}, 'journal_export', ${importId}, 2, ${EXTRACTOR_VERSION}) returning id
    `;
    const evidence = JSON.stringify([{ entry_id: entries[0]!.id, quote: "earlier" }]);
    const [s] = await sql<{ id: string }[]>`
      insert into public.part_suggestions
        (user_id, run_id, source_kind, name, canonical_name, role_category, evidence, confidence, status,
         resolved_part_id, resolved_at)
      values (${fx.userId}, ${runRow!.id}, 'journal_export', 'The Critic', 'the_critic', 'MANAGER',
              ${evidence}::text::jsonb, 0.9, 'confirmed', ${partId}, now())
      returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "triggers", partId, '["sealed praise"]');
    await sealOnly("parts", "name", partId, "The Sealed Critic");
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ suggestions: [{
      name: "The Critic", roleCategory: "MANAGER", triggers: ["deadlines"], beliefs: ["plain belief"],
      quote: "would not let me rest", confidence: 0.8,
    }] }));
    return { partId, entryId: entries[1]!.id, suggestionId: s!.id };
  }

  type PartLists = {
    triggers: string[] | null;
    triggers_enc: Uint8Array | null;
    beliefs: string[] | null;
    beliefs_enc: Uint8Array | null;
    key_version: number | null;
  };
  const partLists = async (partId: string) =>
    (await sql<PartLists[]>`
      select triggers, triggers_enc, beliefs, beliefs_enc, key_version from public.parts where id = ${partId}
    `)[0]!;
  const link = async (entryId: string, partId: string) =>
    (await sql<{ quote: string | null; quote_enc: Uint8Array | null }[]>`
      select quote, quote_enc from public.entry_parts where entry_id = ${entryId} and part_id = ${partId}
    `)[0];
  const evidenceQuotes = async (suggestionId: string) =>
    (await sql<{ evidence: { quote: string | null }[] }[]>`
      select evidence from public.part_suggestions where id = ${suggestionId}
    `)[0]!.evidence.map((e) => e.quote);

  it("links a tainted entry to a confirmed part with its quote sealed-only", async () => {
    const { partId, entryId, suggestionId } = await seedConfirmed();

    await run(entryId);

    const linked = await link(entryId, partId);
    expect(linked?.quote).toBeNull();
    expect(await open("entry_parts", "quote", linked!.quote_enc)).toBe("would not let me rest");
    expect(await evidenceQuotes(suggestionId)).toEqual(["earlier", null]);
  });

  it("joins the draft's lists to the part's sealed copies alone, leaving a list the draft adds nothing to", async () => {
    const { partId, entryId } = await seedConfirmed();
    const before = await partLists(partId);

    await run(entryId);

    const after = await partLists(partId);
    // The union is over the opened list, which holds the decoy; the plaintext is null.
    expect(after.triggers).toBeNull();
    expect(JSON.parse((await open("parts", "triggers", after.triggers_enc))!)).toEqual(["sealed praise", "deadlines"]);
    expect(after.key_version).toBe(1);
    // "plain belief" is already the part's: nothing new, so the list stays as it was.
    expect(after.beliefs).toEqual(before.beliefs);
    expect(Buffer.from(after.beliefs_enc!).equals(Buffer.from(before.beliefs_enc!))).toBe(true);
  });

  it("writes none of the draft's quote or lists when the run is tainted and the keys cannot be had", async () => {
    const { partId, entryId, suggestionId } = await seedConfirmed();
    const before = await partLists(partId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await run(entryId, keysDown());

    expect(await link(entryId, partId)).toEqual({ quote: null, quote_enc: null });
    const after = await partLists(partId);
    expect(after.triggers).toEqual(before.triggers);
    expect(Buffer.from(after.triggers_enc!).equals(Buffer.from(before.triggers_enc!))).toBe(true);
    expect(await evidenceQuotes(suggestionId)).toEqual(["earlier", null]);
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tainted_withheld:suggest_parts_lists");
  });
});
