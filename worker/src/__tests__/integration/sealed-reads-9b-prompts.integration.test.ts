import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { CATEGORY_PROMPTS, categoryGapIntent } from "../../stages/roleCategoryGap.ts";
import {
  buildCategoryGapPrompt,
  buildQuoteBackPrompt,
  readAskedPrompts,
  readSuggestRecords,
} from "../../stages/suggest-prompts.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 step 9b (GOO-1120): suggest-prompts' readers open what the sealer wrote.
 *
 * As in sealed-reads-9b.integration.test.ts, a value's `_enc` is rewritten under `app.seal_only`
 * to text its plaintext column does not hold, so a reader that returns it read the sealed copy.
 */

const SEALED_TRANSCRIPT = "Every Sunday night the planner rewrites the whole week before I can rest.";
const SEALED_ANCHOR = "the planner rewrites the whole week";
const PLAIN_ANCHOR = "the list keeps growing";

describeDb("sealed reads (9b): suggest-prompts opens sealed values", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });

  /** Rewrite one row's sealed copy of `column` to `text`, leaving the plaintext as it was. */
  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  async function insertPart(name: string): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency)
      values (${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', 2) returning id
    `;
    return row!.id;
  }

  async function insertPrompt(type: string, status: string, text: string, payload: unknown, targetId: string | null): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority, status)
      values (${fx.userId}, ${type}::public.prompt_type, ${text}, ${targetId === null ? null : "part"}, ${targetId},
              ${payload === null ? null : JSON.stringify(payload)}::text::jsonb, 3, ${status}::public.prompt_status)
      returning id
    `;
    return row!.id;
  }

  /**
   * Three settled takes about `partId`, 40, 30 and 20 days old. Their plaintext holds its own quote,
   * PLAIN_ANCHOR, which the sealed decoys do not: the snippet a quote-back writes to the plaintext
   * payload comes from the stored plaintext (decision 031), whatever the opened copies say.
   */
  async function seedAppearances(partId: string): Promise<{ entryIds: string[]; linkIds: string[] }> {
    const entryIds: string[] = [];
    const linkIds: string[] = [];
    for (const age of [40, 30, 20]) {
      const [entry] = await sql<{ id: string }[]>`
        insert into public.entries (user_id, status, source, transcript, created_at)
        values (${fx.userId}, 'enriched', 'take', ${`a plaintext take from ${age} days ago, when ${PLAIN_ANCHOR}`},
                now() - make_interval(days => ${age}))
        returning id
      `;
      const [link] = await sql<{ id: string }[]>`
        insert into public.entry_parts (entry_id, user_id, part_id, name, role_category, quote)
        values (${entry!.id}, ${fx.userId}, ${partId}, 'The Planner', 'MANAGER', ${PLAIN_ANCHOR})
        returning id
      `;
      entryIds.push(entry!.id);
      linkIds.push(link!.id);
    }
    return { entryIds, linkIds };
  }

  async function sealAppearances({ entryIds, linkIds }: { entryIds: string[]; linkIds: string[] }): Promise<void> {
    for (const id of entryIds) await sealOnly("entries", "transcript", id, SEALED_TRANSCRIPT);
    for (const id of linkIds) await sealOnly("entry_parts", "quote", id, SEALED_ANCHOR);
  }

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("reads the parts, people and asked questions from their sealed copies", async () => {
    const partId = await insertPart("The Planner");
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, frequency, relationship)
      values (${fx.userId}, 'Robin', public.canonicalize_part_name('Robin'), 'person', 1, 'neighbour')
      returning id
    `;
    const askedId = await insertPrompt("enrich", "answered", "A plaintext question?", null, partId);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "summary", partId, "sealed summary");
    await sealOnly("persons", "relationship", person!.id, "sealed friend");
    await sealOnly("prompts", "text", askedId, "A sealed question?");

    const sealed = await readSuggestRecords(fx.userId, withKeys());
    expect(sealed.parts.map((p) => [p.name, p.summary])).toEqual([["The Planner", "sealed summary"]]);
    expect(sealed.persons.map((m) => [m.name, m.relationship])).toEqual([["Robin", "sealed friend"]]);
    expect(await readAskedPrompts(fx.userId, withKeys())).toEqual(["A sealed question?"]);

    const plain = await readSuggestRecords(fx.userId, { enabled: false });
    expect(plain.parts[0]?.summary).toBeNull();
    expect(plain.persons[0]?.relationship).toBe("neighbour");
    expect(await readAskedPrompts(fx.userId, { enabled: false })).toEqual(["A plaintext question?"]);
  });

  it("matches the category-gap history on the sealed payload and text", async () => {
    for (const n of [1, 2, 3, 4, 5, 6]) await insertPart(`Manager ${n}`);
    const gapId = await insertPrompt("gap_fill", "answered", CATEGORY_PROMPTS.EXILE[1]!, { kind: "other" }, null);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("prompts", "text", gapId, CATEGORY_PROMPTS.EXILE[0]!);
    await sealOnly("prompts", "payload", gapId, JSON.stringify(categoryGapIntent("EXILE")));

    // Sealed: the question asked is EXILE[0], under a gap payload, so the next one is offered.
    expect((await buildCategoryGapPrompt(fx.userId, withKeys()))?.text).toBe(CATEGORY_PROMPTS.EXILE[1]);
    // The plaintext row is not gap history at all.
    expect((await buildCategoryGapPrompt(fx.userId, { enabled: false }))?.text).toBe(CATEGORY_PROMPTS.EXILE[0]);
  });

  it("selects the quote-back on the sealed copies and quotes the stored plaintext", async () => {
    const partId = await insertPart("The Planner");
    const appearances = await seedAppearances(partId);
    await sealUser(sql, keyring, fx.userId);
    await sealAppearances(appearances);
    await sealOnly("parts", "name", partId, "The Sealed Planner");
    const parts = [{ id: partId, name: "The Planner", role_category: "MANAGER", description: null, summary: null, frequency: 2 }];

    const sealed = await buildQuoteBackPrompt(fx.userId, parts, randomUUID(), withKeys());
    expect(sealed?.subject.name).toBe("The Sealed Planner");
    expect(appearances.entryIds).toContain(sealed?.sourceEntryId);
    // prompts.payload is plaintext: its snippet is never quoted from an opened value.
    expect(sealed?.quotedSnippet).toBe(PLAIN_ANCHOR);
    expect(sealed?.quotedSnippet).not.toContain("rewrites");

    expect((await buildQuoteBackPrompt(fx.userId, parts, randomUUID(), { enabled: false }))?.quotedSnippet).toBe(PLAIN_ANCHOR);
  });

  // GOO-1031 PR2: quote-back history is picked by prompts.source, which the fill trigger set from
  // the payload as written. A sealed payload that says otherwise no longer decides, either way.
  it("retires a subject on its quote-back history by prompts.source, not the sealed payload", async () => {
    const partId = await insertPart("The Planner");
    const appearances = await seedAppearances(partId);
    const other = await insertPrompt("reflect", "dismissed", "What feels different about this now?", { source: "other" }, partId);
    await sealUser(sql, keyring, fx.userId);
    await sealAppearances(appearances);
    const parts = [{ id: partId, name: "The Planner", role_category: "MANAGER", description: null, summary: null, frequency: 2 }];

    // Not a quote-back, whatever its sealed payload says: the subject is still open to one.
    await sealOnly("prompts", "payload", other, JSON.stringify({ source: "quote_back" }));
    expect(await buildQuoteBackPrompt(fx.userId, parts, randomUUID(), withKeys())).not.toBeNull();

    const quoteBack = await insertPrompt("reflect", "dismissed", "What feels different about this now?", { source: "quote_back" }, partId);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("prompts", "payload", quoteBack, JSON.stringify({ source: "other" }));
    expect(await buildQuoteBackPrompt(fx.userId, parts, randomUUID(), withKeys())).toBeNull();
  });
});
