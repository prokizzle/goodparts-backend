import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call is stubbed: it suggests nothing, so the quote-back is what the stage writes.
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
import { suggestPromptsStage } from "../../stages/suggest-prompts.ts";
import type { StageContext } from "../../stages/types.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 (GOO-1120): suggest-prompts never copies an opened value into a plaintext column.
 *
 * The quote-back prompt's `payload.quoted_snippet` is plaintext. Each appearance's sealed transcript,
 * anchor and subject name are rewritten under `app.seal_only` to decoy text the plaintext does not
 * hold. The stage may select on the opened decoys, but what it writes must be quoted from the stored
 * plaintext, and no decoy text may reach `prompts.text` or `prompts.payload`.
 */

const DECOY = "zebra decoy";
const DECOY_TRANSCRIPT = `Every Sunday the ${DECOY} rewrites the whole week before I can rest.`;
const DECOY_ANCHOR = `the ${DECOY} rewrites the whole week`;
const PLAIN_ANCHOR = "the list keeps growing";

describeDb("opened values never reach suggest-prompts' plaintext writes", () => {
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

  async function insertEntry(transcript: string, ageDays: number): Promise<string> {
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, source, transcript, created_at)
      values (${fx.userId}, 'enriched', 'take', ${transcript}, now() - make_interval(days => ${ageDays}))
      returning id
    `;
    return entry!.id;
  }

  /** Three settled takes, 40, 30 and 20 days old, whose plaintext quotes PLAIN_ANCHOR. */
  async function seedTakes(): Promise<string[]> {
    const ids: string[] = [];
    for (const age of [40, 30, 20]) ids.push(await insertEntry(`a take from ${age} days ago, when ${PLAIN_ANCHOR}`, age));
    return ids;
  }

  /** Run the stage for a fresh take, with keys, and return the prompts it wrote. */
  async function runStage(): Promise<{ type: string; text: string; payload: unknown }[]> {
    const entryId = await insertEntry("today's take", 0);
    const ctx: StageContext = { entryId, userId: fx.userId, transcript: "today's take", cleanedTranscript: null };
    await suggestPromptsStage.run(ctx, withKeys());
    return sql<{ type: string; text: string; payload: unknown }[]>`
      select type::text as type, text, payload from public.prompts where user_id = ${fx.userId} and status = 'open'
    `;
  }

  function expectPlaintextQuote(written: { type: string; text: string; payload: unknown }[]): void {
    const quoteBack = written.find((p) => p.type === "reflect");
    expect(quoteBack?.payload).toMatchObject({ source: "quote_back", quoted_snippet: PLAIN_ANCHOR });
    expect(JSON.stringify(written)).not.toContain(DECOY);
  }

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    vi.mocked(chat).mockReset().mockResolvedValue(JSON.stringify({ prompts: [] }));
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("a part's quote-back is quoted from the stored transcript and entry_parts.quote", async () => {
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency)
      values (${fx.userId}, 'The Planner', public.canonicalize_part_name('The Planner'), 'MANAGER', 3) returning id
    `;
    const entryIds = await seedTakes();
    const linkIds: string[] = [];
    for (const entryId of entryIds) {
      const [link] = await sql<{ id: string }[]>`
        insert into public.entry_parts (entry_id, user_id, part_id, name, role_category, quote)
        values (${entryId}, ${fx.userId}, ${part!.id}, 'The Planner', 'MANAGER', ${PLAIN_ANCHOR}) returning id
      `;
      linkIds.push(link!.id);
    }
    await sealUser(sql, keyring, fx.userId);
    for (const id of entryIds) await sealOnly("entries", "transcript", id, DECOY_TRANSCRIPT);
    for (const id of linkIds) await sealOnly("entry_parts", "quote", id, DECOY_ANCHOR);
    await sealOnly("parts", "name", part!.id, `The ${DECOY}`);

    expectPlaintextQuote(await runStage());
  });

  it("a person's quote-back is quoted from the stored transcript and entry_persons.context", async () => {
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, frequency)
      values (${fx.userId}, 'Robin', public.canonicalize_part_name('Robin'), 'person', 3) returning id
    `;
    const entryIds = await seedTakes();
    const mentionIds: string[] = [];
    for (const entryId of entryIds) {
      const [mention] = await sql<{ id: string }[]>`
        insert into public.entry_persons (entry_id, user_id, person_id, name, context)
        values (${entryId}, ${fx.userId}, ${person!.id}, 'Robin', ${PLAIN_ANCHOR}) returning id
      `;
      mentionIds.push(mention!.id);
    }
    await sealUser(sql, keyring, fx.userId);
    for (const id of entryIds) await sealOnly("entries", "transcript", id, DECOY_TRANSCRIPT);
    for (const id of mentionIds) await sealOnly("entry_persons", "context", id, DECOY_ANCHOR);
    await sealOnly("persons", "name", person!.id, `Robin ${DECOY}`);

    expectPlaintextQuote(await runStage());
  });

  it("writes no quote-back when only the opened copies hold a quote", async () => {
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency)
      values (${fx.userId}, 'The Planner', public.canonicalize_part_name('The Planner'), 'MANAGER', 3) returning id
    `;
    const entryIds: string[] = [];
    for (const age of [40, 30, 20]) entryIds.push(await insertEntry(`a take from ${age} days ago`, age));
    const linkIds: string[] = [];
    for (const entryId of entryIds) {
      const [link] = await sql<{ id: string }[]>`
        insert into public.entry_parts (entry_id, user_id, part_id, name, role_category, quote)
        values (${entryId}, ${fx.userId}, ${part!.id}, 'The Planner', 'MANAGER', 'no such words') returning id
      `;
      linkIds.push(link!.id);
    }
    await sealUser(sql, keyring, fx.userId);
    for (const id of entryIds) await sealOnly("entries", "transcript", id, DECOY_TRANSCRIPT);
    for (const id of linkIds) await sealOnly("entry_parts", "quote", id, DECOY_ANCHOR);

    const written = await runStage();
    expect(written.find((p) => p.type === "reflect")).toBeUndefined();
    expect(JSON.stringify(written)).not.toContain(DECOY);
    // Live, not vacuous: before GOO-1120's fix the opened copies alone made a quote-back of DECOY_ANCHOR.
  });
});
