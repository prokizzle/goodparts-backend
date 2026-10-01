import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";

// Only the model is faked. The parts, consent and write queries run against the real schema.
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
}));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { reflectEntryStage } from "../../stages/reflect-entry.ts";
import { describeDb, importEntriesAs, seedUser, teardown, VECTOR_COLUMN, VECTOR_DIM, type Fixture } from "./harness.ts";

/**
 * The reflect-entry stage's SQL, against a real database (GOO-763). Its unit tests fake `sql`, so
 * only this shows that the parts-and-consent join names real columns, that consent arrives as the
 * gate expects, and that the write lands on entries.reflection for the entry's owner only.
 */

const REFLECTION = "It sounds like the Joker keeps things light for you. What is the Joker trying to do for you there?";
const DEEPER = "At dinner I kept making jokes. I want to go deeper into that lonely feeling.";

let fx: Fixture;
let entryId: string;
let exileId: string;

async function seedPart(name: string, role: string): Promise<string> {
  const id = randomUUID();
  await sql`
    insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency, created_at, updated_at)
    values (${id}, ${fx.userId}, ${name}, ${name.toLowerCase().replace(/\s+/g, "_")},
            ${role}::public.role_category, ${`${name} description`}, 1, now(), now())
  `;
  await sql`
    insert into public.entry_parts (entry_id, part_id, user_id, name, role_category, quote, stance)
    values (${entryId}, ${id}, ${fx.userId}, ${name}, ${role}::public.role_category, ${`${name} quote`}, 'observing')
  `;
  return id;
}

async function reflection(): Promise<string | null> {
  const [row] = await sql<{ reflection: string | null }[]>`select reflection from public.entries where id = ${entryId}`;
  return row.reflection;
}

function promptUser(): string {
  // biome-ignore lint/correctness/noUnsafeOptionalChaining: a missing call should throw and fail the test.
  return (vi.mocked(chat).mock.calls.at(-1)?.[0] as { user: string }).user;
}

describeDb("reflect-entry stage (real database)", () => {
  beforeAll(async () => {
    fx = await seedUser();
    entryId = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript, summary, themes, created_at, updated_at)
      values (${entryId}, ${fx.userId}, 'enriched', ${DEEPER}, 'neutral summary', ${sql.array<string[]>([])}, now(), now())
    `;
    await seedPart("The Joker", "PROTECTOR");
    exileId = await seedPart("The Kid at the Edge", "EXILE");
  });
  afterAll(async () => {
    await teardown(fx);
  });
  beforeEach(() => {
    vi.mocked(chat).mockReset();
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ reflection: REFLECTION }));
  });

  const run = (transcript = DEEPER) =>
    reflectEntryStage.run({ entryId, userId: fx.userId, transcript, cleanedTranscript: transcript });

  it("withholds the exiled part while no consent is stored, and writes the reflection", async () => {
    await run();
    expect(promptUser()).toContain("The Joker");
    expect(promptUser()).toContain("The Joker description");
    expect(promptUser()).not.toContain("The Kid at the Edge");
    expect(await reflection()).toBe(REFLECTION);
  });

  it("shows the exiled part once go-deeper consent is granted", async () => {
    await sql`
      insert into public.part_depth_consents (user_id, part_id, status, granted_at)
      values (${fx.userId}, ${exileId}, 'granted', now())
    `;
    await run();
    expect(promptUser()).toContain("The Kid at the Edge");
  });

  it("clears an earlier reflection when a rerun finds a crisis entry", async () => {
    expect(await reflection()).toBe(REFLECTION);
    await run("I want to kill myself");
    expect(chat).not.toHaveBeenCalled();
    expect(await reflection()).toBeNull();
  });

  // Copilot on #626: entry_parts does not enforce that part_id belongs to the entry's owner, so the
  // join must, or a bad reference would carry another account's part description into this prompt.
  it("never reads another account's part description through a mismatched part_id", async () => {
    const other = await seedUser();
    try {
      const foreign = randomUUID();
      await sql`
        insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency, created_at, updated_at)
        values (${foreign}, ${other.userId}, 'Foreign', 'foreign', 'MANAGER', 'SECRET OTHER ACCOUNT TEXT', 1, now(), now())
      `;
      await sql`
        insert into public.entry_parts (entry_id, part_id, user_id, name, role_category, quote, stance)
        values (${entryId}, ${foreign}, ${fx.userId}, 'Mislinked', 'MANAGER', 'q', 'observing')
      `;
      await run();
      expect(promptUser()).toContain("Mislinked");
      expect(promptUser()).not.toContain("SECRET OTHER ACCOUNT TEXT");
      await sql`delete from public.entry_parts where entry_id = ${entryId} and name = 'Mislinked'`;
    } finally {
      await teardown(other);
    }
  });

  it("refuses the write when a newer generation has taken the job", async () => {
    await run();
    const before = await reflection();
    await sql`
      insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
      values (${entryId}, ${fx.userId}, 'analyzing', 'running', 2)
      on conflict (entry_id) do update set attempt = 2
    `;
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ reflection: "It sounds like a later run. What would it write?" }));
    await reflectEntryStage.run({ entryId, userId: fx.userId, transcript: DEEPER, cleanedTranscript: DEEPER, deliveryGeneration: 1 });
    expect(await reflection()).toBe(before);
    await reflectEntryStage.run({ entryId, userId: fx.userId, transcript: DEEPER, cleanedTranscript: DEEPER, deliveryGeneration: 2 });
    expect(await reflection()).toBe("It sounds like a later run. What would it write?");
    await sql`delete from public.pipeline_jobs where entry_id = ${entryId}`;
  });

  // Copilot on #626: the interleaving that beat a fence folded into the UPDATE. A reanalysis advances
  // the job and clears the reflection in a transaction that is still open when this run writes. The
  // old UPDATE waited on the entry row, Postgres rechecked only that row, and the fence's subquery
  // still saw attempt 1 from the UPDATE's snapshot, so the stale reflection landed over the clear.
  it("does not write over a newer run's clear that commits while this write waits", async () => {
    await sql`update public.entries set reflection = 'earlier' where id = ${entryId}`;
    await sql`
      insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
      values (${entryId}, ${fx.userId}, 'analyzing', 'completed', 1)
      on conflict (entry_id) do update set attempt = 1
    `;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let newerRun: Promise<unknown> | undefined;
    try {
      vi.mocked(chat).mockImplementation(async () => {
        let locked!: () => void;
        const holding = new Promise<void>((resolve) => (locked = resolve));
        newerRun = sql.begin(async (tx) => {
          await tx`select public.lock_account_for_write(${fx.userId}::uuid)`;
          await tx`update public.pipeline_jobs set attempt = 2 where entry_id = ${entryId}`;
          await tx`update public.entries set reflection = null where id = ${entryId}`;
          locked();
          await released;
        });
        await holding;
        // Let this run's write start and block before the newer run commits.
        setTimeout(release, 300);
        return JSON.stringify({ reflection: "It sounds like a stale run. What would it write?" });
      });
      await reflectEntryStage.run({ entryId, userId: fx.userId, transcript: DEEPER, cleanedTranscript: DEEPER, deliveryGeneration: 1 });
      await newerRun;
      expect(await reflection()).toBeNull();
    } finally {
      release();
      await newerRun;
      await sql`delete from public.pipeline_jobs where entry_id = ${entryId}`;
    }
  });

  // Copilot on #626: a claim can land after the run started but BEFORE the parts load. The load must
  // follow the entry's current owner, or it finds no parts and clears the reflection.
  it("loads the parts under the entry's current owner when a claim lands before the load", async () => {
    const other = await seedUser();
    try {
      await sql`update public.entries set user_id = ${other.userId} where id = ${entryId}`;
      await sql`update public.entry_parts set user_id = ${other.userId} where entry_id = ${entryId}`;
      vi.mocked(chat).mockResolvedValue(JSON.stringify({ reflection: "It sounds like the Joker helps you here. What is it trying to do for you?" }));
      await run(); // the run still carries the old owner, fx.userId
      expect(promptUser()).toContain("The Joker");
      expect(await reflection()).toBe("It sounds like the Joker helps you here. What is it trying to do for you?");
    } finally {
      await sql`update public.entry_parts set user_id = ${fx.userId} where entry_id = ${entryId}`;
      await sql`update public.entries set user_id = ${fx.userId} where id = ${entryId}`;
      await teardown(other);
    }
  });

  // Copilot on #626: a claim can re-own the entry while the model call is in flight. The reflection
  // is this entry's either way, so it must land rather than match zero rows on the old owner.
  it("still writes the reflection when a claim re-owns the entry during the model call", async () => {
    const other = await seedUser();
    try {
      vi.mocked(chat).mockImplementation(async () => {
        await sql`update public.entries set user_id = ${other.userId} where id = ${entryId}`;
        return JSON.stringify({ reflection: "It sounds like the Joker helps. What does it hope to get for you?" });
      });
      await run();
      expect(await reflection()).toBe("It sounds like the Joker helps. What does it hope to get for you?");
    } finally {
      await sql`update public.entries set user_id = ${fx.userId} where id = ${entryId}`;
      await teardown(other);
    }
  });

  // Copilot and Sentry on #626: an undated import has no written date. Its admission time must not
  // stand in for one, or an entry written after it could be offered as an EARLIER entry.
  it("offers an undated import no earlier entries, and still reflects on it", async () => {
    const embedding = `[${Array.from({ length: VECTOR_DIM }, () => 0.01).join(",")}]`;
    const olderId = randomUUID();
    // Admitted through the real RPC, undated: source 'import' with no occurred_at.
    const { entries } = await importEntriesAs(fx, "text", [{ text: DEEPER }]);
    const importId = entries[0]!.id;
    try {
      // Written a day before the import was admitted: under the admission time it would count as earlier.
      await sql`
        insert into public.entries (id, user_id, status, transcript, summary, themes, ${sql(VECTOR_COLUMN)}, created_at, updated_at)
        values (${olderId}, ${fx.userId}, 'enriched', 'older', 'An older entry.', ${sql.array<string[]>([])},
                ${embedding}::extensions.halfvec, now() - interval '1 day', now())
      `;
      await sql`
        insert into public.entry_parts (entry_id, part_id, user_id, name, role_category, quote, stance)
        values (${importId}, null, ${fx.userId}, 'The Joker', 'PROTECTOR'::public.role_category, 'jokes', 'observing')
      `;
      await reflectEntryStage.run({
        entryId: importId, userId: fx.userId, transcript: DEEPER, cleanedTranscript: DEEPER,
        embedding: Array.from({ length: VECTOR_DIM }, () => 0.01),
      });
      expect(promptUser()).not.toContain("An older entry.");
      const [row] = await sql<{ reflection: string | null }[]>`select reflection from public.entries where id = ${importId}`;
      expect(row.reflection).toBe(REFLECTION);
    } finally {
      await sql`delete from public.entry_parts where entry_id = ${importId}`;
      await sql`delete from public.entries where id = ${olderId}`;
    }
  });

  // GOO-786: an unsent letter's columns reach the prompt as a LETTER section, and the addressee is
  // resolved against the entry owner's OWN roster only.
  async function setLetter(kind: string | null, partId: string | null, personId: string | null, name: string | null) {
    await sql`
      update public.entries
         set letter_kind = ${kind}, letter_part_id = ${partId}, letter_person_id = ${personId}, letter_addressee_name = ${name}
       where id = ${entryId}
    `;
  }

  it("reflects a letter to an owned part by the part's live roster name", async () => {
    const [joker] = await sql<{ id: string }[]>`select id from public.parts where user_id = ${fx.userId} and name = 'The Joker'`;
    try {
      await setLetter("to_part", joker!.id, null, "The Old Joker Name");
      await run();
      expect(promptUser()).toContain('LETTER:\nThis entry is an unsent letter the user wrote TO their part "The Joker"');
      expect(promptUser()).not.toContain("The Old Joker Name");
    } finally {
      await setLetter(null, null, null, null);
    }
  });

  // An id that resolves only in another account is, for this owner, an id that does not resolve: the
  // part it named may have been an exile, so even the snapshot is withheld (review on #684).
  it("names neither part when the letter's part id names another account's part", async () => {
    const other = await seedUser();
    try {
      const foreign = randomUUID();
      await sql`
        insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency, created_at, updated_at)
        values (${foreign}, ${other.userId}, 'Foreign Secret Name', 'foreign secret name', 'MANAGER', 'x', 1, now(), now())
      `;
      await setLetter("from_part", foreign, null, "My Snapshot");
      await run();
      expect(promptUser()).toContain("AS one of their parts");
      expect(promptUser()).not.toContain("My Snapshot");
      expect(promptUser()).not.toContain("Foreign Secret Name");
    } finally {
      await setLetter(null, null, null, null);
      await teardown(other);
    }
  });

  it("does not resolve a pet row as the person a letter addresses", async () => {
    const pet = randomUUID();
    try {
      await sql`
        insert into public.persons (id, user_id, name, canonical_name, kind)
        values (${pet}, ${fx.userId}, 'Biscuit', 'biscuit', 'pet')
      `;
      await setLetter("to_person", null, pet, "Grandma");
      await run();
      expect(promptUser()).toContain('wrote to "Grandma"');
      expect(promptUser()).not.toContain("Biscuit");
    } finally {
      await setLetter(null, null, null, null);
      await sql`delete from public.persons where id = ${pet}`;
    }
  });

  // Review on #684: merge_parts, delete and a claim fold never repoint letter_part_id.
  it("withholds the snapshot of a part letter whose id no longer resolves", async () => {
    try {
      await setLetter("to_part", randomUUID(), null, "Little One");
      await run();
      expect(promptUser()).toContain("TO one of their parts");
      expect(promptUser()).not.toContain("Little One");
    } finally {
      await setLetter(null, null, null, null);
    }
  });

  it("withholds a typed part name that matches the owner's unconsented exile", async () => {
    const kid = randomUUID();
    try {
      await sql`
        insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency, created_at, updated_at)
        values (${kid}, ${fx.userId}, 'The Hidden Kid', 'the hidden kid', 'EXILE', 'x', 1, now(), now())
      `;
      await setLetter("from_part", null, null, "the hidden kid");
      await run();
      expect(promptUser()).toContain("AS one of their parts");
      expect(promptUser().toLowerCase()).not.toContain("hidden kid");
    } finally {
      await setLetter(null, null, null, null);
      await sql`delete from public.parts where id = ${kid}`;
    }
  });

  it("sends no LETTER section for an entry that is not a letter", async () => {
    await run();
    expect(promptUser()).not.toContain("LETTER:");
  });

  // The acceptance round trip: admitted through the real submit_letter_entry RPC, then reflected.
  it("carries a letter from submit_letter_entry through to the reflect prompt", async () => {
    const [joker] = await sql<{ id: string }[]>`select id from public.parts where user_id = ${fx.userId} and name = 'The Joker'`;
    const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
    const letterId = (await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      const rows = await tx<{ id: string }[]>`
        select public.submit_letter_entry(${DEEPER}, 30, null, ${randomUUID()}, null, null,
                                          'from_part', ${joker!.id}::uuid) as id
      `;
      return rows[0]!.id;
    })) as string;
    try {
      await sql`delete from pgmq.q_entry_pipeline where public.pgmq_payload(message)->>'entry_id' = ${letterId}`;
      const [stored] = await sql<{ letter_kind: string; letter_addressee_name: string }[]>`
        select letter_kind, letter_addressee_name from public.entries where id = ${letterId}
      `;
      expect(stored).toEqual({ letter_kind: "from_part", letter_addressee_name: "The Joker" });
      await sql`
        insert into public.entry_parts (entry_id, part_id, user_id, name, role_category, quote, stance)
        values (${letterId}, ${joker!.id}, ${fx.userId}, 'The Joker', 'PROTECTOR'::public.role_category, 'jokes', 'observing')
      `;
      await reflectEntryStage.run({ entryId: letterId, userId: fx.userId, transcript: DEEPER, cleanedTranscript: DEEPER });
      expect(promptUser()).toContain('This entry is an unsent letter the user wrote AS their part "The Joker"');
      const [row] = await sql<{ reflection: string | null }[]>`select reflection from public.entries where id = ${letterId}`;
      expect(row!.reflection).toBe(REFLECTION);
    } finally {
      await sql`delete from public.entry_parts where entry_id = ${letterId}`;
      await sql`delete from public.pipeline_jobs where entry_id = ${letterId}`;
      await sql`delete from public.entries where id = ${letterId}`;
    }
  });
});
