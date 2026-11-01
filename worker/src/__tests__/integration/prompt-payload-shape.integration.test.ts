import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { sql } from "../../db.ts";
import { replaceOpenPartDisambiguations, type ConfirmedPair, type LoadedDupPart } from "../../stages/detect-duplicates.ts";
import {
  replaceOpenPersonDisambiguations,
  type ConfirmedPersonPair,
  type LoadedDupPerson,
} from "../../stages/detect-person-duplicates.ts";
import { replaceOpenRenamePrompts, type ConfirmedRename, type LoadedRenamePart } from "../../stages/detect-rename-candidates.ts";
import { queueLabelDisambiguation } from "../../stages/analyze.ts";
import { buildCategoryGapPrompt, insertCategoryGapPrompt } from "../../stages/suggest-prompts.ts";
import { categoryGapIntent, CATEGORY_PROMPTS } from "../../stages/roleCategoryGap.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";

/**
 * GOO-939: every worker writer of prompts.payload stores a jsonb OBJECT, read back through SQL.
 *
 * postgres.js binds a JS string to a bare `$n::jsonb` as a jsonb string scalar, so
 * `payload->>'key'` is NULL and the app's payload reader drops the row's payload. Production held
 * nothing but strings. The earlier tests missed it because they asserted only
 * `payload->>'source' = null`, which a string and a source-less object both satisfy. These read
 * `jsonb_typeof` and a key the writer actually sets. Synthetic names only.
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

async function payloadOf(type: string) {
  return sql<{ shape: string; reason: string | null; suggested: string | null; kind: string | null; entryId: string | null }[]>`
    select jsonb_typeof(payload) as shape, payload->>'reason' as reason,
           payload->>'suggestedName' as suggested, payload->>'kind' as kind, payload->>'entryId' as "entryId"
    from public.prompts where user_id = ${fx.userId} and type = ${type}::public.prompt_type
  `;
}

async function seedPart(id: string, name: string, roleCategory = "MANAGER") {
  await sql`
    insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, created_at, updated_at)
    values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), ${roleCategory}::public.role_category, 1, now(), now())
  `;
}

async function seedPerson(id: string, name: string) {
  await sql`
    insert into public.persons (id, user_id, name, canonical_name, kind)
    values (${id}, ${fx.userId}, ${name}, lower(${name}), 'person')
  `;
}

/** A migration's SQL, found by name rather than number: numbers are assigned when a PR lands. */
function migrationSql(suffix: string): string {
  const dir = new URL("../../../../supabase/migrations/", import.meta.url);
  const file = readdirSync(dir).find((f) => f.endsWith(suffix));
  if (!file) throw new Error(`no migration ends with ${suffix}`);
  return readFileSync(new URL(file, dir), "utf8");
}

async function constraintValidated(): Promise<boolean> {
  const [row] = await sql<{ ok: boolean | null }[]>`
    select (select convalidated from pg_constraint
             where conrelid = 'public.prompts'::regclass and conname = 'prompts_payload_is_object') as ok
  `;
  return row?.ok === true;
}

describeDb("prompts.payload is a jsonb object for every worker writer (real database)", () => {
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

  it("detect-duplicates writes an object", async () => {
    await seedPart(ids.a, "The Worrier");
    await seedPart(ids.b, "The Fretter");
    const pair: ConfirmedPair = {
      a: part(ids.a, "The Worrier"),
      b: part(ids.b, "The Fretter"),
      suggestedName: "The Worrier",
      confidence: 0.9,
      reason: "synthetic",
    };
    const entryId = randomUUID();
    const noKeys = await loadNameKeys(fx.userId, { enabled: false });
    await sql.begin(async (tx) => replaceOpenPartDisambiguations(tx, fx.userId, [pair], entryId, {}, noKeys));
    expect(await payloadOf("disambiguate")).toEqual([
      { shape: "object", reason: "synthetic", suggested: "The Worrier", kind: null, entryId },
    ]);
  });

  it("detect-duplicates leaves out a suggested name merge_parts would refuse", async () => {
    await seedPart(ids.a, "The Worrier");
    await seedPart(ids.b, "The Fretter");
    await seedPart(ids.c, "The Anxious One");
    const pair = (suggestedName: string): ConfirmedPair => ({
      a: part(ids.a, "The Worrier"),
      b: part(ids.b, "The Fretter"),
      suggestedName,
      confidence: 0.9,
      reason: "synthetic",
    });
    // A third part already holds the name: merged_name_collision on every tap.
    const noKeys = await loadNameKeys(fx.userId, { enabled: false });
    await sql.begin(async (tx) => replaceOpenPartDisambiguations(tx, fx.userId, [pair("the anxious one")], randomUUID(), {}, noKeys));
    const [row] = await sql<{ has: boolean; reason: string }[]>`
      select payload ? 'suggestedName' as has, payload->>'reason' as reason from public.prompts
      where user_id = ${fx.userId} and type = 'disambiguate'
    `;
    expect(row).toEqual({ has: false, reason: "synthetic" });
  });

  it("detect-person-duplicates writes an object", async () => {
    await seedPerson(ids.a, "Jon");
    await seedPerson(ids.b, "Jonathan");
    const pair: ConfirmedPersonPair = {
      a: person(ids.a, "Jon"),
      b: person(ids.b, "Jonathan"),
      confidence: 0.9,
      reason: "synthetic",
    };
    const entryId = randomUUID();
    const noKeys = await loadNameKeys(fx.userId, { enabled: false });
    await sql.begin(async (tx) => replaceOpenPersonDisambiguations(tx, fx.userId, [pair], entryId, noKeys));
    expect(await payloadOf("disambiguate")).toEqual([
      // No merged name: merge_persons takes none (GOO-1134).
      { shape: "object", reason: "synthetic", suggested: null, kind: null, entryId },
    ]);
  });

  it("detect-rename-candidates writes an object", async () => {
    await seedPart(ids.a, "Part 1");
    const rename: ConfirmedRename = {
      part: { id: ids.a, name: "Part 1", stored_name: "Part 1", canonical_name: "part 1", role_category: "MANAGER", description: null } as LoadedRenamePart,
      suggestedName: "The Planner",
      suggestedCanonical: "the planner",
      confidence: 0.9,
      reason: "synthetic",
    };
    const entryId = randomUUID();
    const noKeys = await loadNameKeys(fx.userId, { enabled: false });
    await sql.begin(async (tx) => replaceOpenRenamePrompts(tx, fx.userId, [rename], entryId, noKeys));
    expect(await payloadOf("rename")).toEqual([
      { shape: "object", reason: "synthetic", suggested: "The Planner", kind: null, entryId },
    ]);
  });

  it("analyze's user-label prompt includes its source entry", async () => {
    await seedPart(ids.a, "The Vigilant Editor");
    await seedPart(ids.b, "The Critic");
    const entryId = randomUUID();
    await sql.begin(async (tx) =>
      queueLabelDisambiguation(
        tx,
        fx.userId,
        entryId,
        { id: ids.a, name: "The Vigilant Editor" },
        { id: ids.b, name: "The Critic" },
        await loadNameKeys(fx.userId, { enabled: false }),
      ),
    );
    expect(await payloadOf("disambiguate")).toEqual([
      {
        shape: "object",
        reason: "You named this part yourself, so it was kept apart from an existing part with a different name.",
        suggested: null,
        kind: null,
        entryId,
      },
    ]);
  });

  it("the category-gap prompt round-trips: written as an object, and a dismissed one is not offered again", async () => {
    // Six parts with no FIREFIGHTER: that category is the gap.
    for (const [i, cat] of (["MANAGER", "MANAGER", "PROTECTOR", "PROTECTOR", "EXILE", "EXILE"] as const).entries()) {
      await seedPart(randomUUID(), `Synthetic ${i}`, cat);
    }
    const first = await buildCategoryGapPrompt(fx.userId);
    expect(first?.text).toBe(CATEGORY_PROMPTS.FIREFIGHTER[0]);
    const noKeys = await loadNameKeys(fx.userId, { enabled: false });
    await sql.begin(async (tx) => insertCategoryGapPrompt(tx, fx.userId, first!, noKeys));
    expect(await payloadOf("gap_fill")).toEqual([
      { shape: "object", reason: null, suggested: null, kind: "role_category_gap", entryId: null },
    ]);

    await sql`update public.prompts set status = 'dismissed' where user_id = ${fx.userId} and type = 'gap_fill'`;
    const next = await buildCategoryGapPrompt(fx.userId);
    expect(next).toEqual({ text: CATEGORY_PROMPTS.FIREFIGHTER[1], intent: categoryGapIntent("FIREFIGHTER") });
  });

  it("the repair migration turns production-shaped string rows into objects and leaves objects alone", async () => {
    // Production held these rows before the constraint existed. Drop it for this test only, and
    // put it back however the test ends: the database is shared with every other suite.
    await sql`alter table public.prompts drop constraint if exists prompts_payload_is_object`;
    try {
      await seedPart(ids.a, "The Worrier");
      await seedPart(ids.b, "The Fretter");
      const legacy = JSON.stringify({ suggestedName: "The Worrier", confidence: 0.8, reason: "legacy" });
      // Exactly what the old writers stored: a JSON string scalar holding the document.
      await sql`
        insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority, status)
        values (${fx.userId}, 'disambiguate', 'synthetic', 'part', ${ids.a}, ${ids.b}, to_jsonb(${legacy}::text), 4, 'dismissed')
      `;
      await sql`
        insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority)
        values (${fx.userId}, 'gap_fill', 'synthetic', null, null, to_jsonb(${JSON.stringify(categoryGapIntent("EXILE"))}::text), 4)
      `;
      // A string that does not hold an object is left as it is rather than failing the migration.
      await sql`
        insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority)
        values (${fx.userId}, 'rename', 'synthetic', 'part', ${ids.a}, to_jsonb('not json'::text), 4)
      `;
      await sql`
        insert into public.prompts (user_id, type, text, target_kind, target_id, payload, priority)
        values (${fx.userId}, 'enrich', 'synthetic', 'part', ${ids.b}, '{"reason": "already an object"}'::jsonb, 3)
      `;
      expect((await payloadOf("disambiguate"))[0]!.shape).toBe("string");
      // An open merge question whose suggested name now belongs to a third part, and one that is fine.
      await seedPart(ids.c, "The Anxious One");
      await seedPart(ids.d, "The Keeper");
      await sql`
        insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority)
        values (${fx.userId}, 'disambiguate', 'collides', 'part', ${ids.a}, ${ids.b},
                to_jsonb(${JSON.stringify({ suggestedName: "The Anxious One", reason: "legacy" })}::text), 4),
               (${fx.userId}, 'disambiguate', 'fine', 'part', ${ids.c}, ${ids.d},
                to_jsonb(${JSON.stringify({ suggestedName: "The Keeper", reason: "legacy" })}::text), 4)
      `;

      await sql.begin(async (tx) => tx.unsafe(migrationSql("_prompt_payload_objects.sql")));

      const merges = await sql<{ text: string; status: string; shape: string; suggested: string | null }[]>`
        select text, status::text, jsonb_typeof(payload) as shape, payload->>'suggestedName' as suggested
        from public.prompts where user_id = ${fx.userId} and type = 'disambiguate' order by text, status
      `;
      expect(merges).toEqual([
        { text: "collides", status: "open", shape: "object", suggested: null },
        { text: "fine", status: "open", shape: "object", suggested: "The Keeper" },
        // Not open, so its name is left as it was: only an open question can be merged from.
        { text: "synthetic", status: "dismissed", shape: "object", suggested: "The Worrier" },
      ]);
      expect((await payloadOf("gap_fill"))[0]).toMatchObject({ shape: "object", kind: "role_category_gap" });
      expect((await payloadOf("rename"))[0]!.shape).toBe("string");
      expect(await payloadOf("enrich")).toEqual([
        { shape: "object", reason: "already an object", suggested: null, kind: null, entryId: null },
      ]);

      // The constraint migration refuses to validate over a payload the repair could not convert,
      // rather than discarding it, and restores the constraint once there is none.
      const constraint = migrationSql("_prompt_payload_is_object.sql");
      await expect(sql.begin(async (tx) => tx.unsafe(constraint))).rejects.toMatchObject({ code: "23514" });
      await sql`delete from public.prompts where user_id = ${fx.userId} and type = 'rename'`;
      await sql.begin(async (tx) => tx.unsafe(constraint));
      expect(await constraintValidated()).toBe(true);
    } finally {
      await sql`delete from public.prompts where user_id = ${fx.userId}`;
      if (!(await constraintValidated())) await sql.begin(async (tx) => tx.unsafe(migrationSql("_prompt_payload_is_object.sql")));
    }
  });
});
