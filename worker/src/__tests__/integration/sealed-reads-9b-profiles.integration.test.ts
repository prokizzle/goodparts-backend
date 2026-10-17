import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
}));

import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { loadRederiveParts, rederivePartProfile } from "../../stages/rederive-part-profile.ts";
import { runSuggestParts } from "../../stages/suggest-parts.ts";
import { loadEntryParts, summarizeOnePart } from "../../stages/summarize-parts.ts";
import { loadEntryPersons, summarizePersons } from "../../stages/summarize-persons.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, importEntriesAs, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 step 9b (GOO-1120): the part and person profile stages (summarize-parts,
 * summarize-persons, rederive-part-profile, suggest-parts) open what the sealer wrote.
 *
 * As in sealed-reads-9b.integration.test.ts, a value's `_enc` is rewritten under `app.seal_only`
 * to text its plaintext column does not hold, so a reader that returns it read the sealed copy.
 */

describeDb("sealed reads (9b): the profile stages open sealed values", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let prompts: string[];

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

  async function seedEntry(): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, source, transcript)
      values (${id}, ${fx.userId}, 'enriched', 'take', 'a take')
    `;
    fx.entryIds.push(id);
    return id;
  }

  /** A part, one entry naming it, and the link carrying a quote. */
  async function seedPartWithQuote(): Promise<{ partId: string; entryId: string; linkId: string }> {
    const partId = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency)
      values (${partId}, ${fx.userId}, 'Plain Critic', public.canonicalize_part_name('Plain Critic'), 'MANAGER',
              null, 1)
    `;
    const entryId = await seedEntry();
    const linkId = randomUUID();
    await sql`
      insert into public.entry_parts (id, entry_id, part_id, user_id, name, role_category, quote, sentiment)
      values (${linkId}, ${entryId}, ${partId}, ${fx.userId}, 'Plain Critic', 'MANAGER', 'plain quote', 0.2)
    `;
    return { partId, entryId, linkId };
  }

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    prompts = [];
    vi.mocked(chat)
      .mockReset()
      .mockImplementation(async (opts: { user: string }) => {
        prompts.push(opts.user);
        return JSON.stringify({ summary: "steady", description: "shows up at work", triggers: ["deadlines"], beliefs: ["rest is lazy"] });
      });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("summarize-parts loads the part and its appearances from the sealed copies", async () => {
    const { partId, entryId, linkId } = await seedPartWithQuote();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, "Sealed Critic");
    await sealOnly("entry_parts", "quote", linkId, "sealed quote");
    await sealOnly("entry_parts", "sentiment", linkId, "-0.5");

    const [part] = await loadEntryParts(fx.userId, entryId, withKeys());
    expect(part).toMatchObject({ id: partId, name: "Sealed Critic" });
    expect(await summarizeOnePart(part!, null, undefined, { openerDeps: withKeys() })).toBe(true);
    expect(prompts[0]).toContain("PART: Sealed Critic");
    expect(prompts[0]).toContain('1. "sealed quote" [sentiment: -0.5]');

    // Sealing off: the plaintext, as before.
    expect((await loadEntryParts(fx.userId, entryId, { enabled: false }))[0]?.name).toBe("Plain Critic");
  });

  it("summarize-persons loads the person and its mentions from the sealed copies", async () => {
    const personId = randomUUID();
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, kind, relationship, frequency)
      values (${personId}, ${fx.userId}, 'Plain Sam', public.canonicalize_part_name('Plain Sam'), 'person', 'plain friend', 1)
    `;
    const entryId = await seedEntry();
    const mentionId = randomUUID();
    await sql`
      insert into public.entry_persons (id, entry_id, person_id, user_id, name, context, triggered_parts)
      values (${mentionId}, ${entryId}, ${personId}, ${fx.userId}, 'Plain Sam', 'plain context', array['Plain Critic'])
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("persons", "name", personId, "Sealed Sam");
    await sealOnly("persons", "relationship", personId, "sealed sibling");
    await sealOnly("entry_persons", "context", mentionId, "sealed context");
    await sealOnly("entry_persons", "triggered_parts", mentionId, '["Sealed Critic"]');

    const persons = await loadEntryPersons(fx.userId, entryId, withKeys());
    expect(persons).toEqual([
      { id: personId, name: "Sealed Sam", kind: "person", relationship: "sealed sibling", frequency: 1 },
    ]);
    expect(await summarizePersons(persons, null, { entryId, userId: fx.userId }, { openerDeps: withKeys() })).toEqual([]);
    expect(prompts[0]).toContain("SUBJECT: Sealed Sam");
    expect(prompts[0]).toContain("RELATIONSHIP: sealed sibling");
    expect(prompts[0]).toContain('1. "sealed context" [parts: Sealed Critic]');
  });

  it("rederive-part-profile loads the part and its quotes from the sealed copies", async () => {
    const { partId, linkId } = await seedPartWithQuote();
    await sql`update public.parts set description_set_by = 'model' where id = ${partId}`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, "Sealed Critic");
    await sealOnly("entry_parts", "quote", linkId, "sealed quote");

    const [part] = await loadRederiveParts(fx.userId, [partId], withKeys());
    expect(part).toMatchObject({ id: partId, name: "Sealed Critic", description: null, description_sealed: false });
    expect(await rederivePartProfile(part!, null, { entryId: "", userId: fx.userId }, withKeys())).toBe(true);
    expect(prompts[0]).toContain("PART: Sealed Critic");
    expect(prompts[0]).toContain('1. "sealed quote"');
    const [row] = await sql<{ description: string | null }[]>`select description from public.parts where id = ${partId}`;
    expect(row?.description).toBe("shows up at work");
  });

  it("rederive-part-profile re-checks the lists under the row lock, sealed copies included", async () => {
    const { partId, entryId } = await seedPartWithQuote();
    await sql`update public.parts set description = 'kept' where id = ${partId}`;
    const [imp] = await sql<{ id: string }[]>`
      insert into public.entry_imports (user_id, source_kind, entry_count)
      values (${fx.userId}, 'journal_export', 1) returning id
    `;
    const [run] = await sql<{ id: string }[]>`
      insert into public.part_suggestion_runs (user_id, source_kind, import_id, entry_count, extractor_version)
      values (${fx.userId}, 'journal_export', ${imp!.id}, 1, 'test') returning id
    `;
    await sql`
      insert into public.part_suggestions (run_id, user_id, source_kind, name, canonical_name, role_category, evidence,
                                           confidence, status, resolved_part_id, resolved_at)
      values (${run!.id}, ${fx.userId}, 'journal_export', 'Plain Critic', 'plain_critic', 'MANAGER',
              ${JSON.stringify([{ entry_id: entryId, quote: "plain quote" }])}::text::jsonb, 0.9, 'confirmed', ${partId}, now())
    `;
    const fence = { entryId: "", userId: fx.userId };

    // Unsealed and empty: the lists are written.
    const [part] = await loadRederiveParts(fx.userId, [partId], withKeys());
    expect(part).toMatchObject({ has_suggestion_lists: true, lists_sealed: false });
    expect(await rederivePartProfile(part!, null, fence, withKeys())).toBe(true);
    const lists = sql<{ triggers: string[] | null }[]>`select triggers from public.parts where id = ${partId}`;
    expect((await lists)[0]?.triggers).toEqual(["deadlines"]);

    // A stale read that thinks they are empty writes nothing once a sealed copy is there.
    await sql`update public.parts set triggers = '{}', beliefs = '{}' where id = ${partId}`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "triggers", partId, '["sealed trigger"]');
    expect(await rederivePartProfile({ ...part!, lists_sealed: false }, null, fence, withKeys())).toBe(false);
    const [after] = await sql<{ triggers: string[] | null }[]>`select triggers from public.parts where id = ${partId}`;
    expect(after?.triggers).toEqual([]);
  });

  it("suggest-parts asks with the opened part names, and merges into the opened suggestion", async () => {
    const partId = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
      values (${partId}, ${fx.userId}, 'Plain Planner', public.canonicalize_part_name('Plain Planner'), 'MANAGER', 1)
    `;
    const text = "The critic would not let me rest, and deadlines made it worse.";
    const { entries } = await importEntriesAs(fx, "journal_export", [
      { text, occurred_at: "2023-03-04T09:00:00+00:00" },
      { text: `${text} Again.`, occurred_at: "2023-03-05T09:00:00+00:00" },
    ]);
    const ctx = (entryId: string) => ({
      entryId, userId: fx.userId, transcript: text, cleanedTranscript: null, importSourceKind: "journal_export",
    });
    const answer = (description: string | null) =>
      JSON.stringify({ suggestions: [{ name: "The Critic", roleCategory: "MANAGER", description, triggers: ["deadlines"],
        beliefs: [], quote: "would not let me rest", confidence: 0.8 }] });
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, "Sealed Planner");

    vi.mocked(chat).mockReset().mockImplementation(async (opts: { user: string }) => {
      prompts.push(opts.user);
      return answer(null);
    });
    await runSuggestParts(ctx(entries[0]!.id), withKeys(), { enabled: true, keyring });
    expect(prompts[0]).toContain("- Sealed Planner");
    expect(prompts[0]).not.toContain("Plain Planner");

    const [suggestion] = await sql<{ id: string }[]>`select id from public.part_suggestions where user_id = ${fx.userId}`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("part_suggestions", "description", suggestion!.id, "sealed note");
    vi.mocked(chat).mockImplementation(async () => answer("a later reading"));
    await runSuggestParts(ctx(entries[1]!.id), withKeys(), { enabled: true, keyring });

    // The plaintext columns merge over the stored plaintext only, never over an opened value: the
    // first sighting had no description, so the later reading's stands. The sealed copy is the
    // sealer's to redo from that plaintext.
    const [merged] = await sql<{ description: string | null; evidence: unknown[] }[]>`
      select description, evidence from public.part_suggestions where id = ${suggestion!.id}
    `;
    expect(merged?.description).toBe("a later reading");
    expect(merged?.evidence).toHaveLength(2);
  });
});
