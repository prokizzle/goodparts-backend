import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { loadReviewEvidence } from "../../reclassify-parts.ts";
import { loadLatestTake, loadParts, loadPersons } from "../../resynthesis.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 step 9b (GOO-1120): the resynthesis loaders and the reclassification pass open what
 * the sealer wrote.
 *
 * As in sealed-reads-9b.integration.test.ts, a value's `_enc` is rewritten under `app.seal_only`
 * to text its plaintext column does not hold, so a reader that returns it read the sealed copy.
 */

describeDb("sealed reads (9b): resynthesis and reclassification open sealed values", () => {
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

  async function seedPart(): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, description, summary, frequency)
      values (${id}, ${fx.userId}, 'Plain Planner', public.canonicalize_part_name('Plain Planner'), 'MANAGER',
              'plain note', 'plain profile', 1)
    `;
    return id;
  }

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("loadLatestTake opens the take's transcripts and summary", async () => {
    const id = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, source, transcript, cleaned_transcript, summary)
      values (${id}, ${fx.userId}, 'enriched', 'take', 'plain transcript', 'plain cleaned', 'plain summary')
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("entries", "transcript", id, "sealed transcript");
    await sealOnly("entries", "cleaned_transcript", id, "sealed cleaned");
    await sealOnly("entries", "summary", id, "sealed summary");

    const take = await loadLatestTake(fx.userId, withKeys());
    expect(take).toEqual({ id, transcript: "sealed transcript", cleaned_transcript: "sealed cleaned", summary: "sealed summary" });
    expect((await loadLatestTake(fx.userId, { enabled: false }))?.transcript).toBe("plain transcript");
  });

  it("loadParts and loadPersons open the names, the description and the relationship", async () => {
    const partId = await seedPart();
    const personId = randomUUID();
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, kind, relationship, frequency)
      values (${personId}, ${fx.userId}, 'Plain Sam', public.canonicalize_part_name('Plain Sam'), 'person', 'plain friend', 1)
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, "Sealed Planner");
    await sealOnly("parts", "description", partId, "sealed note");
    await sealOnly("persons", "name", personId, "Sealed Sam");
    await sealOnly("persons", "relationship", personId, "sealed sibling");

    const [part] = await loadParts(fx.userId, [partId], withKeys());
    expect(part).toMatchObject({ id: partId, name: "Sealed Planner", description: "sealed note" });
    expect(part).not.toHaveProperty("name_enc");
    const [person] = await loadPersons(fx.userId, [personId], withKeys());
    expect(person).toMatchObject({ id: personId, name: "Sealed Sam", relationship: "sealed sibling" });

    expect((await loadParts(fx.userId, [partId], { enabled: false }))[0]?.name).toBe("Plain Planner");
  });

  it("loadReviewEvidence opens the part's text and its quotes", async () => {
    const partId = await seedPart();
    const entryId = randomUUID();
    const linkId = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, source, transcript)
      values (${entryId}, ${fx.userId}, 'enriched', 'take', 'a take')
    `;
    await sql`
      insert into public.entry_parts (id, entry_id, part_id, user_id, name, quote)
      values (${linkId}, ${entryId}, ${partId}, ${fx.userId}, 'Plain Planner', 'plain quote')
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "summary", partId, "sealed profile");
    await sealOnly("entry_parts", "quote", linkId, "sealed quote");

    const evidence = await loadReviewEvidence(partId, withKeys());
    expect(evidence?.part).toMatchObject({ name: "Plain Planner", description: "plain note", summary: "sealed profile" });
    expect(evidence?.quotes).toEqual(["sealed quote"]);
    expect((await loadReviewEvidence(partId, { enabled: false }))?.quotes).toEqual(["plain quote"]);
  });
});
