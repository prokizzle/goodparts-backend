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

  it("a person deleted after a rename: the entry prose still takes the new name, as the synchronous rename left it", async () => {
    const p = await person("Synthetic Ondine");
    const e = await entryNaming(p, "Synthetic Ondine");
    await rename(p, "Synthetic Ondine", "Synthetic Marlow");
    // Deleted before the drain runs (delete_person removes the row; its mentions go with it).
    await sql`delete from public.entry_persons where person_id = ${p}`;
    await sql`delete from public.persons where id = ${p}`;

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect(await prose(e)).toEqual({ title: "Lunch with Synthetic Marlow", summary: "Synthetic Marlow called" });
  });

  it("a person merged away after a rename: the entry prose still takes the new name", async () => {
    const p = await person("Synthetic Ondine");
    const keep = await person("Synthetic Dana");
    const e = await entryNaming(p, "Synthetic Ondine");
    await rename(p, "Synthetic Ondine", "Synthetic Marlow");
    // merge_persons moves the mention to the survivor and deletes the merged-away row.
    await sql`update public.entry_persons set person_id = ${keep} where person_id = ${p}`;
    await sql`delete from public.persons where id = ${p}`;

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect(await prose(e)).toEqual({ title: "Lunch with Synthetic Marlow", summary: "Synthetic Marlow called" });
  });

  it("a person deleted after a rename: their entry's sealed-only prose takes the new name too", async () => {
    const p = await person("Synthetic Ondine");
    const e = await entryNaming(p, "Synthetic Ondine");
    await sealUser(sql, keyring, fx.userId);
    // The entry's summary sealed-only: its plaintext gone, its sealed copy kept (rule A, two statements).
    const [{ enc }] = await sql<{ enc: Buffer }[]>`select summary_enc as enc from public.entries where id = ${e}`;
    await sql`update public.entries set summary = null where id = ${e}`;
    await sql`update public.entries set summary_enc = ${enc} where id = ${e}`;
    await rename(p, "Synthetic Ondine", "Synthetic Marlow");
    await sql`delete from public.entry_persons where person_id = ${p}`;
    await sql`delete from public.persons where id = ${p}`;

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    const [after] = await sql<{ summary_enc: Buffer; key_version: number }[]>`
      select summary_enc, key_version from public.entries where id = ${e}
    `;
    const keys = await keyring.keysFor(fx.userId, Number(after!.key_version));
    expect(openText(keys, { table: "entries", column: "summary" }, after!.summary_enc)).toBe("Synthetic Marlow called");
  });

  it("prose written with the new name before the drain is not renamed again", async () => {
    const p = await person("Synthetic Kim");
    const e = await entryNaming(p, "Synthetic Kim");
    await rename(p, "Synthetic Kim", "Synthetic Kim Lee");
    // Post-enrichment rewrites the summary from the current roster, before the drain.
    await sql`update public.entries set summary = 'Synthetic Kim Lee called' where id = ${e}`;

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect(await prose(e)).toEqual({ title: "Lunch with Synthetic Kim Lee", summary: "Synthetic Kim Lee called" });
  });

  // Copilot and Sentry on #1213.
  it("a name shortened to its own prefix is renamed in full", async () => {
    const p = await person("Synthetic Kim Lee");
    const e = await entryNaming(p, "Synthetic Kim Lee");
    await rename(p, "Synthetic Kim Lee", "Synthetic Kim");

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect(await prose(e)).toEqual({ title: "Lunch with Synthetic Kim", summary: "Synthetic Kim called" });
  });

  it("a chain of renames leaves prose that already reads the last name, and renames the rest", async () => {
    const p = await person("Synthetic Kim");
    const e = await entryNaming(p, "Synthetic Kim");
    await rename(p, "Synthetic Kim", "Synthetic Marlow");
    await rename(p, "Synthetic Marlow", "Synthetic Kim Lee");
    await sql`update public.entries set summary = 'Synthetic Kim Lee called' where id = ${e}`;

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect(await prose(e)).toEqual({ title: "Lunch with Synthetic Kim Lee", summary: "Synthetic Kim Lee called" });
  });

  it("and so in sealed-only prose", async () => {
    const p = await person("Synthetic Kim");
    const e = await entryNaming(p, "Synthetic Kim");
    await rename(p, "Synthetic Kim", "Synthetic Marlow");
    await rename(p, "Synthetic Marlow", "Synthetic Kim Lee");
    // Post-enrichment writes the summary with the current name; then it is sealed, and sealed-only.
    await sql`update public.entries set summary = 'Synthetic Kim Lee called' where id = ${e}`;
    await sealUser(sql, keyring, fx.userId);
    const [{ enc }] = await sql<{ enc: Buffer }[]>`select summary_enc as enc from public.entries where id = ${e}`;
    await sql`update public.entries set summary = null where id = ${e}`;
    await sql`update public.entries set summary_enc = ${enc} where id = ${e}`;

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    const [after] = await sql<{ summary_enc: Buffer; key_version: number }[]>`
      select summary_enc, key_version from public.entries where id = ${e}
    `;
    const keys = await keyring.keysFor(fx.userId, Number(after!.key_version));
    expect(openText(keys, { table: "entries", column: "summary" }, after!.summary_enc)).toBe("Synthetic Kim Lee called");
  });

  it("a person deleted between the drain's read of the events and its plan: the pass is planned again (#1213)", async () => {
    const p = await person("Synthetic Ondine");
    const e = await entryNaming(p, "Synthetic Ondine");
    await rename(p, "Synthetic Ondine", "Synthetic Marlow");

    await applyAsyncNameEvents(sql, fx.userId, {
      keyring,
      mode: "exact",
      // delete_person commits after the events were read, before anything else is: the event's scope
      // grows, and the plan read it before that.
      onEventsRead: async (attempt) => {
        if (attempt !== 1) return;
        await sql`delete from public.entry_persons where person_id = ${p}`;
        await sql`delete from public.persons where id = ${p}`;
      },
    });

    expect(await prose(e)).toEqual({ title: "Lunch with Synthetic Marlow", summary: "Synthetic Marlow called" });
  });

  /** merge_persons as the user: `keep` survives, `drop` is merged into it and deleted. */
  async function merge(keep: string, drop: string): Promise<void> {
    const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      await tx`select public.merge_persons(${keep}::uuid, ${drop}::uuid)`;
    });
  }

  async function personSummary(id: string): Promise<{ summary: string | null; summary_enc: Buffer | null; key_version: number | null }> {
    const [row] = await sql<{ summary: string | null; summary_enc: Buffer | null; key_version: number | null }[]>`
      select summary, summary_enc, key_version from public.persons where id = ${id}
    `;
    return row!;
  }

  it("a merge that carries the renamed person's summary to the survivor: the summary takes the new name (#1213)", async () => {
    const p = await person("Synthetic Ondine");
    const keep = await person("Synthetic Dana");
    await entryNaming(p, "Synthetic Ondine");
    await sql`update public.persons set summary = 'Synthetic Ondine called on Sundays' where id = ${p}`;
    await rename(p, "Synthetic Ondine", "Synthetic Marlow");
    await merge(keep, p);
    expect((await personSummary(keep)).summary).toBe("Synthetic Ondine called on Sundays");

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    expect((await personSummary(keep)).summary).toBe("Synthetic Marlow called on Sundays");
  });

  it("and a sealed-only summary carried by the merge", async () => {
    const p = await person("Synthetic Ondine");
    const keep = await person("Synthetic Dana");
    await entryNaming(p, "Synthetic Ondine");
    await sql`update public.persons set summary = 'Synthetic Ondine called on Sundays' where id = ${p}`;
    await sealUser(sql, keyring, fx.userId);
    const [{ enc }] = await sql<{ enc: Buffer }[]>`select summary_enc as enc from public.persons where id = ${p}`;
    await sql`update public.persons set summary = null where id = ${p}`;
    await sql`update public.persons set summary_enc = ${enc} where id = ${p}`;
    await rename(p, "Synthetic Ondine", "Synthetic Marlow");
    await merge(keep, p);

    await applyAsyncNameEvents(sql, fx.userId, { keyring, mode: "exact" });

    const after = await personSummary(keep);
    expect(after.summary).toBeNull();
    const keys = await keyring.keysFor(fx.userId, Number(after.key_version));
    expect(openText(keys, { table: "persons", column: "summary" }, after.summary_enc!)).toBe("Synthetic Marlow called on Sundays");
  });
});
