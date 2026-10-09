import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { nameBlindIndex } from "../../crypto/blind-index.ts";
import { sealText } from "../../crypto/field.ts";
import type { Keyring } from "../../crypto/keyring.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { sql } from "../../db.ts";
import { createSealedCodec, openRows } from "../../vault/codec.ts";
import { PART_SHAPE } from "../../vault/queries.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * The expand migration's storage against the real crypto (decision 031 step 5, GOO-1026).
 *
 * pgTAP (encryption_expand_test.sql) checks the CHECKs with hand-built byte strings. This file
 * closes the loop with what step 6 will actually write: a value from `sealText` and an index from
 * `nameBlindIndex` are accepted as written, the vault codec opens the row it reads back from its
 * `<column>_enc` sibling and `key_version`, and a header that disagrees with key_version is
 * refused. The DEK is random and in memory; no KMS is involved.
 */

describeDb("encryption expand: sealed values from the worker crypto", () => {
  let fx: Fixture;
  let partId: string;
  let keys: KeySet;
  let keysV2: KeySet;

  beforeAll(async () => {
    fx = await seedUser();
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, description)
      values (${fx.userId}, 'Synthetic Planner', 'synthetic planner', 'keeps lists of everything')
      returning id
    `;
    partId = (part as { id: string }).id;
    const dek = randomBytes(32);
    keys = KeySet.fromDek(dek, fx.userId, 1);
    keysV2 = KeySet.fromDek(dek, fx.userId, 2);
  });

  afterAll(async () => {
    await teardown(fx);
  });

  it("accepts what seal and the blind index produce, and the vault codec opens it", async () => {
    const descriptionEnc = sealText(keys, { table: "parts", column: "description" }, "keeps lists of everything");
    const nameEnc = sealText(keys, { table: "parts", column: "name" }, "Synthetic Planner");
    const nameBidx = nameBlindIndex(keys, "parts.name", "Synthetic Planner");
    expect(nameBidx?.length).toBe(16);

    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`
        update public.parts
           set description_enc = ${descriptionEnc}, name_enc = ${nameEnc}, name_bidx = ${nameBidx},
               key_version = ${keys.version}
         where id = ${partId}
      `;
    });

    const [row] = await sql<Record<string, unknown>[]>`
      select id, name, canonical_name, description, summary,
             '\\x' || encode(name_enc, 'hex') as name_enc,
             '\\x' || encode(description_enc, 'hex') as description_enc,
             key_version
        from public.parts where id = ${partId}
    `;
    const keyring = { keysForField: async () => keys } as unknown as Keyring;
    const opened = await openRows(createSealedCodec(keyring), PART_SHAPE, fx.userId, row);
    expect(opened).toMatchObject({ name: "Synthetic Planner", description: "keeps lists of everything" });
    expect(opened).not.toHaveProperty("description_enc");
    expect(opened).not.toHaveProperty("key_version");
  });

  it("refuses a sealed value whose header version disagrees with key_version", async () => {
    const v2 = sealText(keysV2, { table: "parts", column: "summary" }, "a summary");
    await expect(
      sql.begin(async (tx) => {
        await tx`select set_config('app.part_corrections', 'rpc', true)`;
        await tx`update public.parts set summary = 'a summary', summary_enc = ${v2} where id = ${partId}`;
      }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("nulls the stale sealed copy when a plaintext-only writer edits the column", async () => {
    await sql`update public.parts set description_set_by = 'model' where id = ${partId}`;
    await sql`update public.parts set description = 'now keeps fewer lists' where id = ${partId}`;
    const [row] = await sql<{ description_enc: Buffer | null; name_enc: Buffer | null; key_version: number | null }[]>`
      select description_enc, name_enc, key_version from public.parts where id = ${partId}
    `;
    expect(row?.description_enc).toBeNull();
    expect(row?.name_enc).not.toBeNull();
    expect(row?.key_version).toBe(1);
  });

});
