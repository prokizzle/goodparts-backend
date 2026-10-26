import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { PERSON_RENAME_REFUSED_CODE, planPersonRenames, readPersonRenameEvents, writePersonRenames } from "../../person-rename-sealed.ts";
import { applyRenameEvents } from "../../rename-propagation.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { renamePersonBeforeTheSwitch } from "./before-the-switch.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1156 against the real schema, guard and triggers: a person rename reaches sealed-only prose.
 * Before the switch (GOO-1144 PR3b), rename_person rewrote plaintext prose in SQL and logged an
 * applied person event, which before-the-switch.ts plays here; the rename drain
 * opens each sealed-only value in propagate_person_rename's scope, renames it by the same rule and
 * reseals it under the row's key version. Synthetic names only.
 */

describeDb("person rename: sealed-only prose follows the rename", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let personId: string;
  let entryId: string;
  let partId: string;
  let errorLog: MockInstance<typeof console.error>;

  /** Make `column` sealed-only: its sealed copy stays, its plaintext goes (two statements, rule A). */
  async function sealedOnly(table: string, column: string, id: string): Promise<void> {
    const [row] = await sql<{ e: Buffer }[]>`select ${sql(`${column}_enc`)} as e from ${sql("public")}.${sql(table)} where id = ${id}`;
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update ${tx("public")}.${tx(table)} set ${tx(column)} = null where id = ${id}`;
      await tx`update ${tx("public")}.${tx(table)} set ${tx(`${column}_enc`)} = ${row!.e} where id = ${id}`;
    });
  }

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, summary)
      values (${fx.userId}, 'Robin Example', 'robin example', 'person', 'Robin Example called; robin example again')
      returning id
    `;
    personId = person!.id;
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, transcript, title, cleaned_transcript, status)
      values (${fx.userId}, 'a synthetic take', 'Lunch with Robin Example', 'I met Robin Example today', 'enriched')
      returning id
    `;
    entryId = entry!.id;
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, description)
      values (${fx.userId}, 'Synthetic Keeper', 'synthetic_keeper', 'shows up around Robin Example')
      returning id
    `;
    partId = part!.id;
    await sql`insert into public.entry_persons (user_id, entry_id, person_id, name) values (${fx.userId}, ${entryId}, ${personId}, 'Robin Example')`;
    await sql`insert into public.entry_parts (user_id, entry_id, part_id, name) values (${fx.userId}, ${entryId}, ${partId}, 'Synthetic Keeper')`;
    await sealUser(sql, keyring, fx.userId);
    await sealedOnly("persons", "summary", personId);
    await sealedOnly("entries", "cleaned_transcript", entryId);
    await sealedOnly("parts", "description", partId);
  });

  afterEach(async () => {
    errorLog.mockRestore();
    await sql`delete from pgmq.q_rename_propagation where public.pgmq_payload(message)->>'user_id' = ${fx.userId}`;
    await teardown(fx);
  });

  async function renameOf(id: string, to: string): Promise<void> {
    const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      // As logged before the switch: this suite holds the applied branch (GOO-1144 PR3b).
      await renamePersonBeforeTheSwitch(tx, id, to);
    });
  }
  const rename = (to: string) => renameOf(personId, to);

  /** Give `column` the plaintext `text`, seal it, then make it sealed-only. */
  async function setSealedOnly(table: string, column: string, id: string, text: string): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update ${tx("public")}.${tx(table)} set ${tx(column)} = ${text} where id = ${id}`;
    });
    await sealUser(sql, keyring, fx.userId);
    await sealedOnly(table, column, id);
  }

  const opened = async (table: string, column: string, id: string) => {
    const [row] = await sql<{ e: Buffer | null; p: string | null }[]>`
      select ${sql(`${column}_enc`)} as e, ${sql(column)} as p from ${sql("public")}.${sql(table)} where id = ${id}
    `;
    const keys = await keyring.currentKeys(fx.userId);
    return { plain: row!.p, opened: row!.e === null ? null : openText(keys, { table, column }, row!.e) };
  };
  const events = async () =>
    (await sql<{ n: number }[]>`select count(*)::int as n from private.name_events where user_id = ${fx.userId}::uuid`)[0]!.n;
  /** The user's event ids, oldest first: the window a caller would pass. */
  const eventIds = async () =>
    (await sql<{ id: string }[]>`select id::text as id from private.name_events where user_id = ${fx.userId}::uuid order by id`).map(
      (r) => r.id,
    );

  it("renames every sealed-only value in the propagation's scope, under the row's key version", async () => {
    await rename("Robin Sample");
    expect(await events()).toBe(1);

    await applyRenameEvents(fx.userId, undefined, { keyring });

    expect(await opened("persons", "summary", personId)).toEqual({ plain: null, opened: "Robin Sample called; Robin Sample again" });
    expect(await opened("entries", "cleaned_transcript", entryId)).toEqual({ plain: null, opened: "I met Robin Sample today" });
    expect(await opened("parts", "description", partId)).toEqual({ plain: null, opened: "shows up around Robin Sample" });
    expect(await events()).toBe(0);
  });

  it("leaves the plaintext prose to SQL: an in-sync value is not rewritten twice", async () => {
    await rename("Robin Sample");
    await applyRenameEvents(fx.userId, undefined, { keyring });

    // SQL rewrote the plaintext title in the rename; rule A dropped its stale copy, and the drain
    // did not write one: the sealer seals the new title later.
    const title = await opened("entries", "title", entryId);
    expect(title).toEqual({ plain: "Lunch with Robin Sample", opened: null });
  });

  it("applies two renames in order, to the same end as SQL's", async () => {
    await rename("Robin Sample");
    await rename("Robin Third");
    await applyRenameEvents(fx.userId, undefined, { keyring });

    expect((await opened("persons", "summary", personId)).opened).toBe("Robin Third called; Robin Third again");
  });

  it("replays chained renames in order, so a final name that contains an intermediate one is not doubled", async () => {
    await rename("Kim");
    await rename("Kim Lee");
    await applyRenameEvents(fx.userId, undefined, { keyring });

    expect((await opened("persons", "summary", personId)).opened).toBe("Kim Lee called; Kim Lee again");
    expect((await opened("entries", "cleaned_transcript", entryId)).opened).toBe("I met Kim Lee today");
  });

  it("reads only the person renames among the ids it is given", async () => {
    await sql`
      insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync)
      values (${fx.userId}, ${fx.userId}, 'part', gen_random_uuid(), 'rename', 'Synthetic Part', true)
    `;
    await rename("Kim");
    await rename("Kim Lee");
    const ids = await eventIds();

    const read = await readPersonRenameEvents(sql, fx.userId, ids.slice(0, 2));

    // The part event is skipped; the second rename is outside the ids, but still names the first's destination.
    expect(read.map((e) => e.id)).toEqual([ids[1]]);
    expect(read[0]!.personId).toBe(personId);
    expect(await readPersonRenameEvents(sql, fx.userId, [])).toEqual([]);
  });

  it("drains a backlog of mixed events under a small cap, one window at a time, never racing itself", async () => {
    // Two part events older than the rename fill the first window: the drain must delete exactly
    // them, not plan the rename that sits outside the window (the race Sentry found on #1209).
    for (let i = 0; i < 2; i++) {
      await sql`
        insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync)
        values (${fx.userId}, ${fx.userId}, 'part', gen_random_uuid(), 'rename', 'Synthetic Part', true)
      `;
    }
    await rename("Kim");
    await sql`
      insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync)
      values (${fx.userId}, ${fx.userId}, 'part', gen_random_uuid(), 'rename', 'Synthetic Part', true)
    `;
    expect(await events()).toBe(4);

    await applyRenameEvents(fx.userId, 2, { keyring });
    expect(await events()).toBe(2);
    expect((await opened("persons", "summary", personId)).opened).toBe("Robin Example called; robin example again");

    await applyRenameEvents(fx.userId, 2, { keyring });
    expect(await events()).toBe(0);
    expect((await opened("persons", "summary", personId)).opened).toBe("Kim called; Kim again");
  });

  it("keeps each event's own destination when a chain is split across capped drains", async () => {
    await rename("Kim");
    await rename("Kim Lee");
    await rename("Kim Lee Park");

    await applyRenameEvents(fx.userId, 2, { keyring });
    expect(await events()).toBe(1);
    expect((await opened("persons", "summary", personId)).opened).toBe("Kim Lee called; Kim Lee again");

    await applyRenameEvents(fx.userId, undefined, { keyring });
    expect(await events()).toBe(0);
    expect((await opened("persons", "summary", personId)).opened).toBe("Kim Lee Park called; Kim Lee Park again");
  });

  it("composes the renames of two people who share an entry and a part, each on one working value", async () => {
    const [other] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind)
      values (${fx.userId}, 'Kim Sample', 'kim sample', 'person') returning id
    `;
    await sql`insert into public.entry_persons (user_id, entry_id, person_id, name) values (${fx.userId}, ${entryId}, ${other!.id}, 'Kim Sample')`;
    await setSealedOnly("entries", "cleaned_transcript", entryId, "I met Robin Example and Kim Sample today");
    await setSealedOnly("parts", "description", partId, "shows up around Robin Example and Kim Sample");
    await rename("Alex Example");
    await renameOf(other!.id, "Sam Sample");

    await applyRenameEvents(fx.userId, undefined, { keyring });

    expect((await opened("entries", "cleaned_transcript", entryId)).opened).toBe("I met Alex Example and Sam Sample today");
    expect((await opened("parts", "description", partId)).opened).toBe("shows up around Alex Example and Sam Sample");
    expect(await events()).toBe(0);
  });

  it("writes nothing when a scoped row changed under the plan, even one it would not have rewritten", async () => {
    await setSealedOnly("parts", "description", partId, "no one is named here");
    await rename("Robin Sample");
    const events = await readPersonRenameEvents(sql, fx.userId, await eventIds());
    const plan = await planPersonRenames(sql, keyring, fx.userId, events);
    expect(plan.rewrites.some((r) => r.table === "parts")).toBe(false);
    // The part row moves on (a claim reseal, say) after the plan read it.
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set updated_at = now() where id = ${partId}`;
    });

    const result = await sql.begin((tx) => writePersonRenames(tx as unknown as typeof sql, fx.userId, plan));

    expect(result).toEqual({ written: 0, raced: expect.any(Number) });
    expect(result.raced).toBeGreaterThan(0);
    expect((await opened("persons", "summary", personId)).opened).toBe("Robin Example called; robin example again");
  });

  it("refuses a plan with nothing to rewrite when a row it read moved, so the events are kept", async () => {
    // Only the part holds sealed-only prose, and it names no one: the plan reads it, rewrites nothing.
    await sql`update public.persons set summary = 'Robin Example called' where id = ${personId}`;
    await sql`update public.entries set cleaned_transcript = 'I met Robin Example today' where id = ${entryId}`;
    await setSealedOnly("parts", "description", partId, "no one is named here");
    await rename("Robin Sample");
    const events = await readPersonRenameEvents(sql, fx.userId, await eventIds());
    const plan = await planPersonRenames(sql, keyring, fx.userId, events);
    expect(plan.rewrites).toEqual([]);
    expect(plan.read.some((r) => r.table === "parts")).toBe(true);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set updated_at = now() where id = ${partId}`;
    });

    const result = await sql.begin((tx) => writePersonRenames(tx as unknown as typeof sql, fx.userId, plan));

    expect(result.written).toBe(0);
    expect(result.raced).toBeGreaterThan(0);
  });

  it("reports a value that does not open by table and column only, and goes on", async () => {
    const [row] = await sql<{ e: Buffer }[]>`select description_enc as e from public.parts where id = ${partId}`;
    const tampered = Buffer.from(row!.e);
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set description_enc = ${tampered} where id = ${partId}`;
    });
    await rename("Robin Sample");

    await applyRenameEvents(fx.userId, undefined, { keyring });

    expect((await opened("persons", "summary", personId)).opened).toBe("Robin Sample called; Robin Sample again");
    const [after] = await sql<{ e: Buffer }[]>`select description_enc as e from public.parts where id = ${partId}`;
    expect(Buffer.from(after!.e)).toEqual(tampered);
    const logged = errorLog.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain(PERSON_RENAME_REFUSED_CODE);
    expect(logged).toContain('"table":"parts"');
    for (const secret of [fx.userId, personId, partId, "Robin"]) expect(logged).not.toContain(secret);
    expect(await events()).toBe(0);
  });

  it("writes nothing and keeps the event when the keys cannot be had", async () => {
    await rename("Robin Sample");
    vi.spyOn(keyring, "keysFor").mockRejectedValue(Object.assign(new Error("kms down"), { name: "TimeoutError" }));

    await expect(applyRenameEvents(fx.userId, undefined, { keyring })).rejects.toThrow();

    expect((await opened("persons", "summary", personId)).opened).toBe("Robin Example called; robin example again");
    expect(await events()).toBe(1);
  });
});
