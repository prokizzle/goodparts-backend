import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { copyTranscriptToCleaned, getEntry, sql } from "../../db.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { openerFor } from "../../sealing/opener.ts";
import { preloadedOpenerDeps } from "../../sealing/preload.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 step 9b (GOO-1120): the worker's other readers open what the sealer wrote.
 *
 * As in sealed-reads.integration.test.ts, a value's `_enc` is rewritten under `app.seal_only`
 * to text its plaintext column does not hold, so a reader that returns it read the sealed copy.
 */

describeDb("sealed reads (9b): the worker's other readers open sealed values", () => {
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

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  it("getEntry opens the transcripts, and reads the plaintext while sealing is off", async () => {
    const id = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript, cleaned_transcript)
      values (${id}, ${fx.userId}, 'received', 'plaintext transcript', 'plaintext cleaned')
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("entries", "transcript", id, "sealed transcript");

    const sealedRead = await getEntry(id, withKeys());
    expect(sealedRead?.transcript).toBe("sealed transcript");
    expect(sealedRead?.cleaned_transcript).toBe("plaintext cleaned");
    expect(sealedRead).not.toHaveProperty("transcript_enc");

    expect((await getEntry(id, { enabled: false }))?.transcript).toBe("plaintext transcript");
  });

  it("cleanup's fallback copies the STORED transcript in SQL, never the opened one (GOO-1120 review)", async () => {
    const id = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript)
      values (${id}, ${fx.userId}, 'received', 'plaintext transcript')
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("entries", "transcript", id, "sealed decoy");
    expect((await getEntry(id, withKeys()))?.transcript).toBe("sealed decoy");

    expect(await copyTranscriptToCleaned(id, 7)).toBe(false);
    expect(await copyTranscriptToCleaned(id)).toBe(true);
    const [row] = await sql<{ cleaned_transcript: string | null }[]>`select cleaned_transcript from public.entries where id = ${id}`;
    expect(row!.cleaned_transcript).toBe("plaintext transcript");
  });

  it("preloads the key versions the user's rows carry, then opens without a key fetch", async () => {
    const id = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript)
      values (${id}, ${fx.userId}, 'received', 'plaintext transcript')
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("entries", "transcript", id, "sealed transcript");
    const [row] = await sql<{ transcript_enc: Uint8Array }[]>`select transcript_enc from public.entries where id = ${id}`;

    let fetches = 0;
    const counted = { enabled: true, keysFor: (uid: string, v: number) => (fetches++, keyring.keysFor(uid, v)) };
    const deps = await preloadedOpenerDeps(fx.userId, ["entries", "insights"], counted);
    const before = fetches;
    expect(before).toBe(1);

    const opener = await openerFor(fx.userId, [row!.transcript_enc], deps);
    expect(opener.text({ table: "entries", column: "transcript" }, row!.transcript_enc, "plaintext transcript")).toBe("sealed transcript");
    expect(fetches).toBe(before);
  });
});
