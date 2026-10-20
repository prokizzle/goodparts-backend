import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { createSealedCodec } from "../../vault/codec.ts";
import { openExport } from "../../vault/export.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1153: the export the vault sends is export_account_data_sealed()'s document with every sealed
 * value opened under the caller's key (vault/export.ts). A sealed-only value (plaintext null,
 * `_enc` set: the vault's sealed writes, a tainted model answer) exports as what it holds. In
 * sync, the opened export is export_account_data()'s exactly. The database, the sealer and the
 * RPC are real; the keyring runs on in-memory KMS and key-store fakes. Synthetic names only.
 */

describeDb("the export opens sealed values (GOO-1153)", () => {
  let fx: Fixture;
  let keyring: Keyring;

  /** The caller's document from `fn`, called as the caller would through PostgREST. */
  async function exportAs(fn: "export_account_data" | "export_account_data_sealed"): Promise<Record<string, unknown>> {
    const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
    return (await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      const [row] =
        fn === "export_account_data"
          ? await tx<{ doc: Record<string, unknown> }[]>`select public.export_account_data() as doc`
          : await tx<{ doc: Record<string, unknown> }[]>`select public.export_account_data_sealed() as doc`;
      return row!.doc;
    })) as Record<string, unknown>;
  }

  /** Rewrite one row's sealed copy of `column` to `bytes`, leaving the plaintext as it is. */
  async function sealOnly(table: string, column: string, id: string, bytes: Uint8Array): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${bytes} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  const opened = async () => openExport(createSealedCodec(keyring), fx.userId, await exportAs("export_account_data_sealed"));

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("exports a sealed-only value as what it holds", async () => {
    const entryId = randomUUID();
    await sql`insert into public.entries (id, user_id, transcript, summary) values (${entryId}, ${fx.userId}, 'Plain words.', null)`;
    await sealUser(sql, keyring, fx.userId);
    const keys = await keyring.currentKeys(fx.userId);
    await sealOnly("entries", "summary", entryId, sealText(keys, { table: "entries", column: "summary" }, "A sealed-only summary."));

    const { document, unreadable } = await opened();

    expect(unreadable).toEqual([]);
    const [entry] = document.entries as Record<string, unknown>[];
    expect(entry?.summary).toBe("A sealed-only summary.");
    expect(entry?.transcript).toBe("Plain words.");
    expect(Object.keys(entry ?? {}).filter((k) => k.endsWith("_enc") || k === "key_version")).toEqual([]);
    // The plaintext export cannot open it: what the vault route exists for.
    expect(((await exportAs("export_account_data")).entries as Record<string, unknown>[])[0]?.summary).toBeNull();
  });

  it("in sync, opens to export_account_data() exactly, every sealed table included", async () => {
    const [entry, critic, exile, person, insight, prompt] = Array.from({ length: 6 }, () => randomUUID());
    await sql`
      insert into public.entries (id, user_id, transcript, cleaned_transcript, summary, title, reflection, themes,
                                  mood_primary, mood_score)
      values (${entry!}, ${fx.userId}, 'Plain words.', 'Plain clean words.', 'A plain summary.', 'A Plain Title',
              'A plain reflection.', '{rest,work}', 'calm', 6)
    `;
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, description, summary, triggers, beliefs, name_aliases)
      values (${critic!}, ${fx.userId}, 'Plain Critic', 'plain critic', 'Keeps watch.', 'Watches the drafts.',
              '{deadlines}', '{must be perfect}', '{Old Critic}'),
             (${exile!}, ${fx.userId}, 'Plain Exile', 'plain exile', null, null, '{}', '{}', '{}')
    `;
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, relationship, summary, valence)
      values (${person!}, ${fx.userId}, 'Tobias', 'tobias', 'friend', 'A steady friend.', 0.5)
    `;
    await sql`
      insert into public.entry_parts (entry_id, part_id, user_id, name, quote, sentiment)
      values (${entry!}, ${critic!}, ${fx.userId}, 'Plain Critic', 'not good enough', -0.4)
    `;
    await sql`
      insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
      values (${entry!}, ${person!}, ${fx.userId}, 'Tobias', 'called about dinner', '{Plain Critic}')
    `;
    await sql`
      insert into public.part_relationships (user_id, source_part_id, target_part_id, type, evidence)
      values (${fx.userId}, ${critic!}, ${exile!}, 'protects', 'seen together')
    `;
    await sql`
      insert into public.insights (id, user_id, type, title, body, detail_body)
      values (${insight!}, ${fx.userId}, 'pattern', 'A plain insight', 'Plain body.', 'Plain detail.')
    `;
    await sql`
      insert into public.prompts (id, user_id, type, text, payload)
      values (${prompt!}, ${fx.userId}, 'reflect', 'A plain prompt?', '{"reason": "plain"}'::jsonb)
    `;
    await sql`insert into public.memory (user_id, summary, recurring_themes) values (${fx.userId}, 'A plain memory.', '{rest}')`;
    await sql`insert into public.forecasts (user_id, mood_trajectory) values (${fx.userId}, 'steady')`;
    await sql`
      insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot)
      select ${fx.userId}, ${critic!}, ${exile!},
             jsonb_build_object('primary', to_jsonb(p), 'secondary', '{}'::jsonb, 'entry_parts', '[]'::jsonb,
                                'relationships', '[]'::jsonb, 'visits', '[]'::jsonb)
        from public.parts p where p.id = ${critic!}
    `;
    await sealUser(sql, keyring, fx.userId);
    const sealed = await sql<{ n: number }[]>`
      select count(*)::int as n from public.entries where user_id = ${fx.userId} and summary_enc is not null
    `;
    expect(sealed[0]?.n).toBe(1);

    const { document, unreadable } = await opened();
    const plain = await exportAs("export_account_data");

    expect(unreadable).toEqual([]);
    const { exported_at: _a, ...openedRest } = document;
    const { exported_at: _b, ...plainRest } = plain;
    expect(openedRest).toEqual(plainRest);
  });

  it("names a value that does not open and has no plaintext, never exporting it as empty", async () => {
    const entryId = randomUUID();
    await sql`insert into public.entries (id, user_id, transcript, summary) values (${entryId}, ${fx.userId}, 'Plain words.', null)`;
    await sealUser(sql, keyring, fx.userId);
    // Sealed for another account: it does not authenticate under this one's key.
    const other = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const stray = sealText(await other.currentKeys(randomUUID()), { table: "entries", column: "summary" }, "x");
    await sealOnly("entries", "summary", entryId, stray);

    const { document, unreadable } = await opened();

    expect(((document.entries as Record<string, unknown>[])[0] ?? {}).summary).toBeNull();
    expect(unreadable).toEqual([{ section: "entries", id: entryId, column: "summary", reason: "does_not_open" }]);
  });
});
