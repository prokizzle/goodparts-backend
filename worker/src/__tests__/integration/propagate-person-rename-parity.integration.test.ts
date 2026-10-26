import { afterEach, beforeEach, expect, it } from "vitest";
import { sql } from "../../db.ts";
import {
  planPlaintextPropagation,
  readPlainScope,
  type Transition,
  writePlaintextPropagation,
} from "../../names/propagate-person-rename.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Parity between `names/propagate-person-rename.ts` and `public.propagate_person_rename`
 * (GOO-1144 PR3). Two accounts get the same journal; one is renamed by SQL, the other by the port,
 * transition by transition, and every value in the rename's reach is compared, plus the values
 * outside it that must not move. Synthetic names only.
 */

interface World {
  readonly person: string;
  readonly ids: Readonly<Record<string, string>>;
}

/** One account's journal around a person: linked entries and parts, prompts in and out of reach. */
async function seedWorld(userId: string, name: string): Promise<World> {
  const one = async (q: Promise<{ id: string }[]>) => (await q)[0]!.id;
  const person = await one(sql`
    insert into public.persons (user_id, name, canonical_name, kind, frequency, summary)
    values (${userId}, ${name}, lower(${name}), 'person', 2, ${`${name} is a friend; ${name.toUpperCase()} calls on Sundays`})
    returning id::text as id
  `);
  const other = await one(sql`
    insert into public.persons (user_id, name, canonical_name, kind, frequency, summary)
    values (${userId}, 'Synthetic Bram', 'synthetic bram', 'person', 1, ${`Bram is not ${name}`})
    returning id::text as id
  `);
  const entry = await one(sql`
    insert into public.entries (user_id, status, title, summary, cleaned_transcript, transcript)
    values (${userId}, 'enriched', ${`Lunch with ${name}`}, ${`${name} and I talked`}, ${`I saw ${name} today. ${name}'s plan.`},
            ${`raw ${name}`})
    returning id::text as id
  `);
  const unlinked = await one(sql`
    insert into public.entries (user_id, status, title, summary)
    values (${userId}, 'enriched', ${`${name} elsewhere`}, 'not linked')
    returning id::text as id
  `);
  const part = await one(sql`
    insert into public.parts (user_id, name, canonical_name, summary, description)
    values (${userId}, 'Synthetic Planner', 'synthetic planner', ${`Shows up around ${name}`}, ${`Plans for ${name}`})
    returning id::text as id
  `);
  const userPart = await one(sql`
    insert into public.parts (user_id, name, canonical_name, description, description_set_by)
    values (${userId}, 'Synthetic Keeper', 'synthetic keeper', ${`Keeps ${name} safe`}, 'user')
    returning id::text as id
  `);
  const farPart = await one(sql`
    insert into public.parts (user_id, name, canonical_name, summary)
    values (${userId}, 'Synthetic Far', 'synthetic far', ${`Unrelated to ${name}`})
    returning id::text as id
  `);
  const mention = await one(sql`
    insert into public.entry_persons (user_id, entry_id, person_id, name)
    values (${userId}, ${entry}, ${person}, ${name}) returning id::text as id
  `);
  await sql`insert into public.entry_parts (user_id, entry_id, part_id, name) values (${userId}, ${entry}, ${part}, 'Synthetic Planner')`;
  await sql`insert into public.entry_parts (user_id, entry_id, part_id, name) values (${userId}, ${entry}, ${userPart}, 'Synthetic Keeper')`;
  const prompt = async (text: string, target: string | null, target2: string | null = null) =>
    one(sql`
      insert into public.prompts (user_id, type, text, target_id, target_id_2)
      values (${userId}, 'reflect', ${text}, ${target}, ${target2}) returning id::text as id
    `);
  return {
    person,
    ids: {
      person,
      other,
      entry,
      unlinked,
      part,
      userPart,
      farPart,
      mention,
      atPerson: await prompt(`What does ${name} need?`, person),
      atPersonSecond: await prompt(`${name} and you`, other, person),
      atPart: await prompt(`When ${name} asks, what does the planner do?`, part),
      atBoth: await prompt(`${name}, ${name}`, person, part),
      atFarPart: await prompt(`Is ${name} here?`, farPart),
      untargeted: await prompt(`Ask ${name} later`, null),
    },
  };
}

/** Every value the rename can reach or must leave, by its label in the world. */
async function snapshot(world: World): Promise<Record<string, unknown>> {
  const id = (k: string) => world.ids[k]!;
  const [p] = await sql`select summary from public.persons where id = ${id("person")}`;
  const [o] = await sql`select summary from public.persons where id = ${id("other")}`;
  const [e] = await sql`select title, summary, cleaned_transcript, transcript from public.entries where id = ${id("entry")}`;
  const [u] = await sql`select title from public.entries where id = ${id("unlinked")}`;
  const parts = await sql`
    select id::text as id, summary, description from public.parts where id = any(${[id("part"), id("userPart"), id("farPart")]}::uuid[])
  `;
  const [m] = await sql`select name from public.entry_persons where id = ${id("mention")}`;
  const prompts = await sql`select id::text as id, text from public.prompts where id = any(${Object.values(world.ids)}::uuid[])`;
  const byId = new Map([...parts, ...prompts].map((r) => [r.id as string, r]));
  const label = (k: string) => byId.get(id(k));
  return {
    personSummary: p?.summary,
    otherSummary: o?.summary,
    entry: e,
    unlinked: u?.title,
    part: label("part"),
    userPart: label("userPart"),
    farPart: label("farPart"),
    mention: m?.name,
    prompts: ["atPerson", "atPersonSecond", "atPart", "atBoth", "atFarPart", "untargeted"].map((k) => label(k)?.text),
  };
}

function strip(snap: Record<string, unknown>): string {
  // The two worlds differ only by ids, which the snapshot keeps for the parts and prompts.
  return JSON.stringify(snap, (k, v) => (k === "id" ? undefined : v));
}

describeDb("propagatePersonRename parity with public.propagate_person_rename", () => {
  let a: Fixture;
  let b: Fixture;
  beforeEach(async () => {
    a = await seedUser();
    b = await seedUser();
  });
  afterEach(async () => {
    await teardown(a);
    await teardown(b);
  });

  async function both(start: string, transitions: readonly Transition[]) {
    const wa = await seedWorld(a.userId, start);
    const wb = await seedWorld(b.userId, start);
    for (const t of transitions) {
      await sql`select public.propagate_person_rename(${a.userId}::uuid, ${wa.person}::uuid, ${t.from}, ${t.to})`;
    }
    const scope = await readPlainScope(sql, b.userId, wb.person);
    const raced = await sql.begin(async (tx) => writePlaintextPropagation(tx, b.userId, planPlaintextPropagation(scope, transitions)));
    expect(raced).toBe(0);
    return { sqlSide: await snapshot(wa), tsSide: await snapshot(wb) };
  }

  it.each<[string, string, Transition[]]>([
    ["one rename", "Synthetic Ondine", [{ from: "Synthetic Ondine", to: "Synthetic Marlow" }]],
    ["a chain, A to B to C", "Synthetic Ondine", [
      { from: "Synthetic Ondine", to: "Synthetic Marlow" },
      { from: "Synthetic Marlow", to: "Synthetic Juno" },
    ]],
    ["a case-only rename", "synthetic ondine", [{ from: "synthetic ondine", to: "Synthetic Ondine" }]],
    ["a no-op rename", "Synthetic Ondine", [{ from: "Synthetic Ondine", to: "Synthetic Ondine" }]],
    ["a spaces-only old name", "Synthetic Ondine", [{ from: "  ", to: "Synthetic Marlow" }]],
    ["Unicode names", "Ödön", [{ from: "Ödön", to: "Σίσυφος" }, { from: "Σίσυφος", to: "İnan" }]],
  ])("renames exactly as SQL does: %s", async (_label, start, transitions) => {
    const { sqlSide, tsSide } = await both(start, transitions);
    expect(strip(tsSide)).toBe(strip(sqlSide));
    // Not a vacuous pass: where a rename applies, SQL wrote its new name into the mention.
    const last = transitions[transitions.length - 1]!;
    const applies = transitions.some((t) => t.from.trim() !== "" && t.from !== t.to);
    expect(sqlSide.mention).toBe(applies ? last.to : start);
  });

  // The one deliberate difference (GOO-1144 PR3b): SQL's two prompt statements rename a prompt aimed
  // at the person and at a linked part twice, and a new name holding the old one doubles there
  // ("Kai Ren Ren"). The drain keeps text already reading the new name, so it renames once.
  it("renames as SQL does where a new name holds the old one, except SQL's doubled prompt", async () => {
    const { sqlSide, tsSide } = await both("Kai", [{ from: "Kai", to: "Kai Ren" }]);
    expect(sqlSide.prompts).toContain("Kai Ren Ren, Kai Ren Ren");
    expect(tsSide.prompts).toContain("Kai Ren, Kai Ren");
    expect(strip(tsSide)).toBe(strip(sqlSide).replaceAll("Kai Ren Ren", "Kai Ren"));
    expect(sqlSide.mention).toBe("Kai Ren");
  });

  it("leaves a person with no entries with only their own values and prompts renamed", async () => {
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, frequency, summary)
      values (${b.userId}, 'Synthetic Lone', 'synthetic lone', 'person', 1, 'Synthetic Lone, alone') returning id::text as id
    `;
    await sql`insert into public.prompts (user_id, type, text, target_id) values (${b.userId}, 'reflect', 'Synthetic Lone?', ${person!.id})`;
    const scope = await readPlainScope(sql, b.userId, person!.id);
    expect(scope.hasEntries).toBe(false);
    const plan = planPlaintextPropagation(scope, [{ from: "Synthetic Lone", to: "Synthetic Pair" }]);
    expect(plan.map((r) => `${r.table}.${r.column}:${r.next}`).sort()).toEqual([
      "persons.summary:Synthetic Pair, alone",
      "prompts.text:Synthetic Pair?",
    ]);
  });

  it("counts a value that moved since the read as raced, and writes nothing to it", async () => {
    const world = await seedWorld(b.userId, "Synthetic Ondine");
    const scope = await readPlainScope(sql, b.userId, world.person);
    await sql`update public.persons set summary = 'edited meanwhile' where id = ${world.person}`;
    const plan = planPlaintextPropagation(scope, [{ from: "Synthetic Ondine", to: "Synthetic Marlow" }]);
    const raced = await sql.begin(async (tx) => writePlaintextPropagation(tx, b.userId, plan));
    expect(raced).toBe(1);
    const [p] = await sql`select summary from public.persons where id = ${world.person}`;
    expect(p?.summary).toBe("edited meanwhile");
  });
});
