import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { PERSON_RECONCILE_FALLBACK, PERSON_RECONCILE_STALE } from "../../names/reconcile-person/apply.ts";
import { loadPersonRoster } from "../../names/reconcile-person/roster.ts";
import { loadNameKeys, type NameKeys } from "../../sealing/name-keys.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { type DetectedPerson, upsertPersons } from "../../stages/detect-persons.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { deleteUser, describeDb, seedUser } from "./harness.ts";

/**
 * GOO-1140, against the real reconcile_person_sealed and update_person_relationship: apply mode's
 * class-holder decision ("Mom" mentioned as a stepmother goes to Robin, the one stepmother, and
 * no guard prompt is asked) holds through the write when the user labels a second stepmother.
 *
 * - From another session, the edit waits on the account lock the detection holds, so it lands
 *   after the write, never between the roster read and it.
 * - Landed between them anyway (inside the detection's transaction, which already holds the
 *   lock), the decision is stale: nothing attaches to Robin, the roster is read again, and with
 *   two holders the mention splits to a Stepmother row and the guard prompt is asked.
 *
 * Synthetic names only.
 */

const mom: DetectedPerson = {
  name: "Mom", relationship: "stepmother", kind: "person", valence: null, kindConfidence: 0.9,
  relationshipConfidence: 0.9, context: "synthetic context", triggeredParts: [],
};

/** The app's RPC, as `uid`'s session (auth.uid() reads request.jwt.claims). */
// biome-ignore lint/suspicious/noExplicitAny: postgres.js' transaction type is not exported here.
async function labelAs(db: any, uid: string, personId: string, relationship: string): Promise<void> {
  await db`select set_config('request.jwt.claims', ${JSON.stringify({ sub: uid, role: "authenticated" })}, true)`;
  await db`select * from public.update_person_relationship(${personId}::uuid, ${relationship})`;
}

/** Whether `p` is still unsettled after `ms`. */
async function stillPending(p: Promise<unknown>, ms = 400): Promise<boolean> {
  const marker = Symbol("pending");
  const r = await Promise.race([p.then(() => "settled", () => "settled"), new Promise((res) => setTimeout(() => res(marker), ms))]);
  return r === marker;
}

describeDb("a relationship edit during apply mode's class-holder decision (real database)", () => {
  let keyring: Keyring;
  let warn: ReturnType<typeof vi.spyOn>;
  const users: string[] = [];
  let userId: string;
  let entryId: string;
  let robin: string;
  let quinn: string;

  const codes = (code: string) =>
    warn.mock.calls
      .map((c: unknown[]) => {
        try {
          return JSON.parse(String(c[0])) as Record<string, string>;
        } catch {
          return {};
        }
      })
      .filter((l: Record<string, string>) => l.code === code);

  beforeAll(() => {
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  beforeEach(async () => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    ({ userId } = await seedUser());
    users.push(userId);
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, transcript, occurred_at)
      values (${userId}, 'detecting_persons', 'synthetic entry', '2026-02-01T00:00:00Z') returning id
    `;
    entryId = entry!.id;
    const rows = await sql<{ id: string; name: string }[]>`
      insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
      values (${userId}, 'Mom', 'mom', 'mother', 'person', 1),
             (${userId}, 'Robin', 'robin', 'stepmother', 'person', 1),
             (${userId}, 'Quinn', 'quinn', 'aunt', 'person', 1)
      returning id, name
    `;
    robin = rows.find((r) => r.name === "Robin")!.id;
    quinn = rows.find((r) => r.name === "Quinn")!.id;
    await sealUser(sql, keyring, userId);
  });

  afterEach(() => warn.mockRestore());

  afterAll(async () => {
    for (const id of users) await deleteUser(id);
  });

  const keysFor = (uid: string): Promise<NameKeys> => loadNameKeys(uid, { enabled: true, keyring });
  const mentionsOf = async (personId: string) =>
    (await sql<{ n: number }[]>`select count(*)::int as n from public.entry_persons where person_id = ${personId}`)[0]!.n;
  const persons = async () =>
    (await sql<{ name: string }[]>`select name from public.persons where user_id = ${userId} order by name`).map((p) => p.name);
  const guardPrompts = async () =>
    await sql<{ text: string; source: string }[]>`
      select text, source from public.prompts where user_id = ${userId} and type = 'disambiguate'
    `;
  const relationshipOf = async (personId: string) =>
    (await sql<{ r: string }[]>`select relationship as r from public.persons where id = ${personId}`)[0]!.r;

  it("from another session, waits for the detection's write and lands after it", async () => {
    const keys = await keysFor(userId);
    let edit: Promise<unknown> | undefined;
    try {
      await sql.begin(async (tx) => {
        await tx`select public.lock_account_for_write(${userId}::uuid)`;
        const roster = await loadPersonRoster(tx, userId, keys.openerDeps);
        edit = sql.begin((other) => labelAs(other, userId, quinn, "stepmother"));
        expect(await stillPending(edit)).toBe(true);
        await upsertPersons(tx, userId, entryId, [mom], roster, keys, "apply");
      });
      await edit;
    } finally {
      keys.release();
    }

    // The decision was right when it was made and written: Robin was the only stepmother.
    expect(await mentionsOf(robin)).toBe(1);
    expect(await guardPrompts()).toEqual([]);
    expect(codes(PERSON_RECONCILE_STALE)).toEqual([]);
    expect(await relationshipOf(quinn)).toBe("stepmother");
  });

  it("landed between the roster read and the write, ends stale: no attach, and the prompt is asked", async () => {
    const keys = await keysFor(userId);
    let edited = false;
    try {
      await sql.begin(async (tx) => {
        await tx`select public.lock_account_for_write(${userId}::uuid)`;
        const roster = await loadPersonRoster(tx, userId, keys.openerDeps);
        // The edit runs just before the first sealed call, after decide() chose Robin.
        // biome-ignore lint/suspicious/noExplicitAny: a pass-through of postgres.js' tagged call.
        const racing = Object.assign((strings: TemplateStringsArray, ...values: any[]) => tx(strings, ...values), {
          savepoint: async (fn: (sp: unknown) => Promise<unknown>) => {
            if (!edited) {
              edited = true;
              await labelAs(tx, userId, quinn, "stepmother");
            }
            return tx.savepoint(fn as never);
          },
        });
        await upsertPersons(racing, userId, entryId, [mom], roster, keys, "apply");
      });
    } finally {
      keys.release();
    }

    expect(edited).toBe(true);
    expect(codes(PERSON_RECONCILE_STALE)).toEqual([expect.objectContaining({ status: "stale_probe" })]);
    expect(codes(PERSON_RECONCILE_FALLBACK)).toEqual([]);
    expect(await mentionsOf(robin)).toBe(0);
    expect(await persons()).toEqual(["Mom", "Quinn", "Robin", "Stepmother"]);
    expect(await guardPrompts()).toEqual([
      { text: '"Mom" and "Stepmother" might be the same person. Merge them?', source: "relationship_guard" },
    ]);
  });
});
