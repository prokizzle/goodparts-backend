import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: (raw: string) => JSON.parse(raw) }));

import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { loadMoodHistory } from "../../stages/forecast.ts";
import { revalidateActiveInsights } from "../../stages/insight-evidence.ts";
import { gateThresholds } from "../../stages/insight-gate.ts";
import { loadEntry, loadLetter } from "../../stages/reflect-entry.ts";
import {
  loadActiveInsightTitles,
  loadLatestEntry,
  loadNewestTakes,
  loadPerDayTakes,
  loadPromptParts,
  loadStoredMemory,
} from "../../stages/synthesize-memory.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 step 9b (GOO-1120): the synthesis stages (forecast, insight-evidence,
 * reflect-entry, synthesize-memory) open what the sealer wrote.
 *
 * As in sealed-reads-9b.integration.test.ts, a value's `_enc` is rewritten under `app.seal_only`
 * to text its plaintext column does not hold, so a reader that returns it read the sealed copy.
 */

describeDb("sealed reads (9b): the synthesis stages open sealed values", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });

  /** Rewrite one row's sealed copy of `column` to `text`, leaving the plaintext as it was. */
  async function sealOnly(table: SealedTableName, column: string, id: string, text: string, pk = "id"): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where ${sql(pk)} = ${id} and user_id = ${fx.userId}`;
    });
  }

  /** An enriched take, `daysAgo` days old. */
  async function seedTake(daysAgo: number, summary = "plaintext summary"): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, source, transcript, summary, themes, mood_primary, mood_score, created_at, updated_at)
      values (${id}, ${fx.userId}, 'enriched', 'take', 'words', ${summary}, ${sql.array(["plain theme"])}, 'plain mood', 4,
              now() - make_interval(days => ${daysAgo}), now())
    `;
    return id;
  }

  /**
   * An active insight citing `entryIds`, written in one transaction: an insight that commits below
   * the evidence floor is expired at commit (insights_expire_below_floor_at_commit).
   */
  async function seedInsight(entryIds: readonly string[]): Promise<string> {
    return await sql.begin(async (tx) => {
      const [insight] = await tx<{ id: string }[]>`
        insert into public.insights (user_id, type, title, body) values (${fx.userId}, 'pattern', 'plain title', 'b') returning id
      `;
      for (const entryId of entryIds) {
        await tx`insert into public.insight_entries (insight_id, entry_id, user_id) values (${insight!.id}, ${entryId}, ${fx.userId})`;
      }
      return insight!.id;
    }) as string;
  }

  async function seedPart(name: string, role: string): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency, created_at, updated_at)
      values (${id}, ${fx.userId}, ${name}, ${name.toLowerCase().replace(/\s+/g, "_")},
              ${role}::public.role_category, 'plain description', 1, now(), now())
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

  it("forecast's mood history opens mood, score and themes, and reads the plaintext while sealing is off", async () => {
    const id = await seedTake(1);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("entries", "mood_primary", id, "sealed mood");
    await sealOnly("entries", "mood_score", id, "9");
    await sealOnly("entries", "themes", id, '["sealed theme"]');

    const [row] = await loadMoodHistory(fx.userId, withKeys());
    expect(row).toMatchObject({ mood_primary: "sealed mood", mood_score: 9, themes: ["sealed theme"] });
    expect((await loadMoodHistory(fx.userId, { enabled: false }))[0]?.mood_primary).toBe("plain mood");
  });

  it("synthesize-memory's readers open memory, parts, entries and insight titles", async () => {
    const latest = await seedTake(0);
    const older = await seedTake(3);
    const evidence = [];
    for (const daysAgo of [5, 10, 15, 20, 25]) evidence.push(await seedTake(daysAgo + 30));
    const partId = await seedPart("Plain Part", "MANAGER");
    await sql`
      insert into public.memory (user_id, summary, key_insights, recurring_themes, trigger_patterns)
      values (${fx.userId}, 'plain memory', array['k'], array['plain'], array['plain'])
    `;
    const insightId = await seedInsight([latest, older, ...evidence]);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("memory", "summary", fx.userId, "sealed memory", "user_id");
    await sealOnly("memory", "recurring_themes", fx.userId, '["sealed recurring"]', "user_id");
    await sealOnly("memory", "trigger_patterns", fx.userId, '["sealed trigger"]', "user_id");
    await sealOnly("parts", "name", partId, "Sealed Part");
    await sealOnly("entries", "summary", latest, "sealed latest");
    await sealOnly("entries", "summary", older, "sealed older");
    await sealOnly("entries", "themes", older, '["sealed theme"]');
    await sealOnly("insights", "title", insightId, "sealed title");

    expect(await loadStoredMemory(fx.userId, withKeys())).toMatchObject({
      summary: "sealed memory", recurring_themes: ["sealed recurring"], trigger_patterns: ["sealed trigger"],
    });
    expect((await loadPromptParts(fx.userId, withKeys())).map((p) => p.name)).toEqual(["Sealed Part"]);
    expect((await loadLatestEntry(latest, fx.userId, withKeys()))?.summary).toBe("sealed latest");
    const sealedOlder = { id: older, summary: "sealed older", themes: ["sealed theme"] };
    expect((await loadNewestTakes(fx.userId, latest, withKeys())).find((r) => r.id === older)).toMatchObject(sealedOlder);
    expect((await loadPerDayTakes(fx.userId, latest, withKeys())).find((r) => r.id === older)).toMatchObject(sealedOlder);
    expect(await loadActiveInsightTitles(sql, fx.userId, withKeys())).toEqual(["sealed title"]);

    expect(await loadStoredMemory(fx.userId, { enabled: false })).toMatchObject({
      summary: "plain memory", trigger_patterns: ["plain"],
    });
  });

  it("revalidateActiveInsights hands a survivor its opened title", async () => {
    const ids = [];
    for (const daysAgo of [1, 5, 10, 15, 20, 25]) ids.push(await seedTake(daysAgo));
    const insightId = await seedInsight(ids);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("insights", "title", insightId, "sealed title");

    const { survivors } = await revalidateActiveInsights(sql, fx.userId, gateThresholds(ids.length), null, withKeys());
    expect(survivors.map((s) => s.title)).toEqual(["sealed title"]);
  });

  it("reflect-entry opens the entry's parts and matches a typed letter addressee on the opened roster name", async () => {
    const entryId = await seedTake(0);
    const partId = await seedPart("Plain Exile", "EXILE");
    const [ep] = await sql<{ id: string }[]>`
      insert into public.entry_parts (entry_id, part_id, user_id, name, role_category, quote, stance)
      values (${entryId}, ${partId}, ${fx.userId}, 'plain name', 'EXILE'::public.role_category, 'plain quote', 'observing')
      returning id
    `;
    await sql`
      update public.entries set letter_kind = 'to_part', letter_part_id = null, letter_addressee_name = 'plain addressee'
       where id = ${entryId}
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("entry_parts", "name", ep!.id, "Sealed Name");
    await sealOnly("entry_parts", "quote", ep!.id, "sealed quote");
    await sealOnly("parts", "description", partId, "sealed description");
    // The roster part is "The Kid" only in its sealed copy, and so is the typed addressee: a SQL
    // match on the plaintext would find nothing.
    await sealOnly("parts", "name", partId, "The Kid");
    await sealOnly("entries", "letter_addressee_name", entryId, " the kid ");

    const loaded = await loadEntry(entryId, withKeys());
    expect(loaded?.parts).toMatchObject([{ name: "Sealed Name", quote: "sealed quote", description: "sealed description" }]);

    const letter = await loadLetter(entryId, withKeys());
    expect(letter?.letter).toEqual({ kind: "to_part", name: "the kid" });
    expect(letter).toMatchObject({ partRoleCategory: "EXILE", partConsent: null, partUnresolved: false });

    expect((await loadLetter(entryId, { enabled: false }))?.partRoleCategory).toBeNull();
  });

  it("reflect-entry names a to_person letter's addressee from the person's opened name", async () => {
    const entryId = await seedTake(0);
    const personId = randomUUID();
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, kind, frequency)
      values (${personId}, ${fx.userId}, 'Plain Sam', public.canonicalize_part_name('Plain Sam'), 'person', 1)
    `;
    await sql`
      update public.entries set letter_kind = 'to_person', letter_person_id = ${personId},
                                letter_addressee_name = 'Plain Sam'
       where id = ${entryId}
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("persons", "name", personId, "Sealed Sam");

    expect((await loadLetter(entryId, withKeys()))?.letter).toEqual({ kind: "to_person", name: "Sealed Sam" });
    expect((await loadLetter(entryId, { enabled: false }))?.letter).toEqual({ kind: "to_person", name: "Plain Sam" });
  });
});
