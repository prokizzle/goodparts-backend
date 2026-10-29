import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { openText, readKeyVersion, sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { sql } from "../../db.ts";
import { loadNameKeys, type NameKeyring } from "../../sealing/name-keys.ts";
import { createSealedCodec, plaintextCodec } from "../../vault/codec.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import { createWriteActions, type WriteAction } from "../../vault/writes.ts";
import { FIXED_DEK } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";
import { postgrestOverSql } from "./postgrest-standin.ts";

/**
 * The vault's write routes against the real sealed RPCs (GOO-1121 11b-4): every write goes through
 * sealed with no plaintext fallback, the plaintext echoes the routes send are what SQL resolves or
 * parses, and the sealed values open to what SQL wrote. Synthetic text only.
 */

describeDb("the vault's writes go through sealed against the real RPCs", () => {
  let fx: Fixture;
  let v1: KeySet;
  let v2: KeySet;
  const logs: Array<Record<string, unknown>> = [];
  const reports: string[] = [];

  beforeEach(async () => {
    fx = await seedUser();
    v1 = KeySet.fromDek(FIXED_DEK, fx.userId, 1);
    v2 = KeySet.fromDek(Buffer.alloc(32, 7), fx.userId, 2);
    await sql`update public.profiles set subscription_status = 'active' where user_id = ${fx.userId}`;
    logs.length = 0;
    reports.length = 0;
  });
  afterEach(async () => {
    // The submits enqueue, and pgmq messages hang off nothing: left behind, they fail
    // submit_entry_test.sql's queue-wide counts on the same stack.
    await sql`delete from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
    await sql`delete from pgmq.q_transcription where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
    // The batch rows go after the entries that reference them; the user delete takes the rest.
    await sql`delete from public.entries where user_id = ${fx.userId}`;
    await sql`delete from public.entry_imports where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  function actions() {
    const ring: NameKeyring = {
      currentKeys: async () => v2,
      liveVersions: async () => [2, 1],
      keysFor: async (_u, v) => {
        if (v === 1) return v1;
        if (v === 2) return v2;
        throw new KeyNotFoundError(v);
      },
    };
    return createWriteActions({
      postgrest: new PostgrestClient({ supabaseUrl: "http://127.0.0.1", anonKey: "anon", fetch: postgrestOverSql(fx.userId) }),
      codec: plaintextCodec,
      // The addressee is read from the roster row's sealed name (step 15, P4), under its own version.
      opener: createSealedCodec({
        keysForField: async (_u: string, field: Uint8Array) => (readKeyVersion(field) === 1 ? v1 : v2),
      } as unknown as Parameters<typeof createSealedCodec>[0]),
      loadKeys: (userId) => loadNameKeys(userId, { enabled: true, keyring: ring }),
      log: (event, fields) => logs.push({ event, ...fields }),
      report: (code) => reports.push(code),
    });
  }

  const call = (action: WriteAction, body: Record<string, unknown>, id: string | null = null) =>
    action({ caller: { sub: fx.userId, token: "t" }, body, id, nowMs: Date.now() });

  const sealedOnly = () => {
    expect(logs).toEqual([]);
    expect(reports).toEqual([]);
  };

  type EntryRow = {
    id: string;
    transcript: string | null;
    transcript_enc: Buffer | null;
    letter_addressee_name: string | null;
    letter_addressee_name_enc: Buffer | null;
    key_version: number | null;
    status: string;
  };
  const entry = async (key: string) =>
    (await sql<EntryRow[]>`
      select id, transcript, transcript_enc, letter_addressee_name, letter_addressee_name_enc, key_version, status
        from public.entries where user_id = ${fx.userId} and client_submit_key = ${key}`)[0] as EntryRow;

  it("a take: the sealed transcript under the current version", async () => {
    const { id } = (await call(actions().submit, { transcript: "  a plain take about the garden ", client_key: "k1" })) as { id: string };
    sealedOnly();
    const row = await entry("k1");
    expect(row.id).toBe(id);
    expect(row.transcript).toBe("a plain take about the garden");
    expect(row.key_version).toBe(2);
    expect(openText(v2, { table: "entries", column: "transcript" }, row.transcript_enc as Buffer)).toBe(row.transcript);
  });

  it("a failed take re-admitted keeps its own version", async () => {
    const first = (await call(actions().submit, { transcript: "a plain take that will fail", client_key: "k2" })) as { id: string };
    // Fail it under version 1, as an older sealer left it.
    const sealedV1 = sealText(v1, { table: "entries", column: "transcript" }, "a plain take that will fail");
    await sql`update public.entries set status = 'failed', transcript_enc = ${sealedV1}, key_version = 1 where id = ${first.id}`;
    const again = (await call(actions().submit, { transcript: "a plain second try at the take", client_key: "k2" })) as { id: string };
    sealedOnly();
    expect(again.id).toBe(first.id);
    const row = await entry("k2");
    expect(row.status).toBe("received");
    expect(row.key_version).toBe(1);
    expect(openText(v1, { table: "entries", column: "transcript" }, row.transcript_enc as Buffer)).toBe("a plain second try at the take");
  });

  it("a letter to a roster part: the addressee SQL resolves is the one sealed", async () => {
    const partId = randomUUID();
    // Sealed as production holds every roster row: the vault reads the addressee from `name_enc` (step 15, P4).
    const nameEnc = sealText(v1, { table: "parts", column: "name" }, " Plain Caretaker ");
    await sql`insert into public.parts (id, user_id, name, canonical_name, role_category, name_enc, key_version)
              values (${partId}, ${fx.userId}, ' Plain Caretaker ', 'plain_caretaker', 'MANAGER', ${nameEnc}, 1)`;
    await call(actions().submit, {
      transcript: "dear plain caretaker you have been working so hard",
      client_key: "k3",
      letter_kind: "to_part",
      letter_part_id: partId,
    });
    sealedOnly();
    const row = await entry("k3");
    expect(row.letter_addressee_name).toBe("Plain Caretaker");
    expect(openText(v2, { table: "entries", column: "letter_addressee_name" }, row.letter_addressee_name_enc as Buffer)).toBe(
      "Plain Caretaker",
    );
    expect(openText(v2, { table: "entries", column: "transcript" }, row.transcript_enc as Buffer)).toBe(row.transcript);
  });

  it("an audio letter: the addressee sealed, the transcript left to the worker", async () => {
    const personId = randomUUID();
    const nameEnc = sealText(v1, { table: "persons", column: "name" }, "Plain Dana");
    await sql`insert into public.persons (id, user_id, name, canonical_name, kind, name_enc, key_version)
              values (${personId}, ${fx.userId}, 'Plain Dana', 'plain_dana', 'person', ${nameEnc}, 1)`;
    const path = `${fx.userId}/a1.m4a`;
    await call(actions().submitAudio, { storage_path: path, letter_kind: "to_person", letter_person_id: personId });
    sealedOnly();
    const [row] = await sql<EntryRow[]>`
      select id, transcript, transcript_enc, letter_addressee_name, letter_addressee_name_enc, key_version, status
        from public.entries where user_id = ${fx.userId} and audio_object_key = ${path}`;
    expect(row?.letter_addressee_name).toBe("Plain Dana");
    expect(row?.transcript).toBeNull();
    expect(openText(v2, { table: "entries", column: "letter_addressee_name" }, row?.letter_addressee_name_enc as Buffer)).toBe("Plain Dana");
  });

  it("a Visit: the label and note sealed", async () => {
    const { id } = (await call(actions().createVisit, {
      kind: "self_finding",
      prompt_id: "who-notices",
      started_at: new Date(Date.now() - 180_000).toISOString(),
      completed_at: new Date().toISOString(),
      label: " A plain label ",
      note: " a plain note ",
      client_key: "v1",
    })) as { id: string };
    sealedOnly();
    const [row] = await sql<{ label: string; note: string; label_enc: Buffer; note_enc: Buffer; key_version: number }[]>`
      select label, note, label_enc, note_enc, key_version from public.part_visits where id = ${id}`;
    expect(row?.key_version).toBe(2);
    expect(openText(v2, { table: "part_visits", column: "label" }, row?.label_enc as Buffer)).toBe(row?.label);
    expect(openText(v2, { table: "part_visits", column: "note" }, row?.note_enc as Buffer)).toBe(row?.note);
  });

  it("a relationship on a sealed person, under their version", async () => {
    const personId = randomUUID();
    const nameEnc = sealText(v1, { table: "persons", column: "name" }, "Plain Erin");
    await sql`insert into public.persons (id, user_id, name, canonical_name, kind, name_enc, key_version)
              values (${personId}, ${fx.userId}, 'Plain Erin', 'plain_erin', 'person', ${nameEnc}, 1)`;
    const out = (await call(actions().setPersonRelationship, { relationship: " coworker " }, personId)) as {
      person: { relationship: string };
    };
    sealedOnly();
    expect(out.person.relationship).toBe("coworker");
    const [row] = await sql<{ relationship_enc: Buffer; key_version: number }[]>`
      select relationship_enc, key_version from public.persons where id = ${personId}`;
    expect(row?.key_version).toBe(1);
    expect(openText(v1, { table: "persons", column: "relationship" }, row?.relationship_enc as Buffer)).toBe("coworker");
  });

  it("an import: one sealed transcript per entry, the parsed list accepted", async () => {
    const { batch_id } = (await call(actions().importEntries, {
      source_kind: "chatgpt",
      client_key: "imp-1",
      entries: [
        {
          turns: [
            { role: "user", text: " what should i do about the plain garden " },
            { role: "assistant", text: "water it" },
            { role: "user", text: "it keeps wilting in the plain afternoon sun" },
          ],
          occurred_at: "2024-03-02T10:00:00Z",
        },
        { turns: [{ role: "user", text: "the second plain import entry of the day" }] },
      ],
    })) as { batch_id: string };
    sealedOnly();
    const rows = await sql<{ transcript: string; transcript_enc: Buffer; key_version: number }[]>`
      select transcript, transcript_enc, key_version from public.entries where import_id = ${batch_id} order by created_at`;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.key_version).toBe(2);
      expect(openText(v2, { table: "entries", column: "transcript" }, row.transcript_enc)).toBe(row.transcript);
    }
    expect(rows.map((r) => r.transcript)).toContain("what should i do about the plain garden\n\nit keeps wilting in the plain afternoon sun");
  });
});
