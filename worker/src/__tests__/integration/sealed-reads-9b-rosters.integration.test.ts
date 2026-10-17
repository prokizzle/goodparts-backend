import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { loadExistingParts, loadPromptContext } from "../../stages/analyze.ts";
import { loadKnownPersons } from "../../stages/detect-persons.ts";
import { loadRecentQuotes, loadRenameParts } from "../../stages/detect-rename-candidates.ts";
import { candidatePartNames } from "../../stages/map-relationships.ts";
import { loadPartsRoster } from "../../stages/parts-roster.ts";
import { loadPersonsRoster } from "../../stages/persons-roster.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 step 9b (GOO-1120): the rosters and the analysis-context readers open what the
 * sealer wrote.
 *
 * As in sealed-reads-9b.integration.test.ts, a value's `_enc` is rewritten under
 * `app.seal_only` to text its plaintext column does not hold, so a reader that returns it read
 * the sealed copy.
 */

describeDb("sealed reads (9b): rosters and analysis context open sealed values", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });

  /** Rewrite one row's sealed copy of `column` to `text`, leaving the plaintext as it was. */
  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      // parts_preserve_user_corrections puts back a part's sealed aliases otherwise, as the
      // sealer's correctionsBypass notes (columns.ts).
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  async function insertPart(name: string, extra: { aliases?: string[]; description?: string } = {}): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency, name_aliases, description)
      values (${fx.userId}, ${name}, ${name.toLowerCase().replace(/\s+/g, "_")}, 'MANAGER', 1,
              ${extra.aliases ?? []}::text[], ${extra.description ?? null})
      returning id
    `;
    return (row as { id: string }).id;
  }

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("the parts roster filters and reads on the opened aliases, name and description", async () => {
    const aliased = await insertPart("Plain Planner", { aliases: ["Old Planner"] });
    const unaliased = await insertPart("Plain Quiet");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", aliased, "Sealed Planner");
    // Plaintext has no aliases; the sealed copy does: the row is a correction.
    await sealOnly("parts", "name_aliases", unaliased, JSON.stringify(["Sealed Alias"]));
    // Plaintext has an alias; the sealed copy has none: the row is not.
    await sealOnly("parts", "name_aliases", aliased, JSON.stringify([]));

    const sealedRead = await loadPartsRoster(fx.userId, withKeys());
    expect(sealedRead.parts.map((p) => [p.name, p.name_aliases])).toEqual([["Plain Quiet", ["Sealed Alias"]]]);

    const plain = await loadPartsRoster(fx.userId, { enabled: false });
    expect(plain.parts.map((p) => [p.name, p.name_aliases])).toEqual([["Plain Planner", ["Old Planner"]]]);
  });

  it("the persons roster reads the opened name and aliases", async () => {
    const [row] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, frequency, name_aliases)
      values (${fx.userId}, 'Plain Cora', 'plain_cora', 'person', 1, ${["Kora"]}::text[])
      returning id
    `;
    const id = (row as { id: string }).id;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("persons", "name", id, "Sealed Cora");
    await sealOnly("persons", "name_aliases", id, JSON.stringify(["Sealed Kora"]));

    expect(await loadPersonsRoster(fx.userId, withKeys())).toEqual([{ name: "Sealed Cora", name_aliases: ["Sealed Kora"] }]);
    expect(await loadPersonsRoster(fx.userId, { enabled: false })).toEqual([{ name: "Plain Cora", name_aliases: ["Kora"] }]);

    // detect-persons seeds the model from the same rows (GOO-1120).
    expect(await loadKnownPersons(fx.userId, [], withKeys())).toEqual([{ name: "Sealed Cora", name_aliases: ["Sealed Kora"] }]);
    expect(await loadKnownPersons(fx.userId, [], { enabled: false })).toEqual([{ name: "Plain Cora", name_aliases: ["Kora"] }]);
  });

  it("analyze's existing parts and prompt context read the opened text", async () => {
    const partId = await insertPart("Plain Critic");
    const [prompt] = await sql<{ id: string }[]>`
      insert into public.prompts (user_id, type, text, target_kind, target_id, payload)
      values (${fx.userId}, 'reflect', 'plain question', 'part', ${partId}, ${JSON.stringify({})}::text::jsonb)
      returning id
    `;
    const promptId = (prompt as { id: string }).id;
    const entryId = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript, prompt_id)
      values (${entryId}, ${fx.userId}, 'received', 'a transcript', ${promptId})
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, "Sealed Critic");
    await sealOnly("prompts", "text", promptId, "sealed question");

    const existing = await loadExistingParts(fx.userId, false, withKeys());
    expect(existing.map((p) => p.name)).toEqual(["Sealed Critic"]);

    const context = await loadPromptContext(entryId, fx.userId, withKeys());
    expect(context).toContain('"sealed question"');
    expect(context).toContain('"Sealed Critic"');

    expect(await loadPromptContext(entryId, fx.userId, { enabled: false })).toContain('"plain question"');
  });

  it("map-relationships' candidates and detect-rename's parts and quotes read the opened text", async () => {
    const a = await insertPart("Plain One", { description: "plain description" });
    await insertPart("Plain Two");
    const entryId = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript)
      values (${entryId}, ${fx.userId}, 'received', 'a transcript')
    `;
    const [ep] = await sql<{ id: string }[]>`
      insert into public.entry_parts (entry_id, user_id, part_id, name, role_category, quote)
      values (${entryId}, ${fx.userId}, ${a}, 'Plain One', 'MANAGER', 'plain quote')
      returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", a, "Sealed One");
    await sealOnly("parts", "description", a, "sealed description");
    await sealOnly("entry_parts", "quote", (ep as { id: string }).id, "sealed quote");

    expect((await candidatePartNames(fx.userId, undefined, withKeys())).sort()).toEqual(["Plain Two", "Sealed One"]);

    const parts = await loadRenameParts(fx.userId, withKeys());
    const one = parts.find((p) => p.id === a);
    expect(one).toMatchObject({ name: "Sealed One", description: "sealed description" });

    expect(await loadRecentQuotes(fx.userId, [a], withKeys())).toEqual([{ part_id: a, quote: "sealed quote" }]);
    expect(await loadRecentQuotes(fx.userId, [a], { enabled: false })).toEqual([{ part_id: a, quote: "plain quote" }]);
  });
});
