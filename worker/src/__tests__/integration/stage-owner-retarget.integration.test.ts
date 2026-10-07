import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

// The stages are exercised for their WRITES. Only the model call is stubbed; every
// statement below this line reaches the real database.
vi.mock("../../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import { analyzeStage } from "../../stages/analyze.ts";
import { detectPersonsStage } from "../../stages/detect-persons.ts";
import { mapRelationshipsStage } from "../../stages/map-relationships.ts";
import type { StageContext } from "../../stages/types.ts";
import { deleteUser, describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The ENTRY_STAGES writes across a mid-stage `claim_anonymous_data`, against the real
 * schema.
 *
 * The unit suite mocks `sql` and can only prove which uid was interpolated. What it
 * structurally cannot prove is the half that has to agree with a schema written elsewhere,
 * and that half is where the damage was:
 *
 *   * `reconcile_part` / `reconcile_person` under the source uid do not write to the wrong
 *     account at all — both carry a tenancy guard and raise `entry_not_found` (P0002), which
 *     is what these tests actually observe. For an ENTRY_STAGES stage that throw is a
 *     terminal failure on an entry whose analysis is finished and correct.
 *   * `delete from public.entry_parts ... and user_id = <source>` matches zero rows once
 *     the claim has re-owned them, so a crisis entry silently keeps its non-crisis parts.
 *
 * `claim_anonymous_data` is not called here; the three effects that matter are reproduced
 * directly, and they are exactly the three the migration performs (20260920000019): the
 * entry and its `pipeline_jobs` row are re-owned WITHOUT `attempt` moving, and the
 * anonymous source account is deleted.
 */
describeDb("ENTRY_STAGES writes across a mid-stage claim (real database)", () => {
  let source: Fixture;
  let dest: Fixture;
  let entryId: string;
  let attempt: number;

  /** What `claim_anonymous_data` leaves behind for a run that is already in flight. */
  async function claimCommits(): Promise<void> {
    await sql`update public.entries set user_id = ${dest.userId} where id = ${entryId}`;
    // `attempt` is deliberately untouched: the migration re-owns the row and nothing else,
    // which is why the generation fence cannot see this happen.
    await sql`update public.pipeline_jobs set user_id = ${dest.userId} where entry_id = ${entryId}`;
    await deleteUser(source.userId);
  }

  const ctx = (over: Partial<StageContext> = {}): StageContext => ({
    entryId,
    // The uid processEntry resolved BEFORE the stage list started, which is the only one
    // the stage has ever had.
    userId: source.userId,
    attempt,
    transcript: "the manager and the critic again, and my boss Sarah",
    cleanedTranscript: null,
    ...over,
  });

  beforeEach(async () => {
    source = await seedUser();
    dest = await seedUser();
    const rows = await sql<{ id: string }[]>`
      insert into public.entries (user_id, status, transcript)
      values (${source.userId}, 'analyzing', 'the manager and the critic again')
      returning id
    `;
    entryId = rows[0]!.id;
    const job = await sql<{ attempt: number }[]>`
      insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
      values (${entryId}, ${source.userId}, 'analyzing', 'running', 3)
      returning attempt
    `;
    attempt = Number(job[0]!.attempt);
  });

  afterEach(async () => {
    await teardown(source);
    await teardown(dest);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("reconciles the analysed parts under the destination instead of failing on a dead FK", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "s",
        parts: [{ name: "The Critic", roleCategory: "MANAGER", description: "d" }],
      }),
    );
    await claimCommits();

    await expect(analyzeStage.run(ctx())).resolves.toBeUndefined();

    const parts = await sql<{ user_id: string; name: string }[]>`
      select user_id, name from public.parts where name = 'The Critic'
    `;
    expect(parts).toHaveLength(1);
    expect(parts[0]!.user_id).toBe(dest.userId);
    const mentions = await sql<{ user_id: string }[]>`
      select user_id from public.entry_parts where entry_id = ${entryId}
    `;
    expect(mentions.map((m) => m.user_id)).toEqual([dest.userId]);
  });

  it("clears a re-owned crisis entry's parts, which the source uid matched none of", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "explore it", parts: [] }));
    // The previous, non-crisis run's mentions — re-owned by the claim along with the entry.
    await sql`
      insert into public.entry_parts (entry_id, user_id, name, role_category)
      values (${entryId}, ${source.userId}, 'The Critic', 'MANAGER')
    `;
    // The claim re-owns `entry_parts` in the same transaction, BEFORE it deletes the
    // anonymous account — so the mention is still there, under the destination, when this
    // stage's delete goes looking for it under the source.
    await sql`update public.entry_parts set user_id = ${dest.userId} where entry_id = ${entryId}`;
    await claimCommits();

    await analyzeStage.run(ctx({ transcript: "I want to die" }));

    const left = await sql`select 1 from public.entry_parts where entry_id = ${entryId}`;
    expect(left).toHaveLength(0);
  });

  it("reconciles detected persons under the destination", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ persons: [{ name: "Sarah", relationship: "boss", kind: "person" }] }),
    );
    await claimCommits();

    await expect(detectPersonsStage.run(ctx())).resolves.toBeUndefined();

    const persons = await sql<{ user_id: string }[]>`
      select user_id from public.persons where name = 'Sarah'
    `;
    expect(persons).toHaveLength(1);
    expect(persons[0]!.user_id).toBe(dest.userId);
  });

  it("maps relationships between the destination's parts, not none at all", async () => {
    // Both parts belong to the destination after the claim, so the source-scoped lookups
    // this stage used to issue found neither and it wrote nothing while reporting success.
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${dest.userId}, 'The Manager', 'the_manager', 'MANAGER'),
             (${dest.userId}, 'The Critic', 'the_critic', 'PROTECTOR')
    `;
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        relationships: [
          { sourceName: "The Manager", targetName: "The Critic", type: "protective", strength: 0.8 },
        ],
      }),
    );
    await claimCommits();

    await mapRelationshipsStage.run(
      ctx({
        analysis: {
          title: null,
          mood: { primary: "tense", score: 4 },
          themes: [],
          summary: "s",
          parts: [
            { name: "The Manager", roleCategory: "MANAGER", stance: null },
            { name: "The Critic", roleCategory: "PROTECTOR", stance: null },
          ],
          crisisDetected: false,
        },
      }),
    );

    const rels = await sql<{ user_id: string; type: string }[]>`
      select user_id, type from public.part_relationships where user_id = ${dest.userId}
    `;
    expect(rels).toHaveLength(1);
    expect(rels[0]!.type).toBe("protective");
    const evidence = await sql<{ entry_id: string; user_id: string; source_kind: string; type: string }[]>`
      select entry_id, user_id, source_kind, type
        from public.part_relationship_evidence
       where relationship_id = (select id from public.part_relationships where user_id = ${dest.userId})
    `;
    expect(evidence).toEqual([{ entry_id: entryId, user_id: dest.userId, source_kind: "lived_take", type: "protective" }]);
  });

  it("records unsent-letter provenance separately from lived entries", async () => {
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${source.userId}, 'The Manager', 'the_manager', 'MANAGER'),
             (${source.userId}, 'The Critic', 'the_critic', 'PROTECTOR')
    `;
    await sql`update public.entries set letter_kind = 'to_part', letter_addressee_name = 'The Critic' where id = ${entryId}`;
    vi.mocked(chat).mockResolvedValue(JSON.stringify({
      relationships: [{ sourceName: "The Manager", targetName: "The Critic", type: "protective", strength: 0.8 }],
    }));

    await mapRelationshipsStage.run(ctx({
      analysis: {
        title: null, mood: { primary: "tense", score: 4 }, themes: [], summary: "s",
        parts: [
          { name: "The Manager", roleCategory: "MANAGER", stance: null },
          { name: "The Critic", roleCategory: "PROTECTOR", stance: null },
        ], crisisDetected: false,
      },
    }));

    const rows = await sql<{ source_kind: string }[]>`
      select source_kind from public.part_relationship_evidence where entry_id = ${entryId}
    `;
    expect(rows).toEqual([{ source_kind: "unsent_letter" }]);
  });

  it("records journal-export provenance separately from a lived take", async () => {
    const [batch] = await sql<{ id: string }[]>`
      insert into public.entry_imports (user_id, source_kind, entry_count)
      values (${source.userId}, 'journal_export', 1) returning id
    `;
    await sql`update public.entries set source = 'import', import_id = ${batch!.id} where id = ${entryId}`;
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${source.userId}, 'The Manager', 'the_manager', 'MANAGER'),
             (${source.userId}, 'The Critic', 'the_critic', 'PROTECTOR')
    `;
    vi.mocked(chat).mockResolvedValue(JSON.stringify({
      relationships: [{ sourceName: "The Manager", targetName: "The Critic", type: "protective", strength: 0.8 }],
    }));

    await mapRelationshipsStage.run(ctx({
      analysis: {
        title: null, mood: { primary: "tense", score: 4 }, themes: [], summary: "s",
        parts: [
          { name: "The Manager", roleCategory: "MANAGER", stance: null },
          { name: "The Critic", roleCategory: "PROTECTOR", stance: null },
        ], crisisDetected: false,
      },
    }));

    const rows = await sql<{ source_kind: string }[]>`
      select source_kind from public.part_relationship_evidence where entry_id = ${entryId}
    `;
    expect(rows).toEqual([{ source_kind: "journal_export" }]);
  });

  it("records the type each entry asserted, and a re-run of the entry replaces it (GOO-975)", async () => {
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${source.userId}, 'The Manager', 'the_manager', 'MANAGER'),
             (${source.userId}, 'The Critic', 'the_critic', 'PROTECTOR')
    `;
    const mapAs = async (type: string) => {
      vi.mocked(chat).mockResolvedValue(JSON.stringify({
        relationships: [{ sourceName: "The Manager", targetName: "The Critic", type, strength: 0.8 }],
      }));
      await mapRelationshipsStage.run(ctx({
        analysis: {
          title: null, mood: { primary: "tense", score: 4 }, themes: [], summary: "s",
          parts: [
            { name: "The Manager", roleCategory: "MANAGER", stance: null },
            { name: "The Critic", roleCategory: "PROTECTOR", stance: null },
          ], crisisDetected: false,
        },
      }));
    };

    await mapAs("blended");
    await mapAs("supportive");

    const rows = await sql<{ edge_type: string; evidence_type: string }[]>`
      select r.type as edge_type, re.type as evidence_type
        from public.part_relationship_evidence re
        join public.part_relationships r on r.id = re.relationship_id
       where re.entry_id = ${entryId}
    `;
    expect(rows).toEqual([{ edge_type: "supportive", evidence_type: "supportive" }]);
  });
});
