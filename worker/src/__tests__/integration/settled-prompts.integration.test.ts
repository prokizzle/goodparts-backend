import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { replaceOpenPartDisambiguations, type ConfirmedPair, type LoadedDupPart } from "../../stages/detect-duplicates.ts";
import {
  replaceOpenPersonDisambiguations,
  type ConfirmedPersonPair,
  type LoadedDupPerson,
} from "../../stages/detect-person-duplicates.ts";
import { replaceOpenRenamePrompts, type ConfirmedRename, type LoadedRenamePart } from "../../stages/detect-rename-candidates.ts";
import { queueLabelDisambiguation } from "../../stages/analyze.ts";
import { loadSettledPairKeys, loadSettledRenameTargets, pairKey } from "../../stages/settled-prompts.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";

/**
 * GOO-939: a question the user dismissed or answered does not come back.
 *
 * Reported in production: a part pair dismissed on 2026-10-02 and asked again on 2026-10-03, and a
 * person pair dismissed twice on 2026-09-26 and asked again on 2026-10-03.
 * Each stage replaced its open slice on the next entry and deduped against OPEN prompts only. The
 * pairs here are stored in the opposite order to the dismissed row, because the stages order a
 * pair by frequency, which changes between runs. Synthetic names only.
 */

let fx: Fixture;
const ids = { a: "", b: "", c: "", d: "" };

const part = (id: string, name: string): LoadedDupPart =>
  ({ id, name, stored_name: name, canonical_name: name.toLowerCase(), role_category: "MANAGER", description: null, frequency: 1 }) as LoadedDupPart;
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
const partPair = (a: string, an: string, b: string, bn: string): ConfirmedPair => ({
  a: part(a, an),
  b: part(b, bn),
  suggestedName: an,
  confidence: 0.9,
  reason: "synthetic",
});
const personPair = (a: string, an: string, b: string, bn: string): ConfirmedPersonPair => ({
  a: person(a, an),
  b: person(b, bn),
  confidence: 0.9,
  reason: "synthetic",
});

async function settle(type: string, kind: string, a: string, b: string | null, status: string) {
  await sql`
    insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority, status)
    values (${fx.userId}, ${type}::public.prompt_type, 'synthetic', ${kind}, ${a}, ${b},
            '{"reason": "earlier"}'::jsonb, 4, ${status}::public.prompt_status)
  `;
}

async function openPrompts(type: string, kind: string) {
  return sql<{ target_id: string; target_id_2: string | null }[]>`
    select target_id, target_id_2 from public.prompts
    where user_id = ${fx.userId} and status = 'open' and type = ${type}::public.prompt_type and target_kind = ${kind}
    order by target_id
  `;
}

async function seedPart(id: string, name: string) {
  await sql`
    insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, created_at, updated_at)
    values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', 1, now(), now())
  `;
}

async function seedPerson(id: string, name: string) {
  await sql`
    insert into public.persons (id, user_id, name, canonical_name, kind)
    values (${id}, ${fx.userId}, ${name}, lower(${name}), 'person')
  `;
}

describeDb("settled prompts are not asked again (real database)", () => {
  beforeEach(async () => {
    fx = await seedUser();
    for (const key of Object.keys(ids) as (keyof typeof ids)[]) ids[key] = randomUUID();
  });

  afterEach(async () => {
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("detect-duplicates does not re-ask a dismissed part pair, in either order, and still asks a new one", async () => {
    await seedPart(ids.a, "The Fogger");
    await seedPart(ids.b, "The Blank Wall");
    await seedPart(ids.c, "The Worrier");
    await seedPart(ids.d, "The Fretter");
    await settle("disambiguate", "part", ids.a, ids.b, "dismissed");

    await sql.begin(async (tx) =>
      replaceOpenPartDisambiguations(tx, fx.userId, [
        partPair(ids.b, "The Blank Wall", ids.a, "The Fogger"),
        partPair(ids.c, "The Worrier", ids.d, "The Fretter"),
      ], randomUUID(), {}, await loadNameKeys(fx.userId, { enabled: false })),
    );

    expect(await openPrompts("disambiguate", "part")).toEqual([{ target_id: ids.c, target_id_2: ids.d }]);
  });

  it("detect-person-duplicates does not re-ask a person pair dismissed twice, nor one answered", async () => {
    await seedPerson(ids.a, "Rafe");
    await seedPerson(ids.b, "Raphael");
    await seedPerson(ids.c, "Jon");
    await seedPerson(ids.d, "Jonathan");
    await settle("disambiguate", "person", ids.a, ids.b, "dismissed");
    await settle("disambiguate", "person", ids.b, ids.a, "dismissed");
    await settle("disambiguate", "person", ids.c, ids.d, "answered");

    await sql.begin(async (tx) =>
      replaceOpenPersonDisambiguations(tx, fx.userId, [
        personPair(ids.b, "Raphael", ids.a, "Rafe"),
        personPair(ids.d, "Jonathan", ids.c, "Jon"),
      ], randomUUID(), await loadNameKeys(fx.userId, { enabled: false })),
    );

    expect(await openPrompts("disambiguate", "person")).toEqual([]);
  });

  it("analyze does not re-queue its user-label question for a pair the user dismissed", async () => {
    await seedPart(ids.a, "The Vigilant Editor");
    await seedPart(ids.b, "The Critic");
    await settle("disambiguate", "part", ids.b, ids.a, "dismissed");

    await sql.begin(async (tx) =>
      queueLabelDisambiguation(
        tx,
        fx.userId,
        randomUUID(),
        { id: ids.a, name: "The Vigilant Editor" },
        { id: ids.b, name: "The Critic" },
        await loadNameKeys(fx.userId, { enabled: false }),
      ),
    );

    expect(await openPrompts("disambiguate", "part")).toEqual([]);
  });

  it("detect-rename-candidates does not re-suggest a rename for a part whose suggestion was dismissed", async () => {
    await seedPart(ids.a, "Part 1");
    await seedPart(ids.b, "Part 2");
    await settle("rename", "part", ids.a, null, "dismissed");
    const rename = (id: string, name: string, to: string): ConfirmedRename => ({
      part: { id, name, stored_name: name, canonical_name: name.toLowerCase(), role_category: "MANAGER", description: null } as LoadedRenamePart,
      suggestedName: to,
      suggestedCanonical: to.toLowerCase(),
      confidence: 0.9,
      reason: "synthetic",
    });

    await sql.begin(async (tx) =>
      replaceOpenRenamePrompts(
        tx,
        fx.userId,
        [rename(ids.a, "Part 1", "The Planner"), rename(ids.b, "Part 2", "The Keeper")],
        randomUUID(),
        await loadNameKeys(fx.userId, { enabled: false }),
      ),
    );

    expect(await openPrompts("rename", "part")).toEqual([{ target_id: ids.b, target_id_2: null }]);
  });

  it("the loaders read what the stages filter candidates by, before the model call", async () => {
    await settle("disambiguate", "part", ids.b, ids.a, "dismissed");
    await settle("disambiguate", "part", ids.c, ids.d, "open");
    await settle("disambiguate", "person", ids.c, ids.d, "answered");
    await settle("rename", "part", ids.a, null, "answered");
    await settle("rename", "part", ids.b, null, "open");

    expect(await loadSettledPairKeys(sql, fx.userId, "part")).toEqual(new Set([pairKey(ids.a, ids.b)]));
    expect(await loadSettledPairKeys(sql, fx.userId, "person")).toEqual(new Set([pairKey(ids.c, ids.d)]));
    expect(await loadSettledRenameTargets(sql, fx.userId)).toEqual(new Set([ids.a]));
  });
});
