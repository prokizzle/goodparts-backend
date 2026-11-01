import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import {
  applyAsyncNameEvents,
  NameEventKeysUnavailableError,
  UNOPENABLE_NAME_ATTEMPTS,
} from "../../name-events-async.ts";
import { PersonRenameDeferredError } from "../../person-rename-sealed.ts";
import { drainRenamePropagation, resetRenamePropagationForTests } from "../../rename-propagation.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1144 PR3 against the real schema, guard and triggers: the events the propagation switch will
 * log `applied_sync = false` are applied by the worker as SQL applied them. No migration logs such
 * an event yet, so each is written here as the switch will write it. Synthetic names only.
 */
describeDb("rename drain: the asynchronous branch (real database)", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let warn: MockInstance<typeof console.warn>;

  beforeEach(async () => {
    await sql`delete from pgmq.q_rename_propagation`;
    resetRenamePropagationForTests();
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    warn.mockRestore();
    await sql`delete from pgmq.q_rename_propagation`;
    await teardown(fx);
  });

  async function insight(title: string | null, body: string | null): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.insights (user_id, type, title, body) values (${fx.userId}, 'pattern', ${title}, ${body}) returning id::text as id
    `;
    // An insight with no supporting entries expires at its insert's commit (the evidence floor);
    // these stand for ones that met it.
    await sql`update public.insights set expires_at = null where id = ${row!.id}`;
    return row!.id;
  }

  async function expired(): Promise<Record<string, boolean>> {
    const rows = await sql<{ id: string; gone: boolean }[]>`
      select id::text as id, expires_at is not null as gone from public.insights where user_id = ${fx.userId}
    `;
    return Object.fromEntries(rows.map((r) => [r.id, r.gone]));
  }

  async function event(kind: "part" | "person", entity: string, change: string, oldName: string | null, oldNameEnc: Buffer | null = null) {
    const version = oldNameEnc ? oldNameEnc[1]! * 256 + oldNameEnc[2]! : null;
    await sql`
      insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, old_name_enc, old_key_version, applied_sync)
      values (${fx.userId}, ${fx.userId}, ${kind}, ${entity}, ${change}, ${oldName}, ${oldNameEnc}, ${version}, false)
    `;
  }

  async function events(): Promise<{ change: string; attempts: number; last_error_code: string | null }[]> {
    return await sql`select change, attempts, last_error_code from private.name_events where user_id = ${fx.userId} order by id`;
  }

  async function part(name: string): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name) values (${fx.userId}, ${name}, lower(${name})) returning id::text as id
    `;
    return row!.id;
  }

  it("expires the insights a departed part name takes down, as expire_insights_naming does", async () => {
    const p = await part("Synthetic Gardener");
    const naming = await insight("When the Synthetic Planner leads", null);
    const inBody = await insight("A week", "the synthetic planner again");
    const unrelated = await insight("A quiet week", "nothing of note");
    await event("part", p, "rename", "Synthetic Planner");

    const done = await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect(done).toEqual({ applied: 1, deferred: 0, more: false, drift: [] });
    expect(await expired()).toEqual({ [naming]: true, [inBody]: true, [unrelated]: false });
    expect(await events()).toEqual([]);
  });

  it("opens a sealed old name under the event's key user, and applies a delete the same way", async () => {
    const p = await part("Synthetic Planner");
    await sealUser(sql, keyring, fx.userId);
    const [{ name_enc: sealed }] = await sql<{ name_enc: Buffer }[]>`select name_enc from public.parts where id = ${p}`;
    const naming = await insight("Synthetic Planner, again", null);
    const unrelated = await insight("Something else", null);
    await event("part", p, "delete", null, Buffer.from(sealed));

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect(await expired()).toEqual({ [naming]: true, [unrelated]: false });
  });

  it("expires every unexpired insight in coarse mode, and when the old name cannot be read", async () => {
    const p = await part("Synthetic Gardener");
    const a = await insight("Synthetic Planner", null);
    const b = await insight("unrelated", null);
    await event("part", p, "rename", "Synthetic Planner");
    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "coarse" });
    expect(await expired()).toEqual({ [a]: true, [b]: true });

    const c = await insight("unrelated too", null);
    await event("part", p, "rename", null, null);
    const done = await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });
    expect(done.drift).toEqual(["old_name"]);
    expect((await expired())[c]).toBe(true);
  });

  it("renames a person's plaintext and sealed-only prose, as propagate_person_rename and the applied branch do", async () => {
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, summary)
      values (${fx.userId}, 'Synthetic Ondine', 'synthetic ondine', 'person', 'Synthetic Ondine called') returning id::text as id
    `;
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, title, summary)
      values (${fx.userId}, 'enriched', 'Lunch with Synthetic Ondine', 'We talked, Synthetic Ondine and I') returning id::text as id
    `;
    await sql`insert into public.entry_persons (user_id, entry_id, person_id, name) values (${fx.userId}, ${entry!.id}, ${person!.id}, 'Synthetic Ondine')`;
    await sealUser(sql, keyring, fx.userId);
    // The entry's summary sealed-only: its plaintext gone, its sealed copy kept (rule A, two statements).
    const [{ e }] = await sql<{ e: Buffer }[]>`select summary_enc as e from public.entries where id = ${entry!.id}`;
    await sql`update public.entries set summary = null where id = ${entry!.id}`;
    await sql`update public.entries set summary_enc = ${e} where id = ${entry!.id}`;
    // The rename itself, as the switch leaves it: the name changes, the prose waits for the worker.
    await sql`update public.persons set name = 'Synthetic Marlow', canonical_name = 'synthetic marlow' where id = ${person!.id}`;
    await event("person", person!.id, "rename", "Synthetic Ondine");

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    const [after] = await sql`
      select p.summary as person_summary, e.title, e.summary, e.summary_enc, ep.name as mention, e.key_version
        from public.persons p, public.entries e, public.entry_persons ep
       where p.id = ${person!.id} and e.id = ${entry!.id} and ep.person_id = p.id
    `;
    expect(after).toMatchObject({ person_summary: "Synthetic Marlow called", title: "Lunch with Synthetic Marlow", summary: null, mention: "Synthetic Marlow" });
    const keys = await keyring.keysFor(fx.userId, Number(after!.key_version));
    expect(openText(keys, { table: "entries", column: "summary" }, after!.summary_enc)).toBe("We talked, Synthetic Marlow and I");
    expect(await events()).toEqual([]);
  });

  /** Two people and one entry whose prose names both; returns the ids. */
  async function sharedProse(userId: string) {
    const person = async (name: string) => {
      const [row] = await sql<{ id: string }[]>`
        insert into public.persons (user_id, name, canonical_name, kind)
        values (${userId}, ${name}, lower(${name}), 'person') returning id::text as id
      `;
      return row!.id;
    };
    const a = await person("Synthetic Ondine");
    const b = await person("Synthetic Thessaly");
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, title, summary)
      values (${userId}, 'enriched', 'Synthetic Ondine and Synthetic Thessaly', 'Synthetic Thessaly met Synthetic Ondine')
      returning id::text as id
    `;
    for (const [id, name] of [[a, "Synthetic Ondine"], [b, "Synthetic Thessaly"]] as const) {
      await sql`insert into public.entry_persons (user_id, entry_id, person_id, name) values (${userId}, ${entry!.id}, ${id}, ${name})`;
    }
    await sql`update public.persons set name = 'Synthetic Marlow', canonical_name = 'synthetic marlow' where id = ${a}`;
    await sql`update public.persons set name = 'Synthetic Juniper', canonical_name = 'synthetic juniper' where id = ${b}`;
    return { a, b, entry: entry!.id };
  }

  it("composes two people's renames over the same prose in one pass, as SQL's two calls do", async () => {
    const mine = await sharedProse(fx.userId);
    await event("person", mine.a, "rename", "Synthetic Ondine");
    await event("person", mine.b, "rename", "Synthetic Thessaly");

    const done = await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect(done.applied).toBe(2);
    expect(await events()).toEqual([]);
    const twin = await seedUser();
    try {
      const theirs = await sharedProse(twin.userId);
      await sql`select public.propagate_person_rename(${twin.userId}::uuid, ${theirs.a}::uuid, 'Synthetic Ondine', 'Synthetic Marlow')`;
      await sql`select public.propagate_person_rename(${twin.userId}::uuid, ${theirs.b}::uuid, 'Synthetic Thessaly', 'Synthetic Juniper')`;
      const read = async (id: string) =>
        (await sql`select title, summary from public.entries where id = ${id}`)[0];
      const worker = await read(mine.entry);
      expect(worker).toEqual(await read(theirs.entry));
      expect(worker).toEqual({ title: "Synthetic Marlow and Synthetic Juniper", summary: "Synthetic Juniper met Synthetic Marlow" });
    } finally {
      await teardown(twin);
    }
  });

  it("plans again when a plaintext value it read, one with nothing to rename, is written before the lock", async () => {
    const mine = await sharedProse(fx.userId);
    await event("person", mine.a, "rename", "Synthetic Ondine");
    // The person's summary was null when planned; summarizePersons writes one naming the old name.
    const onPlanned = async (attempt: number) => {
      if (attempt === 1) await sql`update public.persons set summary = 'Synthetic Ondine wrote back' where id = ${mine.a}`;
    };

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact", onPlanned });

    const [p] = await sql`select summary from public.persons where id = ${mine.a}`;
    expect(p?.summary).toBe("Synthetic Marlow wrote back");
    expect(await events()).toEqual([]);
  });

  it("plans the expiry again when a scanned insight, or a new one, comes to name the departed name", async () => {
    const p = await part("Synthetic Gardener");
    const unrelated = await insight("A quiet week", "nothing of note");
    await event("part", p, "rename", "Synthetic Planner");
    let added = "";
    const onPlanned = async (attempt: number) => {
      if (attempt !== 1) return;
      await sql`update public.insights set body = 'the Synthetic Planner, after all' where id = ${unrelated}`;
      added = await insight("Synthetic Planner again", null);
    };

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact", onPlanned });

    expect(await expired()).toEqual({ [unrelated]: true, [added]: true });
    expect(await events()).toEqual([]);
  });

  it("plans the expiry again when an exact scan found no insight and one naming the name is added", async () => {
    const p = await part("Synthetic Gardener");
    await event("part", p, "rename", "Synthetic Planner");
    let added = "";
    // The scan finds none: the plan is "nothing to expire", which an insert before the lock breaks.
    const onPlanned = async (attempt: number) => {
      if (attempt === 1) added = await insight("Synthetic Planner, at last", null);
    };

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact", onPlanned });

    expect(await expired()).toEqual({ [added]: true });
    expect(await events()).toEqual([]);
  });

  it("reads the events again on each attempt, so one another drain applied does not fail every retry", async () => {
    const kept = await part("Synthetic Gardener");
    const taken = await part("Synthetic Weaver");
    const naming = await insight("Synthetic Planner leads", null);
    await event("part", kept, "rename", "Synthetic Planner");
    await event("part", taken, "rename", "Synthetic Loom");
    // Another drain of this user applies the second event between this one's plan and its lock.
    const onPlanned = async (attempt: number) => {
      if (attempt === 1) await sql`delete from private.name_events where user_id = ${fx.userId} and entity_id = ${taken}`;
    };

    const done = await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact", onPlanned });

    expect(done.applied).toBe(1);
    expect((await expired())[naming]).toBe(true);
    expect(await events()).toEqual([]);
  });

  it("keeps a person rename while the person row awaits its claim reseal, then applies it", async () => {
    const mine = await sharedProse(fx.userId);
    await event("person", mine.a, "rename", "Synthetic Ondine");
    // A claim moved the row here and its rekey has not resealed it: its name is under the source's key.
    const source = "5e1f0000-0000-4000-8000-000000001144";
    await sql`
      insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
      values ('persons', ${mine.a}, ${source}, ${fx.userId})
    `;

    await expect(applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" })).rejects.toBeInstanceOf(PersonRenameDeferredError);
    // A shared cause, recorded but counted against no event's unopenable budget.
    expect(await events()).toEqual([{ change: "rename", attempts: 0, last_error_code: "PersonRenameDeferredError" }]);
    const [held] = await sql`select title from public.entries where id = ${mine.entry}`;
    expect(held?.title).toBe("Synthetic Ondine and Synthetic Thessaly");

    // The rekey reseals the row and clears its listing; the next delivery applies the rename.
    await sql`delete from private.claim_sealed_reowns where row_id = ${mine.a}`;
    const done = await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect(done.applied).toBe(1);
    const [after] = await sql`select title from public.entries where id = ${mine.entry}`;
    expect(after?.title).toBe("Synthetic Marlow and Synthetic Thessaly");
    expect(await events()).toEqual([]);
  });

  /**
   * An old name sealed under ANOTHER account's key, to log as this account's: its key exists here,
   * but the value does not open under it.
   */
  async function foreignName(): Promise<Buffer> {
    await sealUser(sql, keyring, fx.userId);
    const other = await seedUser();
    try {
      const [row] = await sql<{ id: string }[]>`
        insert into public.persons (user_id, name, canonical_name, kind)
        values (${other.userId}, 'Synthetic Ondine', 'synthetic ondine', 'person') returning id::text as id
      `;
      await sealUser(sql, keyring, other.userId);
      const [{ name_enc }] = await sql<{ name_enc: Buffer }[]>`select name_enc from public.persons where id = ${row!.id}`;
      return Buffer.from(name_enc);
    } finally {
      await teardown(other);
    }
  }

  it("never deletes a person rename whose name its key does not open, until the attempts run out", async () => {
    const mine = await sharedProse(fx.userId);
    await event("person", mine.a, "rename", null, await foreignName());

    // Set aside, not thrown: kept and counted, and the message is left for redelivery by the caller.
    const first = await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });
    expect(first).toMatchObject({ applied: 0, deferred: 1 });
    expect(await events()).toEqual([{ change: "rename", attempts: 1, last_error_code: "NameEventNameUnopenableError" }]);

    // On its last allowed delivery it is applied as drift, never kept for ever.
    await sql`update private.name_events set attempts = ${UNOPENABLE_NAME_ATTEMPTS - 1} where user_id = ${fx.userId}`;
    const done = await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });
    expect(done).toMatchObject({ applied: 1, deferred: 0, drift: ["unopenable_name"] });
    expect(await events()).toEqual([]);
  });

  it("counts an unopenable name against its own event only: shared failures and other events spend none of it", async () => {
    const mine = await sharedProse(fx.userId);
    // A: a rename whose old name its key does not open. B: a plain rename, held by a claim's pending
    // reseal on its person row, a cause shared by the whole pass.
    await event("person", mine.a, "rename", null, await foreignName());
    await event("person", mine.b, "rename", "Synthetic Thessaly");
    await sql`
      insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)
      values ('persons', ${mine.b}, ${"5e1f0000-0000-4000-8000-000000001145"}, ${fx.userId})
    `;

    // More shared failures than A's whole budget: neither event counts an attempt, and none applies.
    for (let i = 0; i < UNOPENABLE_NAME_ATTEMPTS + 1; i++) {
      await expect(applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" })).rejects.toBeInstanceOf(
        PersonRenameDeferredError,
      );
    }
    expect((await events()).map((e) => e.attempts)).toEqual([0, 0]);

    // The shared cause clears: B applies at once, A alone is set aside and counted.
    await sql`delete from private.claim_sealed_reowns where row_id = ${mine.b}`;
    expect(await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" })).toMatchObject({ applied: 1, deferred: 1 });
    const [after] = await sql`select summary from public.entries where id = ${mine.entry}`;
    expect(after?.summary).toBe("Synthetic Juniper met Synthetic Ondine");
    expect(await events()).toEqual([{ change: "rename", attempts: 1, last_error_code: "NameEventNameUnopenableError" }]);

    // A is applied as drift on its own sixth delivery, not before.
    for (let n = 2; n < UNOPENABLE_NAME_ATTEMPTS; n++) {
      expect(await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" })).toMatchObject({ applied: 0, deferred: 1 });
      expect((await events())[0]?.attempts).toBe(n);
    }
    expect(await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" })).toMatchObject({
      applied: 1,
      deferred: 0,
      drift: ["unopenable_name"],
    });
    expect(await events()).toEqual([]);
  });

  it("keeps a part description's provenance when it renames a person in it", async () => {
    const mine = await sharedProse(fx.userId);
    const [row] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, description)
      values (${fx.userId}, 'Synthetic Guard', 'synthetic guard', 'Keeps Synthetic Ondine at a distance') returning id::text as id
    `;
    // A legacy model description: written by the model, before its write time was recorded.
    await sql`update public.parts set description_set_by = 'model', description_model_written_at = null where id = ${row!.id}`;
    await sql`insert into public.entry_parts (user_id, entry_id, part_id, name) values (${fx.userId}, ${mine.entry}, ${row!.id}, 'Synthetic Guard')`;
    const [before] = await sql`select description_set_by, description_model_written_at from public.parts where id = ${row!.id}`;
    await event("person", mine.a, "rename", "Synthetic Ondine");

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    const [after] = await sql`select description, description_set_by, description_model_written_at from public.parts where id = ${row!.id}`;
    expect(after?.description).toBe("Keeps Synthetic Marlow at a distance");
    expect({ by: after?.description_set_by, at: after?.description_model_written_at }).toEqual({
      by: before?.description_set_by,
      at: before?.description_model_written_at,
    });
  });

  it("keeps the events, counting no attempt, when keys cannot be had now", async () => {
    const p = await part("Synthetic Planner");
    await sealUser(sql, keyring, fx.userId);
    const [{ name_enc: sealed }] = await sql<{ name_enc: Buffer }[]>`select name_enc from public.parts where id = ${p}`;
    await event("part", p, "rename", null, Buffer.from(sealed));
    const down = { keysFor: async () => { throw new TypeError("fetch failed"); } } as unknown as Keyring;

    await expect(applyAsyncNameEvents(sql, fx.userId, { keyring: down, mode: "exact" })).rejects.toBeInstanceOf(
      NameEventKeysUnavailableError,
    );
    expect(await events()).toEqual([{ change: "rename", attempts: 0, last_error_code: "NameEventKeysUnavailableError" }]);
  });

  it("leaves a verify event, and reports it", async () => {
    const p = await part("Synthetic Planner");
    await event("part", p, "verify", "Synthetic Planner");
    expect(await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" })).toEqual({ applied: 0, deferred: 0, more: false, drift: ["verify"] });
    expect(await events()).toHaveLength(1);
  });

  it("is reached by the drain after the applied events, and retires the message", async () => {
    const p = await part("Synthetic Gardener");
    const naming = await insight("Synthetic Planner leads", null);
    await event("part", p, "rename", "Synthetic Planner");
    await sql`select pgmq.send('rename_propagation', jsonb_build_object('user_id', ${fx.userId}::uuid))`;

    expect(await drainRenamePropagation({ keyring, seal: { enabled: false } })).toBe(1);

    expect((await expired())[naming]).toBe(true);
    expect(await events()).toEqual([]);
    const [left] = await sql`select count(*)::int as n from pgmq.q_rename_propagation where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
    expect(left?.n).toBe(0);
  });

  it("seals a prompt whose text it renamed before the transaction commits, so no reader meets it without text_enc (goodparts-fkq)", async () => {
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind)
      values (${fx.userId}, 'Synthetic Ondine', 'synthetic ondine', 'person') returning id::text as id
    `;
    const [prompt] = await sql<{ id: string }[]>`
      insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority)
      values (${fx.userId}, 'disambiguate', 'Is Synthetic Ondine the same person as Synthetic Ondine (work)?', 'person', ${person!.id},
              '{"source": "relationship_guard", "reason": "synthetic"}'::jsonb, 4)
      returning id::text as id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sql`update public.persons set name = 'Synthetic Marlow', canonical_name = 'synthetic marlow' where id = ${person!.id}`;
    await event("person", person!.id, "rename", "Synthetic Ondine");

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact", sealEnabled: true });

    // The rewrite nulled text_enc (seal guard rule A); the same transaction sealed the new text, and
    // kept the payload's copy, which the rewrite did not touch.
    const [after] = await sql<{ text: string; text_enc: Buffer | null; payload_enc: Buffer | null; key_version: number }[]>`
      select text, text_enc, payload_enc, key_version from public.prompts where id = ${prompt!.id}
    `;
    expect(after!.text).toBe("Is Synthetic Marlow the same person as Synthetic Marlow (work)?");
    expect(after!.text_enc).not.toBeNull();
    expect(after!.payload_enc).not.toBeNull();
    const keys = await keyring.keysFor(fx.userId, Number(after!.key_version));
    expect(openText(keys, { table: "prompts", column: "text" }, after!.text_enc as Buffer)).toBe(after!.text);
    expect(await events()).toEqual([]);
    // Nothing left for the sweep.
    const swept = await sealUser(sql, keyring, fx.userId);
    expect(swept.tables.find((t) => t.table === "prompts")).toMatchObject({ sealed: 0, failed: [] });
  });
});
