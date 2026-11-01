import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import * as stage from "../../stages/detect-person-duplicates.ts";
import type { ConfirmedPersonPair, LoadedDupPerson } from "../../stages/detect-person-duplicates.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";
import { loadNameKeys, type NameKeys } from "../../sealing/name-keys.ts";

/**
 * GOO-938: reconcile_person queues a person `disambiguate` prompt (payload.source =
 * 'relationship_guard') when it records a relationship-only mention apart from a person named by a
 * different relationship ("my stepmom" kept apart from Mom). detect-person-duplicates runs after it
 * and replaces its own open slice of person disambiguate prompts. That replace must:
 *   - keep a guard prompt while both of its people exist,
 *   - not ask again about a pair a guard prompt already asked about, open or dismissed, in either order,
 *   - delete a guard prompt whose person was merged away or deleted, on every run, including a run
 *     that confirms nothing (prompts are soft references, and nothing else cleans these up).
 * Same pattern as GOO-928's detect-duplicates fix. Since GOO-1031 PR2 a guard prompt is known by
 * prompts.source, which the fill trigger sets from the payload and reconcile_person_sealed writes
 * itself; the payload's own source no longer decides. Synthetic names only.
 */

type Replace = (tx: unknown, userId: string, confirmed: ConfirmedPersonPair[], entryId: string, keys: NameKeys) => Promise<void>;
type Cleanup = (tx: unknown, userId: string) => Promise<void>;
const replaceOpenPersonDisambiguations = (stage as unknown as { replaceOpenPersonDisambiguations?: Replace })
  .replaceOpenPersonDisambiguations;
const deleteOrphanGuardPrompts = (stage as unknown as { deleteOrphanGuardPrompts?: Cleanup }).deleteOrphanGuardPrompts;

let fx: Fixture;
/** The writer's keys, off: it inserts plaintext, as before goodparts-cje. */
const noKeys: NameKeys = await loadNameKeys("00000000-0000-4000-8000-000000000000", { enabled: false });
const ids = { mom: "", step: "", jon: "", jonathan: "", ana: "", anna: "" };

const person = (id: string, name: string): LoadedDupPerson => ({
  id,
  name,
  stored_name: name,
  canonical_name: name.toLowerCase(),
  relationship: null,
  frequency: 1,
  embedding: null,
  embedding_hash: null,
});

const confirmed = (a: [string, string], b: [string, string]): ConfirmedPersonPair => ({
  a: person(...a),
  b: person(...b),
  confidence: 0.9,
  reason: "synthetic",
});

async function personPrompts() {
  return sql<{ target_id: string; target_id_2: string; source: string | null; status: string }[]>`
    select target_id, target_id_2, source, status::text as status from public.prompts
    where user_id = ${fx.userId} and type = 'disambiguate' and target_kind = 'person'
    order by created_at, target_id
  `;
}

async function insertPrompt(a: string, b: string, payload: Record<string, unknown>, status = "open", source: string | null = null) {
  await sql`
    insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority, status, source)
    values (${fx.userId}, 'disambiguate', 'synthetic', 'person', ${a}, ${b}, ${JSON.stringify(payload)}::text::jsonb, 4,
            ${status}::public.prompt_status, ${source})
  `;
}

const GUARD = { suggestedName: "Mom", reason: "synthetic", source: "relationship_guard" };

describeDb("detect-person-duplicates keeps reconcile_person's guard prompts (real database)", () => {
  beforeEach(async () => {
    fx = await seedUser();
    const names: Record<keyof typeof ids, string> = {
      mom: "Mom",
      step: "Stepmother",
      jon: "Jon",
      jonathan: "Jonathan",
      ana: "Ana",
      anna: "Anna",
    };
    for (const key of Object.keys(names) as (keyof typeof ids)[]) {
      ids[key] = randomUUID();
      await sql`
        insert into public.persons (id, user_id, name, canonical_name, kind, frequency)
        values (${ids[key]}, ${fx.userId}, ${names[key]}, public.canonicalize_part_name(${names[key]}), 'person', 1)
      `;
    }
  });

  afterEach(async () => {
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("exports the replace and the orphan cleanup", () => {
    expect(typeof replaceOpenPersonDisambiguations).toBe("function");
    expect(typeof deleteOrphanGuardPrompts).toBe("function");
  });

  it("knows a guard prompt by prompts.source: the fill trigger's, and one whose payload carries none", async () => {
    // The fill trigger sets source from the payload (the deployed v1 reconcile_person's prompts).
    await insertPrompt(ids.mom, ids.step, GUARD);
    // A guard prompt as reconcile_person_sealed writes it once step 15 drops the payload's copy.
    await insertPrompt(ids.ana, ids.anna, { suggestedName: "Ana", reason: "synthetic" }, "dismissed", "relationship_guard");

    await sql.begin((tx) =>
      replaceOpenPersonDisambiguations!(tx, fx.userId, [confirmed([ids.anna, "Anna"], [ids.ana, "Ana"])], randomUUID(), noKeys),
    );

    expect((await personPrompts()).map((p) => [p.target_id, p.target_id_2, p.source, p.status])).toEqual([
      [ids.mom, ids.step, "relationship_guard", "open"],
      [ids.ana, ids.anna, "relationship_guard", "dismissed"],
    ]);
  });

  it("replaces its own open prompts but keeps the relationship_guard one", async () => {
    await insertPrompt(ids.mom, ids.step, GUARD);
    await insertPrompt(ids.ana, ids.anna, { confidence: 0.7 });

    await sql.begin((tx) =>
      replaceOpenPersonDisambiguations!(tx, fx.userId, [confirmed([ids.jon, "Jon"], [ids.jonathan, "Jonathan"])], randomUUID(), noKeys),
    );

    const pairs = (await personPrompts()).map((p) => [p.target_id, p.target_id_2, p.source]);
    expect(pairs).toContainEqual([ids.mom, ids.step, "relationship_guard"]);
    expect(pairs).toContainEqual([ids.jon, ids.jonathan, null]);
    expect(pairs).not.toContainEqual([ids.ana, ids.anna, null]);
    expect(pairs).toHaveLength(2);
  });

  it("does not add a second prompt for a pair a guard prompt already asks about, in either order", async () => {
    await insertPrompt(ids.mom, ids.step, GUARD);

    await sql.begin((tx) =>
      replaceOpenPersonDisambiguations!(tx, fx.userId, [confirmed([ids.step, "Stepmother"], [ids.mom, "Mom"])], randomUUID(), noKeys),
    );

    const prompts = await personPrompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.source).toBe("relationship_guard");
  });

  it("does not propose again a pair the user dismissed as a guard prompt", async () => {
    await insertPrompt(ids.mom, ids.step, GUARD, "dismissed");

    await sql.begin((tx) =>
      replaceOpenPersonDisambiguations!(tx, fx.userId, [confirmed([ids.mom, "Mom"], [ids.step, "Stepmother"])], randomUUID(), noKeys),
    );

    const prompts = await personPrompts();
    expect(prompts.map((p) => [p.source, p.status])).toEqual([["relationship_guard", "dismissed"]]);
  });

  it("waits for the account lock, so a concurrent reconcile_person cannot slip a guard prompt past it", async () => {
    // reconcile_person runs under writeUnderEntryOwner (lock_account_for_write). Without the same
    // lock, its guard prompt could commit between this replace's read of the asked pairs and its
    // insert, and the user would get two prompts for one pair.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let signalLocked!: () => void;
    const locked = new Promise<void>((resolve) => (signalLocked = resolve));
    const holder = sql.begin(async (tx) => {
      await tx`select public.lock_account_for_write(${fx.userId}::uuid)`;
      signalLocked();
      await held;
    });
    await locked;

    let finished = false;
    const replace = sql
      .begin((tx) => replaceOpenPersonDisambiguations!(tx, fx.userId, [], randomUUID(), noKeys))
      .then(() => {
        finished = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(finished).toBe(false);

    release();
    await holder;
    await replace;
    expect(finished).toBe(true);
  });

  it("deletes a guard prompt whose person no longer exists, and keeps the rest", async () => {
    await insertPrompt(ids.mom, ids.step, GUARD);
    await insertPrompt(ids.jon, ids.jonathan, { ...GUARD, suggestedName: "Jon" }, "dismissed");
    await insertPrompt(ids.ana, ids.anna, { confidence: 0.7 });
    // The user merged Stepmother into Mom: merge_persons deletes the secondary, not its prompts.
    await sql`delete from public.persons where id = ${ids.step}`;
    await sql`delete from public.persons where id = ${ids.jonathan}`;

    await sql.begin((tx) => deleteOrphanGuardPrompts!(tx, fx.userId));

    const pairs = (await personPrompts()).map((p) => [p.target_id, p.target_id_2, p.source]);
    expect(pairs).toEqual([[ids.ana, ids.anna, null]]);
  });

  it("cleans orphan guard prompts on a run that confirms nothing", async () => {
    // One person left: the stage returns before any model call, the early-return path.
    await insertPrompt(ids.mom, ids.step, GUARD);
    await sql`delete from public.persons where user_id = ${fx.userId} and id <> ${ids.mom}`;

    await stage.detectPersonDuplicatesStage.run({ entryId: randomUUID(), userId: fx.userId, transcript: "", cleanedTranscript: "" });

    expect(await personPrompts()).toEqual([]);
  });
});
