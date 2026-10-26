import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { PersonRenameDeferredError } from "../../person-rename-sealed.ts";
import { applyRenameEvents } from "../../rename-propagation.ts";
import { resealClaimedRows } from "../../sealing/claim-reseal.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { renamePersonBeforeTheSwitch } from "./before-the-switch.ts";
import { deleteUser, describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1132: a person rename made on the anonymous account, still pending when the user signs in.
 * The claim carries the event to the claimer, keyed to the source; the drain waits until the claim
 * reseal has moved the rows onto the claimer's key, then opens the old name under the source's key
 * and renames the sealed-only prose under the claimer's. Real schema and sealing; synthetic names.
 */

describeDb("claim: a pending person rename follows the claim (GOO-1132)", () => {
  let anon: Fixture;
  let dest: Fixture;
  let keyring: Keyring;
  let personId: string;

  beforeEach(async () => {
    anon = await seedUser();
    dest = await seedUser();
    await sql`update auth.users set is_anonymous = true, email = null where id = ${anon.userId}`;
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, summary)
      values (${anon.userId}, 'Robin Example', 'robin example', 'person', 'Robin Example called twice') returning id
    `;
    personId = person!.id;
    await sealUser(sql, keyring, anon.userId);
    const [{ e }] = await sql<{ e: Buffer }[]>`select summary_enc as e from public.persons where id = ${personId}`;
    await sql`update public.persons set summary = null where id = ${personId}`;
    await sql`update public.persons set summary_enc = ${e} where id = ${personId}`;
  });

  afterEach(async () => {
    for (const fx of [anon, dest]) {
      await sql`delete from pgmq.q_rename_propagation where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
      await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
      await teardown(fx);
    }
    await sql`delete from private.name_events where key_user_id = ${anon.userId}::uuid`;
    await sql`delete from private.claim_sealed_reowns where source_id = ${anon.userId}::uuid`;
    await sql`delete from public.account_merge_claims where anon_user_id is null or anon_user_id = ${anon.userId}`;
  });

  async function as(uid: string, run: (tx: typeof sql) => Promise<unknown>): Promise<void> {
    const claims = JSON.stringify({ sub: uid, role: "authenticated" });
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      await run(tx as unknown as typeof sql);
    });
  }

  /** An entry of `anon`'s that names the person, its cleaned transcript sealed-only. */
  async function sealedEntry(): Promise<string> {
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, transcript, cleaned_transcript, status)
      values (${anon.userId}, 'a synthetic take', 'I met Robin Example today', 'enriched') returning id
    `;
    await sql`insert into public.entry_persons (user_id, entry_id, person_id, name) values (${anon.userId}, ${entry!.id}, ${personId}, 'Robin Example')`;
    await sealUser(sql, keyring, anon.userId);
    const [{ e }] = await sql<{ e: Buffer }[]>`select cleaned_transcript_enc as e from public.entries where id = ${entry!.id}`;
    await sql`update public.entries set cleaned_transcript = null where id = ${entry!.id}`;
    await sql`update public.entries set cleaned_transcript_enc = ${e} where id = ${entry!.id}`;
    return entry!.id;
  }

  async function claim(): Promise<void> {
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${anon.userId})`;
    await as(dest.userId, (tx) => tx`select public.claim_anonymous_data(${token}::uuid)`);
    await deleteUser(anon.userId);
  }

  const openedTranscript = async (entryId: string) => {
    const keys = await keyring.currentKeys(dest.userId);
    const [row] = await sql<{ e: Buffer }[]>`select cleaned_transcript_enc as e from public.entries where id = ${entryId}`;
    return openText(keys, { table: "entries", column: "cleaned_transcript" }, row!.e);
  };

  it("defers while the person's own row is still listed, even with its summary in plaintext", async () => {
    // The summary back in plaintext: the person row holds no sealed-only prose, only its sealed name.
    await sql`update public.persons set summary = 'Robin Example called twice' where id = ${personId}`;
    const entryId = await sealedEntry();
    await as(anon.userId, (tx) => renamePersonBeforeTheSwitch(tx, personId, 'Robin Sample'));
    await claim();

    // A deadline-limited reseal finished the linked prose but not the person row: put the row back
    // under the source's key and list it again.
    const [{ before }] = await sql<{ before: Buffer }[]>`select name_enc as before from public.persons where id = ${personId}`;
    await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update public.persons set name_enc = ${before} where id = ${personId}`;
    });
    await sql`insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
              values ('persons', ${personId}::uuid, ${anon.userId}::uuid, ${dest.userId}::uuid)`;

    await expect(applyRenameEvents(dest.userId, undefined, { keyring })).rejects.toBeInstanceOf(PersonRenameDeferredError);
    expect(await sql`select 1 from private.name_events where key_user_id = ${anon.userId}::uuid`).toHaveLength(1);
    expect(await openedTranscript(entryId)).toBe("I met Robin Example today");
  });

  it("carries the event of a person the claim folds into the claimer's namesake, and renames that person's prose", async () => {
    const [twin] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind)
      values (${dest.userId}, 'Robin Sample', 'robin_sample', 'person') returning id
    `;
    const entryId = await sealedEntry();
    await as(anon.userId, (tx) => renamePersonBeforeTheSwitch(tx, personId, 'Robin Sample'));
    await claim();

    const [event] = await sql<{ entity_id: string }[]>`
      select entity_id::text from private.name_events where key_user_id = ${anon.userId}::uuid
    `;
    expect(event?.entity_id).toBe(twin!.id);
    expect(await sql`select 1 from public.persons where id = ${personId}`).toHaveLength(0);

    await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
    await applyRenameEvents(dest.userId, undefined, { keyring });

    expect(await openedTranscript(entryId)).toBe("I met Robin Sample today");
    expect(await sql`select 1 from private.name_events where key_user_id = ${anon.userId}::uuid`).toHaveLength(0);
  });

  it("renames the claimed sealed-only prose once the reseal moved it, with the old name under the source's key", async () => {
    await as(anon.userId, (tx) => renamePersonBeforeTheSwitch(tx, personId, 'Robin Sample'));
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${anon.userId})`;
    await as(dest.userId, (tx) => tx`select public.claim_anonymous_data(${token}::uuid)`);
    await deleteUser(anon.userId);

    const [event] = await sql<{ user_id: string; key_user_id: string; old_name_enc: Buffer | null }[]>`
      select user_id::text, key_user_id::text, old_name_enc from private.name_events where key_user_id = ${anon.userId}::uuid
    `;
    expect(event).toMatchObject({ user_id: dest.userId, key_user_id: anon.userId });
    expect(event!.old_name_enc).not.toBeNull();

    // The summary is still under the source's key: the drain waits for the reseal.
    await expect(applyRenameEvents(dest.userId, undefined, { keyring })).rejects.toBeInstanceOf(PersonRenameDeferredError);
    expect(await sql`select 1 from private.name_events where key_user_id = ${anon.userId}::uuid`).toHaveLength(1);

    await resealClaimedRows(sql, keyring, anon.userId, dest.userId);
    await applyRenameEvents(dest.userId, undefined, { keyring });

    const keys = await keyring.currentKeys(dest.userId);
    const [person] = await sql<{ summary_enc: Buffer }[]>`select summary_enc from public.persons where id = ${personId}`;
    expect(openText(keys, { table: "persons", column: "summary" }, person!.summary_enc)).toBe("Robin Sample called twice");
    expect(await sql`select 1 from private.name_events where key_user_id = ${anon.userId}::uuid`).toHaveLength(0);
  });
});
