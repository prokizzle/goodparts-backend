import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import type { PersonReconcileMode } from "../../names/reconcile-person/mode.ts";
import { loadPersonRoster } from "../../names/reconcile-person/roster.ts";
import { loadNameKeys, type NameKeys } from "../../sealing/name-keys.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { type DetectedPerson, upsertPersons } from "../../stages/detect-persons.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { deleteUser, describeDb, seedUser } from "./harness.ts";

/**
 * goodparts-fkq: the GOO-938 relationship-guard prompt is the one prompt still written by SQL, from
 * stored names, by reconcile_person (v1) and reconcile_person_sealed. upsertPersons seals it in the
 * same transaction, so at commit the row carries text_enc, payload_enc and key_version: the vault's
 * /prompts reads text_enc alone (PROMPTS_SELECT), the app reloads on the insert, and the sweep's
 * predicate `(col is not null and col_enc is null)` never lists the row. Synthetic names only.
 */

const ENTRY_AT = "2026-01-10T12:00:00Z";
const TEXT = { table: "prompts", column: "text" } as const;
const PAYLOAD = { table: "prompts", column: "payload" } as const;

describeDb("the relationship-guard prompt is sealed before its transaction commits (goodparts-fkq)", () => {
  let keyring: Keyring;
  const users: string[] = [];

  beforeAll(() => {
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });
  afterAll(async () => {
    for (const u of users) await deleteUser(u);
  });

  const keysFor = (userId: string): Promise<NameKeys> => loadNameKeys(userId, { enabled: true, keyring });

  /** A user with one sealed person, Mom, labelled mother; the entry the mention is on. */
  async function momAccount(): Promise<{ userId: string; entryId: string }> {
    const { userId } = await seedUser();
    users.push(userId);
    await sql`delete from public.prompts where user_id = ${userId}`;
    await sql`delete from public.entry_persons where user_id = ${userId}`;
    await sql`delete from public.persons where user_id = ${userId}`;
    await sql`delete from public.entries where user_id = ${userId}`;
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, transcript, occurred_at)
      values (${userId}, 'detecting_persons', 'synthetic entry', ${ENTRY_AT}) returning id
    `;
    await sql`
      insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency, last_mentioned)
      values (${userId}, 'Mom', 'mom', 'mother', 'person', 3, '2026-01-02')
    `;
    await sealUser(sql, keyring, userId);
    return { userId, entryId: entry!.id };
  }

  /** "Mom" as a stepmother: the guard splits the mention off and asks whether the two are one person. */
  const splitting: DetectedPerson = {
    name: "Mom", relationship: "stepmother", kind: "person", valence: null, kindConfidence: 0.9,
    relationshipConfidence: 0.9, context: "synthetic context", triggeredParts: [],
  };

  async function write(userId: string, entryId: string, mode: PersonReconcileMode): Promise<void> {
    const keys = await keysFor(userId);
    try {
      await sql.begin(async (tx) => {
        await tx`select public.lock_account_for_write(${userId}::uuid)`;
        const roster = await loadPersonRoster(tx, userId, keys.openerDeps);
        await upsertPersons(tx, userId, entryId, [splitting], roster, keys, mode);
      });
    } finally {
      keys.release();
    }
  }

  describe.each<PersonReconcileMode>(["apply", "shadow"])("in %s mode", (mode) => {
    it("leaves the guard prompt with its sealed copies and key version at commit, and the sweep lists nothing", async () => {
      const { userId, entryId } = await momAccount();
      await write(userId, entryId, mode);

      const rows = await sql<{ text: string; text_enc: Buffer | null; payload: unknown; payload_enc: Buffer | null; key_version: number | null; source: string }[]>`
        select text, text_enc, payload, payload_enc, key_version, source from public.prompts where user_id = ${userId}
      `;
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.source).toBe("relationship_guard");
      expect(row.key_version).toBe(1);
      const current = await keyring.currentKeys(userId);
      expect(row.text_enc).not.toBeNull();
      expect(row.payload_enc).not.toBeNull();
      expect(openText(current, TEXT, row.text_enc as Buffer)).toBe(row.text);
      expect(JSON.parse(openText(current, PAYLOAD, row.payload_enc as Buffer) as string)).toEqual(row.payload);

      const result = await sealUser(sql, keyring, userId);
      expect(result.tables.find((t) => t.table === "prompts")).toMatchObject({ sealed: 0, failed: [] });
    });
  });
});
