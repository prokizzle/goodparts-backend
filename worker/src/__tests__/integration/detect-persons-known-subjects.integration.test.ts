import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call is stubbed; every query below reaches the real database.
vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { detectPersonsStage } from "../../stages/detect-persons.ts";
import type { StageContext } from "../../stages/types.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * GOO-976 against the real schema: which persons the KNOWN SUBJECTS exclusion leaves out, that
 * FORMER SPELLINGS comes only from the rows it kept, and that a person the user confirmed survives
 * both the exclusion and the part-name guard.
 *
 * The unit suite mocks `sql`, so it returns whatever rows it is told and can only check the
 * query's shape; removing a predicate there changes nothing it observes. Here a removed or wrong
 * predicate lets the part-named row's name and its alias into the prompt. Synthetic names only.
 */
describeDb("detect-persons KNOWN SUBJECTS and the part-name guard (real database)", () => {
  let fx: Fixture;
  let entryId: string;
  let attempt: number;

  const ctx = (partNames: string[] = []): StageContext => ({
    entryId,
    userId: fx.userId,
    attempt,
    transcript: "synthetic entry",
    cleanedTranscript: null,
    analysis: {
      title: "t",
      mood: { primary: "calm", score: 5 },
      themes: [],
      summary: "s",
      parts: partNames.map((name) => ({ name, roleCategory: "PROTECTOR", stance: null })),
      crisisDetected: false,
    },
  });

  async function part(name: string): Promise<void> {
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER')
    `;
  }

  async function person(
    name: string,
    aliases: string[],
    relationship: string | null = null,
    setBy: "model" | "user" = "model",
  ): Promise<void> {
    await sql`
      insert into public.persons
        (user_id, name, canonical_name, kind, frequency, name_aliases, relationship, relationship_set_by)
      values (${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'person', 3,
              ${aliases}::text[], ${relationship}, ${setBy})
    `;
  }

  const userTurn = (): string => vi.mocked(chat).mock.calls[0]![0].user as string;

  beforeEach(async () => {
    vi.clearAllMocks();
    fx = await seedUser();
    const rows = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, transcript)
      values (${fx.userId}, 'analyzing', 'synthetic entry')
      returning id
    `;
    entryId = rows[0]!.id;
    const job = await sql<{ attempt: number }[]>`
      insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
      values (${entryId}, ${fx.userId}, 'analyzing', 'running', 2)
      returning attempt
    `;
    attempt = Number(job[0]!.attempt);

    await part("The Critic");
    await part("Juniper");
    // A part stored as a person: the bad row GOO-976 found, with an alias of its own.
    await person("The Critic", ["Critic Voice"]);
    // Named after a part this entry's analysis found, before it is a parts row.
    await person("The Planner", ["Planner Voice"]);
    // A real person, unrelated to any part.
    await person("Sarah", ["Sara"]);
    // A real person the user confirmed, who shares a current part's name.
    await person("Juniper", ["Junie"], "coworker", "user");
  });

  afterEach(async () => {
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("leaves part-named persons, and their former spellings, out of the prompt", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ persons: [] }));

    await detectPersonsStage.run(ctx(["The Planner"]));

    const user = userTurn();
    expect(user).toContain("Sarah");
    expect(user).toContain("Sara => Sarah");
    expect(user).not.toContain("Critic Voice");
    expect(user).not.toContain("Planner Voice");
    // The DETECTED PARTS line names the analysed part; the KNOWN SUBJECTS line must not.
    const knownLine = user.split("\n").find((l) => l.startsWith("KNOWN SUBJECTS"))!;
    expect(knownLine).not.toContain("The Critic");
    expect(knownLine).not.toContain("The Planner");
  });

  it("keeps a person the user confirmed in KNOWN SUBJECTS, with their former spellings", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ persons: [] }));

    await detectPersonsStage.run(ctx());

    const user = userTurn();
    const knownLine = user.split("\n").find((l) => l.startsWith("KNOWN SUBJECTS"))!;
    expect(knownLine).toContain("Juniper");
    expect(user).toContain("Junie => Juniper");
  });

  it("records the confirmed person's mention and drops the part's", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        persons: [
          // The entry does not spell out who Juniper is, so the model is unsure of the relationship.
          { name: "Juniper", kind: "person", relationship: "coworker", relationshipConfidence: 0.5 },
          { name: "The Critic", kind: "person" },
        ],
      }),
    );

    await detectPersonsStage.run(ctx());

    const mentions = await sql<{ name: string }[]>`
      select p.name from public.entry_persons ep
        join public.persons p on p.id = ep.person_id
       where ep.entry_id = ${entryId}
    `;
    expect(mentions.map((m) => m.name)).toEqual(["Juniper"]);
  });

  it("still drops a part-named subject whose person row only the model set", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ persons: [{ name: "The Critic", kind: "person", relationship: "friend", relationshipConfidence: 0.5 }] }),
    );
    await sql`
      update public.persons set relationship = 'friend', relationship_set_by = 'model'
       where user_id = ${fx.userId} and name = 'The Critic'
    `;

    await detectPersonsStage.run(ctx());

    const mentions = await sql`select 1 from public.entry_persons where entry_id = ${entryId}`;
    expect(mentions).toHaveLength(0);
  });
});
