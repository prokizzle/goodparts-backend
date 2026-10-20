import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nameBlindIndex } from "../../crypto/blind-index.ts";
import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import {
  PERSON_RECONCILE_FALLBACK,
  PERSON_RECONCILE_STALE,
  pgJsonTextArray,
} from "../../names/reconcile-person/apply.ts";
import type { PersonReconcileMode } from "../../names/reconcile-person/mode.ts";
import { loadPersonRoster } from "../../names/reconcile-person/roster.ts";
import { PERSON_RECONCILE_DRIFT } from "../../names/reconcile-person/shadow.ts";
import { loadNameKeys, type NameKeys } from "../../sealing/name-keys.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { type DetectedPerson, upsertPersons, writeDetectedPersons } from "../../stages/detect-persons.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { DECISION_VECTORS, type DecisionVector } from "../names/person-decision-vectors.ts";
import { deleteUser, describeDb, seedUser } from "./harness.ts";

/**
 * Decision 031 step 10, persons (GOO-1031 PR2), against the real reconcile_person,
 * reconcile_person_sealed and seal guard:
 *
 * - every call of the two pgTAP guard suites (person-decision-vectors.json), replayed on its
 *   roster: shadow mode reports no drift, and apply mode leaves exactly the persons, mentions and
 *   prompts v1 leaves;
 * - a persons writer outside the lock makes the decision stale: retried once, then v1;
 * - sealOnly decoys (a sealed name its plaintext does not hold) prove the opened name decides:
 *   both modes land on the decoy, and an echo of its opened name reaches plaintext only as the
 *   stored name (GOO-1139); shadow reports the mention name it expected sealed.
 * - an in-sync account (every sealed copy opens to its plaintext) sees no change: an echo in
 *   another case writes the model's own text and reports no drift.
 * - a sealed alias the plaintext does not hold moves decide()'s GOO-938 guard prompt: shadow
 *   reports it as guard drift, though v1 and decide() land on the same row.
 *
 * Synthetic names only.
 */

const ENTRY_AT = "2026-02-01T00:00:00Z";

describeDb("step 10 persons: decide(), shadow and apply against reconcile_person (real database)", () => {
  let keyring: Keyring;
  const users: string[] = [];
  let warn: ReturnType<typeof vi.spyOn>;

  const keysFor = (userId: string): Promise<NameKeys> => loadNameKeys(userId, { enabled: true, keyring });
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

  async function freshUser(): Promise<string> {
    const { userId } = await seedUser();
    users.push(userId);
    return userId;
  }

  async function reset(userId: string): Promise<string> {
    await sql`delete from public.prompts where user_id = ${userId}`;
    await sql`delete from public.entry_persons where user_id = ${userId}`;
    await sql`delete from public.persons where user_id = ${userId}`;
    await sql`delete from public.entries where user_id = ${userId}`;
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, transcript, occurred_at)
      values (${userId}, 'detecting_persons', 'synthetic entry', ${ENTRY_AT}) returning id
    `;
    return entry!.id;
  }

  /** The vector's roster for `userId`, ids in roster order so the SQL's heap order and id order agree. */
  async function seedRoster(userId: string, v: DecisionVector): Promise<Map<string, string>> {
    const prefix = randomBytes(4).toString("hex");
    const ids = new Map<string, string>();
    for (const [i, r] of v.roster.entries()) {
      const id = `${prefix}-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
      ids.set(r.id, id);
      await sql`
        insert into public.persons (id, user_id, name, canonical_name, name_aliases, relationship, relationship_set_by,
                                    kind, frequency, last_mentioned)
        values (${id}, ${userId}, ${r.name}, public.canonicalize_part_name(${r.name}), ${r.aliases ?? []}::text[],
                ${r.relationship}, ${r.setBy ?? "model"}, ${r.kind}::public.mention_kind, ${r.frequency},
                'epoch'::timestamptz + ${r.lastMentionedUs}::bigint * interval '1 microsecond')
      `;
    }
    return ids;
  }

  const detected = (v: DecisionVector): DetectedPerson => ({
    name: v.mention.name,
    relationship: v.mention.relationship ?? "",
    kind: v.mention.kind,
    valence: null,
    kindConfidence: v.mention.kindConfidence ?? 0,
    relationshipConfidence: v.mention.relationshipConfidence ?? 0,
    context: "synthetic context",
    triggeredParts: [],
  });

  /** One detection's write, as the stage makes it: under the account lock, roster read inside. */
  async function write(userId: string, entryId: string, persons: DetectedPerson[], keys: NameKeys, mode: PersonReconcileMode) {
    await sql.begin(async (tx) => {
      await tx`select public.lock_account_for_write(${userId}::uuid)`;
      const roster = await loadPersonRoster(tx, userId, keys.openerDeps);
      await upsertPersons(tx, userId, entryId, persons, roster, keys, mode);
    });
  }

  /** The account's plaintext rows, ids replaced by what they name (the pgTAP parity's account_rows). */
  async function accountRows(userId: string): Promise<unknown> {
    const [row] = await sql<{ rows: unknown }[]>`
      select jsonb_build_object(
        'persons', (select jsonb_agg(jsonb_build_array(p.name, p.canonical_name, p.kind, p.relationship,
                      p.relationship_set_by, p.frequency, p.first_mentioned, p.last_mentioned, p.valence, p.name_aliases)
                      order by p.canonical_name, p.kind) from public.persons p where p.user_id = ${userId}),
        'mentions', (select jsonb_agg(r order by r::text) from (
                      select jsonb_build_array(t.canonical_name, t.kind, ep.name, ep.context, ep.triggered_parts) r
                        from public.entry_persons ep left join public.persons t on t.id = ep.person_id
                       where ep.user_id = ${userId}) x),
        'prompts', (select jsonb_agg(r order by r::text) from (
                      select jsonb_build_array(q.type, q.text, q.target_kind, a.canonical_name, a.kind, b.canonical_name,
                                               b.kind, q.payload - 'entryId', q.source, q.status, q.priority) r
                        from public.prompts q left join public.persons a on a.id = q.target_id
                             left join public.persons b on b.id = q.target_id_2
                       where q.user_id = ${userId}) x)) as rows
    `;
    return row!.rows;
  }

  beforeAll(async () => {
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
  });

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => warn.mockRestore());

  afterAll(async () => {
    for (const id of users) await deleteUser(id);
  });

  describe("every pgTAP guard call, replayed on its roster", () => {
    let v1User: string;
    let applyUser: string;

    beforeAll(async () => {
      v1User = await freshUser();
      applyUser = await freshUser();
    });

    it("covers the suites", () => {
      expect(DECISION_VECTORS.length).toBeGreaterThan(100);
    });

    it.each(DECISION_VECTORS.map((v, i) => [i, v] as const))(
      "call %i: shadow reports no drift, and apply leaves v1's rows",
      async (_i, v) => {
        const v1Entry = await reset(v1User);
        const applyEntry = await reset(applyUser);
        await seedRoster(v1User, v);
        await seedRoster(applyUser, v);
        await sealUser(sql, keyring, v1User);
        await sealUser(sql, keyring, applyUser);
        const v1Keys = await keysFor(v1User);
        const applyKeys = await keysFor(applyUser);
        try {
          await write(v1User, v1Entry, [detected(v)], v1Keys, "shadow");
          expect(codes(PERSON_RECONCILE_DRIFT)).toEqual([]);

          await write(applyUser, applyEntry, [detected(v)], applyKeys, "apply");
          expect(codes(PERSON_RECONCILE_STALE)).toEqual([]);
          expect(codes(PERSON_RECONCILE_FALLBACK)).toEqual([]);
          expect(await accountRows(applyUser)).toEqual(await accountRows(v1User));
        } finally {
          v1Keys.release();
          applyKeys.release();
        }
      },
    );
  });

  describe("a persons writer outside the lock", () => {
    let userId: string;
    let entryId: string;
    let personId: string;

    beforeEach(async () => {
      userId = await freshUser();
      entryId = await reset(userId);
      const [p] = await sql<{ id: string }[]>`
        insert into public.persons (user_id, name, canonical_name, kind, frequency)
        values (${userId}, 'Quillon', 'quillon', 'person', 1) returning id
      `;
      personId = p!.id;
      await sealUser(sql, keyring, userId);
    });

    const mention: DetectedPerson = {
      name: "Quillon", relationship: "", kind: "person", valence: null, kindConfidence: 0.9,
      relationshipConfidence: 0, context: "synthetic context", triggeredParts: [],
    };

    /**
     * The write, with the row's updated_at moved before the first `bumps` sealed calls: first by
     * another session (update_person_relationship's shape: no account lock, a new updated_at),
     * then, since the first sealed call holds the row lock from there on, inside the transaction.
     */
    async function writeRacing(bumps: number): Promise<void> {
      const keys = await keysFor(userId);
      let made = 0;
      try {
        await sql.begin(async (tx) => {
          await tx`select public.lock_account_for_write(${userId}::uuid)`;
          const roster = await loadPersonRoster(tx, userId, keys.openerDeps);
          // biome-ignore lint/suspicious/noExplicitAny: a pass-through of postgres.js' tagged call.
          const racing = Object.assign((strings: TemplateStringsArray, ...values: any[]) => tx(strings, ...values), {
            savepoint: async (fn: (sp: unknown) => Promise<unknown>) => {
              if (made < bumps) {
                const db = made === 0 ? sql : tx;
                made += 1;
                await db`update public.persons set frequency = frequency where id = ${personId}`;
              }
              return tx.savepoint(fn as never);
            },
          });
          await upsertPersons(racing, userId, entryId, [mention], roster, keys, "apply");
        });
      } finally {
        keys.release();
      }
    }

    const frequency = async () =>
      (await sql<{ frequency: number }[]>`select frequency from public.persons where id = ${personId}`)[0]!.frequency;
    const mentions = async () =>
      (await sql<{ n: number }[]>`select count(*)::int as n from public.entry_persons where person_id = ${personId}`)[0]!.n;

    it("is caught by the CAS, retried on a fresh roster, and applied", async () => {
      await writeRacing(1);
      expect(codes(PERSON_RECONCILE_STALE)).toEqual([expect.objectContaining({ status: "stale_cas" })]);
      expect(codes(PERSON_RECONCILE_FALLBACK)).toEqual([]);
      expect(await frequency()).toBe(2);
      expect(await mentions()).toBe(1);
    });

    it("twice over leaves the mention to v1, logged with its code", async () => {
      await writeRacing(2);
      expect(codes(PERSON_RECONCILE_STALE)).toHaveLength(2);
      expect(codes(PERSON_RECONCILE_FALLBACK)).toEqual([expect.objectContaining({ reason: "stale_cas" })]);
      expect(await frequency()).toBe(2);
      expect(await mentions()).toBe(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("Quillon");
    });
  });

  describe("sealOnly decoys: the opened name decides", () => {
    let userId: string;
    let entryId: string;
    let decoyId: string;

    beforeEach(async () => {
      userId = await freshUser();
      entryId = await reset(userId);
      const [p] = await sql<{ id: string }[]>`
        insert into public.persons (user_id, name, canonical_name, kind, frequency)
        values (${userId}, 'Quillon', 'quillon', 'person', 3) returning id
      `;
      decoyId = p!.id;
      await sealUser(sql, keyring, userId);
      // The sealed name, and its blind index, say Marisol; the plaintext still says Quillon.
      const keys = await keyring.currentKeys(userId);
      const sealed = sealText(keys, { table: "persons", column: "name" }, "Marisol");
      const bidx = nameBlindIndex(keys, "persons.name", "Marisol");
      await sql.begin(async (tx) => {
        await tx`select set_config('app.seal_only', 'on', true)`;
        await tx`update public.persons set name_enc = ${sealed}, name_bidx = ${bidx} where id = ${decoyId}`;
      });
    });

    const marisol: DetectedPerson = {
      name: "Marisol", relationship: "", kind: "person", valence: null, kindConfidence: 0.9,
      relationshipConfidence: 0, context: "synthetic context", triggeredParts: [],
    };

    const persons = async () =>
      await sql<{ id: string; name: string; frequency: number }[]>`
        select id, name, frequency from public.persons where user_id = ${userId} order by name
      `;

    /** Every plaintext name column of the account: no opened decoy may reach one (GOO-1139). */
    const plaintextNames = async () =>
      await sql<{ name: string }[]>`
        select name from public.persons where user_id = ${userId}
        union all select unnest(name_aliases) from public.persons where user_id = ${userId}
        union all select name from public.entry_persons where user_id = ${userId}
      `;

    it("apply lands on the row whose opened name is the mention's, and copies no opened name into plaintext", async () => {
      const keys = await keysFor(userId);
      try {
        await write(userId, entryId, [marisol], keys, "apply");
      } finally {
        keys.release();
      }
      expect(codes(PERSON_RECONCILE_FALLBACK)).toEqual([]);
      expect(codes(PERSON_RECONCILE_STALE)).toEqual([]);
      expect(await persons()).toEqual([{ id: decoyId, name: "Quillon", frequency: 4 }]);
      // The model echoed the opened name: the mention's plaintext takes the row's stored name,
      // its sealed copy the echo (GOO-1139).
      const [ep] = await sql<{ name: string; name_enc: Uint8Array }[]>`
        select name, name_enc from public.entry_persons where person_id = ${decoyId}
      `;
      expect(ep?.name).toBe("Quillon");
      const ring = await keyring.currentKeys(userId);
      expect(openText(ring, { table: "entry_persons", column: "name" }, Buffer.from(ep!.name_enc))).toBe("Marisol");
      expect((await plaintextNames()).map((r) => r.name)).not.toContain("Marisol");
    });

    it("shadow lets v1 write the stored name, lands where decide() does, and reports only the name drift", async () => {
      const keys = await keysFor(userId);
      try {
        await write(userId, entryId, [marisol], keys, "shadow");
      } finally {
        keys.release();
      }
      // v1 gets the stored name for the echo, so it lands on the decoy, as decide() does: no
      // target drift (GOO-1139; it used to create a Marisol row from the opened name). What is left
      // is the mention's name: v1 wrote the stored one, decide() expects the echo.
      expect(await persons()).toEqual([{ id: decoyId, name: "Quillon", frequency: 4 }]);
      const [ep] = await sql<{ name: string }[]>`select name from public.entry_persons where person_id = ${decoyId}`;
      expect(ep?.name).toBe("Quillon");
      expect((await plaintextNames()).map((r) => r.name)).not.toContain("Marisol");
      expect(codes(PERSON_RECONCILE_DRIFT)).toEqual([expect.objectContaining({ reason: "written_name" })]);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Marisol|Quillon/);
    });

    it("with the keys off, both modes go by the plaintext", async () => {
      const off = await loadNameKeys(userId, { enabled: false });
      await write(userId, entryId, [marisol], off, "apply");
      expect((await persons()).map((p) => p.name)).toEqual(["Marisol", "Quillon"]);
      expect(codes(PERSON_RECONCILE_DRIFT)).toEqual([]);
    });
  });

  describe("an in-sync account: the echo check is the identity (GOO-1139)", () => {
    it("shadow: a known person echoed in another case reports no drift and writes the model's text", async () => {
      const userId = await freshUser();
      const entryId = await reset(userId);
      const [p] = await sql<{ id: string }[]>`
        insert into public.persons (user_id, name, canonical_name, name_aliases, kind, frequency)
        values (${userId}, 'Quillon', 'quillon', array['Quill'], 'person', 2) returning id
      `;
      await sealUser(sql, keyring, userId);
      const mentions: DetectedPerson[] = ["quillon", "QUILL"].map((name) => ({
        name, relationship: "", kind: "person", valence: null, kindConfidence: 0.9,
        relationshipConfidence: 0, context: "synthetic context", triggeredParts: [],
      }));
      const keys = await keysFor(userId);
      try {
        await write(userId, entryId, mentions, keys, "shadow");
      } finally {
        keys.release();
      }
      expect(codes(PERSON_RECONCILE_DRIFT)).toEqual([]);
      const rows = await sql<{ name: string }[]>`
        select name from public.entry_persons where person_id = ${p!.id} order by name
      `;
      // reconcile_person writes the mention's own text, as on main.
      expect(rows.map((r) => r.name)).toEqual(["QUILL", "quillon"]);
      expect((await sql<{ frequency: number }[]>`select frequency from public.persons where id = ${p!.id}`)[0]!.frequency).toBe(4);
    });
  });

  describe("a part's opened alias filed as a person (GOO-1139)", () => {
    it("writes nothing for it: the mention names no person, and its text is opened", async () => {
      const userId = await freshUser();
      const entryId = await reset(userId);
      await sql`
        insert into public.parts (user_id, name, canonical_name, role_category)
        values (${userId}, 'Quiet Judge', 'quiet judge', 'MANAGER')
      `;
      await sealUser(sql, keyring, userId);
      // The part's sealed aliases say "Grandpa Voice"; its plaintext aliases are empty.
      const ring = await keyring.currentKeys(userId);
      const aliases = sealText(ring, { table: "parts", column: "name_aliases" }, pgJsonTextArray(["Grandpa Voice"]));
      await sql.begin(async (tx) => {
        await tx`select set_config('app.seal_only', 'on', true)`;
        await tx`select set_config('app.part_corrections', 'rpc', true)`;
        await tx`update public.parts set name_aliases_enc = ${aliases} where user_id = ${userId}`;
      });
      const echo: DetectedPerson = {
        name: "Grandpa Voice", relationship: "grandfather", kind: "person", valence: null, kindConfidence: 0.9,
        relationshipConfidence: 0.9, context: "synthetic context", triggeredParts: [],
      };
      const keys = await keysFor(userId);
      try {
        await sql.begin(async (tx) => {
          await tx`select public.lock_account_for_write(${userId}::uuid)`;
          await writeDetectedPersons(tx, userId, entryId, [echo], [], keys, "shadow");
        });
      } finally {
        keys.release();
      }
      const [counts] = await sql<{ persons: number; mentions: number }[]>`
        select (select count(*)::int from public.persons where user_id = ${userId}) as persons,
               (select count(*)::int from public.entry_persons where entry_id = ${entryId}) as mentions
      `;
      expect(counts).toEqual({ persons: 0, mentions: 0 });
    });
  });

  describe("a sealed alias the plaintext does not hold: the guard prompt", () => {
    it("shadow reports the prompt v1 did not ask, though both land on the same row", async () => {
      const userId = await freshUser();
      const entryId = await reset(userId);
      await sql`
        insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency, last_mentioned)
        values (${userId}, 'Mom', 'mom', 'mother', 'person', 3, '2026-01-02'),
               (${userId}, 'Linda', 'linda', 'stepmother', 'person', 1, '2026-01-03')
      `;
      await sealUser(sql, keyring, userId);
      // Linda's sealed aliases say Stepmother; her plaintext aliases are empty.
      const ring = await keyring.currentKeys(userId);
      const aliases = sealText(ring, { table: "persons", column: "name_aliases" }, pgJsonTextArray(["Stepmother"]));
      await sql.begin(async (tx) => {
        await tx`select set_config('app.seal_only', 'on', true)`;
        await tx`update public.persons set name_aliases_enc = ${aliases} where user_id = ${userId} and name = 'Linda'`;
      });
      const mom: DetectedPerson = {
        name: "Mom", relationship: "stepmother", kind: "person", valence: null, kindConfidence: 0.9,
        relationshipConfidence: 0.9, context: "synthetic context", triggeredParts: [],
      };
      const keys = await keysFor(userId);
      try {
        await write(userId, entryId, [mom], keys, "shadow");
      } finally {
        keys.release();
      }
      const [landed] = await sql<{ name: string }[]>`
        select p.name from public.entry_persons ep join public.persons p on p.id = ep.person_id where ep.entry_id = ${entryId}
      `;
      expect(landed?.name).toBe("Linda");
      const [asked] = await sql<{ n: number }[]>`select count(*)::int as n from public.prompts where user_id = ${userId}`;
      expect(asked?.n).toBe(0);
      expect(codes(PERSON_RECONCILE_DRIFT)).toEqual([expect.objectContaining({ reason: "guard" })]);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Mom|Linda|Stepmother/);
    });

    it("shadow agrees when v1 asks, and again when its once-per-pair dedupe skips the second ask", async () => {
      const userId = await freshUser();
      const first = await reset(userId);
      await sql`
        insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency, last_mentioned)
        values (${userId}, 'Mom', 'mom', 'mother', 'person', 3, '2026-01-02')
      `;
      await sealUser(sql, keyring, userId);
      const [second] = await sql<{ id: string }[]>`
        insert into public.entries (user_id, status, transcript, occurred_at)
        values (${userId}, 'detecting_persons', 'synthetic entry', ${ENTRY_AT}) returning id
      `;
      const mom: DetectedPerson = {
        name: "Mom", relationship: "stepmother", kind: "person", valence: null, kindConfidence: 0.9,
        relationshipConfidence: 0.9, context: "synthetic context", triggeredParts: [],
      };
      for (const entryId of [first, second!.id]) {
        const keys = await keysFor(userId);
        try {
          await write(userId, entryId, [mom], keys, "shadow");
        } finally {
          keys.release();
        }
      }
      const prompts = await sql<{ source: string }[]>`select source from public.prompts where user_id = ${userId}`;
      expect(prompts).toEqual([{ source: "relationship_guard" }]);
      expect(codes(PERSON_RECONCILE_DRIFT)).toEqual([]);
    });

    it("shadow agrees when an open duplicate-stage prompt names the pair the other way round", async () => {
      const userId = await freshUser();
      const entryId = await reset(userId);
      const [mom, step] = await sql<{ id: string }[]>`
        insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency, last_mentioned)
        values (${userId}, 'Mom', 'mom', 'mother', 'person', 3, '2026-01-02'),
               (${userId}, 'Stepmother', 'stepmother', 'stepmother', 'person', 1, '2026-01-03')
        returning id
      `;
      await sql`
        insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority)
        values (${userId}, 'disambiguate', 'synthetic', 'person', ${step!.id}, ${mom!.id}, '{}'::jsonb, 4)
      `;
      await sealUser(sql, keyring, userId);
      const mention: DetectedPerson = {
        name: "Mom", relationship: "stepmother", kind: "person", valence: null, kindConfidence: 0.9,
        relationshipConfidence: 0.9, context: "synthetic context", triggeredParts: [],
      };
      const keys = await keysFor(userId);
      try {
        await write(userId, entryId, [mention], keys, "shadow");
      } finally {
        keys.release();
      }
      const [asked] = await sql<{ n: number }[]>`select count(*)::int as n from public.prompts where user_id = ${userId}`;
      expect(asked?.n).toBe(1);
      expect(codes(PERSON_RECONCILE_DRIFT)).toEqual([]);
    });
  });
});
