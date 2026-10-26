import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { applyAsyncNameEvents } from "../../name-events-async.ts";
import { resetRenamePropagationForTests } from "../../rename-propagation.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * goodparts-52i (Copilot on #1213, after 3b313c11a): two merges in a row before the drain, and a
 * drain capped below the person's pending renames. Synthetic names only.
 *
 * Races the asynchronous person-rename drain opens (GOO-1144 PR3b, Copilot P1s on #1212). Before
 * the switch, rename_person_sealed renamed the prose in the rename's own statement
 * (propagate_person_rename); now the drain does it later, and two things can happen in between:
 * 1. the person is deleted or merged away, so the drain cannot find the rename's destination;
 * 2. post-enrichment or resynthesis writes prose that already uses the new name, which the drain
 *    then renames again.
 * Each case asserts what the synchronous path left. Synthetic names only.
 */
describeDb("rename drain: what may happen between a person rename and its drain", () => {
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

  async function person(name: string): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind)
      values (${fx.userId}, ${name}, lower(${name}), 'person') returning id::text as id
    `;
    return row!.id;
  }

  /** An entry whose title and summary name the person, and its mention of them. */
  async function entryNaming(personId: string, name: string): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, title, summary)
      values (${fx.userId}, 'enriched', ${`Lunch with ${name}`}, ${`${name} called`}) returning id::text as id
    `;
    await sql`insert into public.entry_persons (user_id, entry_id, person_id, name) values (${fx.userId}, ${row!.id}, ${personId}, ${name})`;
    return row!.id;
  }

  /** The rename as the switch leaves it: the name changes, and an unapplied event waits for the drain. */
  async function rename(personId: string, from: string, to: string): Promise<void> {
    await sql`update public.persons set name = ${to}, canonical_name = lower(${to}) where id = ${personId}`;
    await sql`
      insert into private.name_events (user_id, key_user_id, entity_kind, entity_id, change, old_name, applied_sync)
      values (${fx.userId}, ${fx.userId}, 'person', ${personId}, 'rename', ${from}, false)
    `;
  }

  async function prose(entryId: string): Promise<{ title: string; summary: string }> {
    const [row] = await sql<{ title: string; summary: string }[]>`select title, summary from public.entries where id = ${entryId}`;
    return row!;
  }


  /** merge_persons as the user: `keep` survives, `drop` is merged into it and deleted. */
  async function merge(keep: string, drop: string): Promise<void> {
    const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      await tx`select public.merge_persons(${keep}::uuid, ${drop}::uuid)`;
    });
  }

  /** The text of a column, opened when it is sealed-only. */
  async function read(table: "persons" | "entries", column: "summary" | "title", id: string): Promise<string | null> {
    const [row] = await sql<{ plain: string | null; enc: Buffer | null; key_version: number | null }[]>`
      select ${sql(column)} as plain, ${sql(`${column}_enc`)} as enc, key_version from ${sql(`public.${table}`)} where id = ${id}
    `;
    if (row!.plain !== null || row!.enc === null) return row!.plain;
    const keys = await keyring.keysFor(fx.userId, Number(row!.key_version));
    return openText(keys, { table, column }, row!.enc);
  }

  /** Make a column sealed-only: seal the account, then drop the plaintext and keep the sealed copy. */
  async function sealedOnly(table: "persons" | "entries", column: "summary", id: string): Promise<void> {
    await sealUser(sql, keyring, fx.userId);
    const [{ enc }] = await sql<{ enc: Buffer }[]>`select ${sql(`${column}_enc`)} as enc from ${sql(`public.${table}`)} where id = ${id}`;
    await sql`update ${sql(`public.${table}`)} set ${sql(column)} = null where id = ${id}`;
    await sql`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${enc} where id = ${id}`;
  }

  /** Drain at `cap` events a pass until nothing is left. */
  async function drain(cap: number): Promise<void> {
    for (let i = 0; i < 10; i++) {
      const done = await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" }, cap);
      if (!done.more) return;
    }
    throw new Error("drain did not finish");
  }

  for (const form of ["plaintext", "sealed-only"] as const) {
    it(`two merges in a row carry the renamed person's summary to the last survivor, renamed (${form})`, async () => {
      const a = await person("Synthetic Ondine");
      const b = await person("Synthetic Dana");
      const c = await person("Synthetic Thessaly");
      await entryNaming(a, "Synthetic Ondine");
      await sql`update public.persons set summary = 'Synthetic Ondine called on Sundays' where id = ${a}`;
      if (form === "sealed-only") await sealedOnly("persons", "summary", a);
      await rename(a, "Synthetic Ondine", "Synthetic Marlow");
      await merge(b, a);
      await merge(c, b);

      await drain(50);

      expect(await read("persons", "summary", c)).toBe("Synthetic Marlow called on Sundays");
    });

    for (const gone of [false, true]) {
      it(`a capped drain keeps prose that reads a later logged name (${form}, person ${gone ? "deleted" : "live"})`, async () => {
        const p = await person("Synthetic Kim");
        const e = await entryNaming(p, "Synthetic Kim");
        await rename(p, "Synthetic Kim", "Synthetic Marlow");
        await rename(p, "Synthetic Marlow", "Synthetic Kim Lee");
        // Written while the person read "Synthetic Kim Lee", before the last rename and before any drain.
        await sql`update public.entries set summary = 'Synthetic Kim Lee called' where id = ${e}`;
        if (form === "sealed-only") await sealedOnly("entries", "summary", e);
        await rename(p, "Synthetic Kim Lee", "Synthetic Dana");
        if (gone) {
          await sql`delete from public.entry_persons where person_id = ${p}`;
          await sql`delete from public.persons where id = ${p}`;
        }

        await drain(1);

        expect(await read("entries", "summary", e)).toBe("Synthetic Dana called");
        expect(await read("entries", "title", e)).toBe("Lunch with Synthetic Dana");
      });
    }
  }
});
