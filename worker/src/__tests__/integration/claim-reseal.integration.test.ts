import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { blindIndex } from "../../crypto/blind-index.ts";
import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { rekeyClaim } from "../../content-key-erasure.ts";
import { sql } from "../../db.ts";
import { rehashClaimedEmbeddings } from "../../sealing/claim-rehash.ts";
import { foldClaim } from "../../sealing/claim-fold.ts";
import { resealClaimedSnapshots } from "../../sealing/claim-snapshots.ts";
import { CLAIM_RESEAL_OPENED_CODE, CLAIM_RESEAL_REFUSED_CODE, resealClaimedRows } from "../../sealing/claim-reseal.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { deleteUser, describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1154 against the real schema, guard and triggers: an anonymous account holding sealed-only
 * values (plaintext null, `_enc` set) claims into a signed-in account. The claim keeps the values
 * under the source's key and lists the rows; the claim rekey's reseal opens them under the source's
 * key and reseals the rows under the destination's, and the values open under the claimer's key.
 * Synthetic names only.
 */

describeDb("claim rekey: sealed values follow the claim (GOO-1154)", () => {
  let anon: Fixture;
  let dest: Fixture;
  let keyring: Keyring;
  let store: FakeKeyStore;
  let kms: FakeKms;
  let partId: string;
  let entryId: string;
  let errorLog: MockInstance<typeof console.error>;

  beforeEach(async () => {
    anon = await seedUser();
    dest = await seedUser();
    await sql`update auth.users set is_anonymous = true, email = null where id = ${anon.userId}`;
    store = new FakeKeyStore();
    kms = new FakeKms();
    keyring = new Keyring({ kms, store });
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, description, name_aliases)
      values (${anon.userId}, 'Synthetic Keeper', 'synthetic_keeper', 'a hidden description', array['The Keeper'])
      returning id
    `;
    partId = part!.id;
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, transcript, title, summary, status)
      values (${anon.userId}, 'a synthetic take', 'A title', 'a hidden summary', 'enriched')
      returning id
    `;
    entryId = entry!.id;
    // Seal everything under the source's key, then make the description and the summary
    // sealed-only: the plaintext goes, its sealed copy stays (as a vault write leaves it).
    // Two statements each: rule A takes down the copy of a plaintext the statement changes.
    await sealUser(sql, keyring, anon.userId);
    const [{ d }] = await sql<{ d: Buffer }[]>`select description_enc as d from public.parts where id = ${partId}`;
    const [{ s }] = await sql<{ s: Buffer }[]>`select summary_enc as s from public.entries where id = ${entryId}`;
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set description = null where id = ${partId}`;
      await tx`update public.parts set description_enc = ${d} where id = ${partId}`;
      await tx`update public.entries set summary = null where id = ${entryId}`;
      await tx`update public.entries set summary_enc = ${s} where id = ${entryId}`;
    });
  });

  afterEach(async () => {
    errorLog.mockRestore();
    for (const fx of [anon, dest]) {
      await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
      await teardown(fx);
    }
    await sql`delete from public.account_merge_claims where anon_user_id is null or anon_user_id = ${anon.userId}`;
    await sql`delete from private.claim_sealed_reowns where source_id = ${anon.userId}::uuid`;
  });

  async function claim(source: Fixture = anon): Promise<void> {
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${source.userId})`;
    const claims = JSON.stringify({ sub: dest.userId, role: "authenticated" });
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      await tx`select public.claim_anonymous_data(${token}::uuid)`;
    });
    // The source is gone with the claim; deleteUser in teardown tolerates that.
    await deleteUser(source.userId);
  }

  const partRow = async () =>
    (await sql<{ description: string | null; description_enc: Buffer | null; name_enc: Buffer; name_bidx: Buffer; key_version: number }[]>`
      select description, description_enc, name_enc, name_bidx, key_version from public.parts where id = ${partId}
    `)[0]!;
  const entryRow = async () =>
    (await sql<{ summary: string | null; summary_enc: Buffer | null; title_enc: Buffer | null; key_version: number }[]>`
      select summary, summary_enc, title_enc, key_version from public.entries where id = ${entryId}
    `)[0]!;
  const listed = async () =>
    (await sql<{ n: number }[]>`select count(*)::int as n from private.claim_sealed_reowns where source_id = ${anon.userId}::uuid`)[0]!.n;

  it("opens the sealed-only values under the claimer's key after the rekey", async () => {
    const before = await partRow();
    await claim();
    expect(await listed()).toBe(2);
    // Until the rekey, the claimed rows still hold the source's sealed values.
    expect((await partRow()).description_enc).toEqual(before.description_enc);

    const result = await resealClaimedRows(sql, keyring, anon.userId, dest.userId);

    expect(result).toMatchObject({ resealed: 2, refused: [], complete: true });
    const keys = await keyring.currentKeys(dest.userId);
    const part = await partRow();
    expect(part.description).toBeNull();
    expect(openText(keys, { table: "parts", column: "description" }, part.description_enc!)).toBe("a hidden description");
    expect(openText(keys, { table: "parts", column: "name" }, part.name_enc)).toBe("Synthetic Keeper");
    expect(Buffer.from(part.name_bidx)).toEqual(blindIndex(keys, "parts.name", "synthetic_keeper"));
    expect(part.key_version).toBe(keys.version);
    const entry = await entryRow();
    expect(openText(keys, { table: "entries", column: "summary" }, entry.summary_enc!)).toBe("a hidden summary");
    expect(openText(keys, { table: "entries", column: "title" }, entry.title_enc!)).toBe("A title");
    expect(await listed()).toBe(0);
  });

  it("the whole claim rekey leaves the value opening under the claimer's key, the source's key unused after", async () => {
    await claim();
    const keyringDeps = {
      sourceKeys: async (id: string) => Promise.all((await keyring.liveVersions(id)).map((v) => keyring.keysFor(id, v))),
      destinationKeys: (id: string) => keyring.currentKeys(id),
      openerDeps: { enabled: false },
    };
    const outcome = await rekeyClaim(
      { sourceId: anon.userId, destinationId: dest.userId },
      {
        shred: (id) => keyring.shred(id),
        claimRekey: async () => "none",
        seal: (id, deadline) => sealUser(sql, keyring, id, { deadline }),
        reseal: (source, destination, deadline) => resealClaimedRows(sql, keyring, source, destination, { deadline }),
        snapshots: (source, destination, deadline) => resealClaimedSnapshots(sql, keyring, source, destination, { deadline }),
        fold: (source, destination, deadline) => foldClaim(sql, keyring, source, destination, { deadline }),
        rehash: async (source, destination, deadline) =>
          (await rehashClaimedEmbeddings(sql, source, destination, deadline, keyringDeps)).complete,
      },
    );
    expect(outcome).toBe("erased");
    await keyring.shred(anon.userId);
    const keys = await keyring.currentKeys(dest.userId);
    expect(openText(keys, { table: "parts", column: "description" }, (await partRow()).description_enc!)).toBe("a hidden description");
    expect(openText(keys, { table: "entries", column: "summary" }, (await entryRow()).summary_enc!)).toBe("a hidden summary");
  });

  it("is a no-op on a second run", async () => {
    await claim();
    await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
    const once = await partRow();
    expect(await resealClaimedRows(sql, keyring, anon.userId, dest.userId)).toMatchObject({ resealed: 0, complete: true });
    expect((await partRow()).description_enc).toEqual(once.description_enc);
  });

  it("keeps the sealer off a listed row until the rekey reseals it", async () => {
    const before = await entryRow();
    await claim();
    // A plaintext write after the claim: rule A drops the title's stale copy, so the row is pending.
    await sql`update public.entries set title = 'A new title' where id = ${entryId}`;

    await sealUser(sql, keyring, dest.userId);

    const entry = await entryRow();
    expect(entry.title_enc).toBeNull();
    expect(entry.summary_enc).toEqual(before.summary_enc);
    await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
    const keys = await keyring.currentKeys(dest.userId);
    const resealed = await entryRow();
    expect(openText(keys, { table: "entries", column: "title" }, resealed.title_enc!)).toBe("A new title");
    expect(openText(keys, { table: "entries", column: "summary" }, resealed.summary_enc!)).toBe("a hidden summary");
  });

  it("reports a value that does not open by table and column only, and keeps the row listed", async () => {
    await claim();
    const tampered = Buffer.from((await partRow()).description_enc!);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set description_enc = ${tampered} where id = ${partId}`;
    });

    const result = await resealClaimedRows(sql, keyring, anon.userId, dest.userId);

    expect(result.refused).toEqual([{ table: "parts", column: "description" }]);
    expect(result.complete).toBe(true);
    expect(Buffer.from((await partRow()).description_enc!)).toEqual(tampered);
    expect(await listed()).toBe(1);
    const logged = errorLog.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain(CLAIM_RESEAL_REFUSED_CODE);
    for (const secret of [anon.userId, dest.userId, partId, "a hidden description"]) expect(logged).not.toContain(secret);
  });

  it("reseals plaintext columns without the source's key, and refuses only what needs it", async () => {
    await claim();
    await keyring.shred(anon.userId);

    const result = await resealClaimedRows(sql, keyring, anon.userId, dest.userId);

    expect(result.refused).toEqual(
      expect.arrayContaining([
        { table: "entries", column: "summary" },
        { table: "parts", column: "description" },
      ]),
    );
    expect(await listed()).toBe(2);
  });

  it("reseals a value the destination's own key sealed after the claim (a B2 write), and counts which key opened what", async () => {
    await claim();
    // As writeProseAnswer would (GOO-1146 B2): the destination's current key, its key version equal
    // to the source's (both 1), on the claimed row before the rekey.
    const destKeys = await keyring.currentKeys(dest.userId);
    const destSealed = sealText(destKeys, { table: "parts", column: "summary" }, "the claimer's model answer");
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set summary = null, summary_enc = ${destSealed} where id = ${partId}`;
    });
    const infoLog = vi.spyOn(console, "info").mockImplementation(() => {});

    const result = await resealClaimedRows(sql, keyring, anon.userId, dest.userId);

    expect(result).toMatchObject({ refused: [], complete: true });
    const keys = await keyring.currentKeys(dest.userId);
    const part = (await sql<{ summary_enc: Buffer; description_enc: Buffer }[]>`
      select summary_enc, description_enc from public.parts where id = ${partId}
    `)[0]!;
    expect(openText(keys, { table: "parts", column: "summary" }, part.summary_enc)).toBe("the claimer's model answer");
    expect(openText(keys, { table: "parts", column: "description" }, part.description_enc)).toBe("a hidden description");
    const counts = infoLog.mock.calls.map((c) => JSON.parse(String(c[0])));
    expect(counts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: CLAIM_RESEAL_OPENED_CODE, table: "parts", column: "summary", source: 0, destination: 1 }),
        expect.objectContaining({ code: CLAIM_RESEAL_OPENED_CODE, table: "parts", column: "description", source: 1, destination: 0 }),
      ]),
    );
    const logged = JSON.stringify(infoLog.mock.calls);
    for (const secret of [anon.userId, dest.userId, partId, "the claimer's model answer"]) expect(logged).not.toContain(secret);
    infoLog.mockRestore();
  });

  it("refuses a value neither key sealed for that column: the context is bound, a copy from another column never opens", async () => {
    await claim();
    const destKeys = await keyring.currentKeys(dest.userId);
    const elsewhere = sealText(destKeys, { table: "parts", column: "description" }, "sealed for another column");
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set summary = null, summary_enc = ${elsewhere} where id = ${partId}`;
    });

    const result = await resealClaimedRows(sql, keyring, anon.userId, dest.userId);

    expect(result.refused).toEqual([{ table: "parts", column: "summary" }]);
    expect(await listed()).toBe(1);
  });

  it("reseals a destination person that a merge gave a claimed person's sealed-only summary (merge_persons, B2)", async () => {
    const [claimed] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, summary)
      values (${anon.userId}, 'Robin Example', 'robin example', 'person', 'a hidden person summary')
      returning id
    `;
    await sealUser(sql, keyring, anon.userId);
    const [{ e }] = await sql<{ e: Buffer }[]>`select summary_enc as e from public.persons where id = ${claimed!.id}`;
    await sql`update public.persons set summary = null where id = ${claimed!.id}`;
    await sql`update public.persons set summary_enc = ${e} where id = ${claimed!.id}`;
    const [own] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind)
      values (${dest.userId}, 'Robin Sample', 'robin sample', 'person')
      returning id
    `;
    await claim();
    const claims = JSON.stringify({ sub: dest.userId, role: "authenticated" });
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      await tx`select public.merge_persons(${own!.id}::uuid, ${claimed!.id}::uuid)`;
    });

    const result = await resealClaimedRows(sql, keyring, anon.userId, dest.userId);

    expect(result.refused).toEqual([]);
    const keys = await keyring.currentKeys(dest.userId);
    const [person] = await sql<{ summary: string | null; summary_enc: Buffer }[]>`
      select summary, summary_enc from public.persons where id = ${own!.id}
    `;
    expect(person!.summary).toBeNull();
    expect(openText(keys, { table: "persons", column: "summary" }, person!.summary_enc)).toBe("a hidden person summary");
    expect(await listed()).toBe(0);
  });

  it("holds its own copies of every key: a key cache of one entry evicts nothing it still needs (review, #1124)", async () => {
    await claim();
    const tiny = new Keyring({ kms, store, maxEntries: 1 });

    const result = await resealClaimedRows(sql, tiny, anon.userId, dest.userId);

    expect(result).toMatchObject({ resealed: 2, refused: [], complete: true });
    const keys = await tiny.currentKeys(dest.userId);
    expect(openText(keys, { table: "parts", column: "description" }, (await partRow()).description_enc!)).toBe("a hidden description");
  });

  it("reseals a row that two pending claims both left values in, with each source's key (review, #1124)", async () => {
    const other = await seedUser();
    try {
      await sql`update auth.users set is_anonymous = true, email = null where id = ${other.userId}`;
      const [a] = await sql<{ id: string }[]>`
        insert into public.persons (user_id, name, canonical_name, kind) values (${anon.userId}, 'Kim Example', 'kim example', 'person')
        returning id
      `;
      const [b] = await sql<{ id: string }[]>`
        insert into public.persons (user_id, name, canonical_name, kind, summary)
        values (${other.userId}, 'Kim Sample', 'kim sample', 'person', 'a summary from the second claim') returning id
      `;
      await sealUser(sql, keyring, anon.userId);
      await sealUser(sql, keyring, other.userId);
      const [{ e }] = await sql<{ e: Buffer }[]>`select summary_enc as e from public.persons where id = ${b!.id}`;
      await sql`update public.persons set summary = null where id = ${b!.id}`;
      await sql`update public.persons set summary_enc = ${e} where id = ${b!.id}`;
      await claim(anon);
      await claim(other);
      const claims = JSON.stringify({ sub: dest.userId, role: "authenticated" });
      await sql.begin(async (tx) => {
        await tx`select set_config('request.jwt.claims', ${claims}, true)`;
        await tx`select public.merge_persons(${a!.id}::uuid, ${b!.id}::uuid)`;
      });

      const first = await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
      const second = await resealClaimedRows(sql, keyring, other.userId, dest.userId);

      expect(first.refused).toEqual([]);
      expect(second).toMatchObject({ refused: [], complete: true });
      const keys = await keyring.currentKeys(dest.userId);
      const [person] = await sql<{ name_enc: Buffer; summary_enc: Buffer }[]>`
        select name_enc, summary_enc from public.persons where id = ${a!.id}
      `;
      expect(openText(keys, { table: "persons", column: "name" }, person!.name_enc)).toBe("Kim Example");
      expect(openText(keys, { table: "persons", column: "summary" }, person!.summary_enc)).toBe("a summary from the second claim");
      expect(await sql`select 1 from private.claim_sealed_reowns where source_id = ${other.userId}::uuid`).toHaveLength(0);
    } finally {
      await sql`delete from private.claim_sealed_reowns where source_id = ${other.userId}::uuid`;
      await sql`delete from public.deletion_register where user_id = ${other.userId}`;
      await sql`delete from public.account_merge_claims where anon_user_id is null or anon_user_id = ${other.userId}`;
      await teardown(other);
    }
  });

  it("is complete only once nothing but refused rows is listed for the source (review, #1124)", async () => {
    await claim();
    // A listing the table scan never reaches stands in for one a merge added behind the cursor.
    await sql`
      insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
      values ('memory', ${dest.userId}::uuid, ${anon.userId}::uuid, ${dest.userId}::uuid)
    `;

    const result = await resealClaimedRows(sql, keyring, anon.userId, dest.userId);

    expect(result).toMatchObject({ resealed: 2, complete: false });
  });

  it("drops the entry of a listed row that is gone", async () => {
    await claim();
    await sql`delete from public.entries where id = ${entryId}`;

    const result = await resealClaimedRows(sql, keyring, anon.userId, dest.userId);

    expect(result).toMatchObject({ resealed: 1, gone: 1, complete: true });
    expect(await listed()).toBe(0);
  });
});
