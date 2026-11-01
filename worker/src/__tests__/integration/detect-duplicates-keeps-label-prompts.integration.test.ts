import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { replaceOpenPartDisambiguations, type ConfirmedPair, type LoadedDupPart } from "../../stages/detect-duplicates.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";

/**
 * GOO-928: analyze queues a part `disambiguate` prompt (payload.source = 'analyze_user_label')
 * when it keeps a user-named part apart from the roster. detect-duplicates runs later in the same
 * pipeline and replaces its own open slice of part disambiguate prompts. That replace must leave
 * analyze's question alone, or the "ask instead of merge" behaviour is silently undone. Synthetic
 * names only.
 */

let fx: Fixture;
const ids = { editor: "", critic: "", pleaser: "", helper: "", worrier: "", fretter: "" };

const part = (id: string, name: string): LoadedDupPart =>
  ({ id, name, stored_name: name, canonical_name: name.toLowerCase(), role_category: "MANAGER", description: null, frequency: 1 }) as LoadedDupPart;

const confirmed = (a: [string, string], b: [string, string]): ConfirmedPair => ({
  a: part(...a),
  b: part(...b),
  suggestedName: b[1],
  confidence: 0.9,
  reason: "synthetic",
});

async function openPartPrompts() {
  return sql<{ target_id: string; target_id_2: string; source: string | null }[]>`
    select target_id, target_id_2, payload->>'source' as source from public.prompts
    where user_id = ${fx.userId} and status = 'open' and type = 'disambiguate' and target_kind = 'part'
    order by created_at, target_id
  `;
}

async function insertPrompt(a: string, b: string, payload: Record<string, unknown>) {
  await sql`
    insert into public.prompts (user_id, type, text, target_kind, target_id, target_id_2, payload, priority)
    values (${fx.userId}, 'disambiguate', 'synthetic', 'part', ${a}, ${b}, ${JSON.stringify(payload)}::text::jsonb, 4)
  `;
}

describeDb("detect-duplicates keeps analyze's label prompts (real database)", () => {
  beforeEach(async () => {
    fx = await seedUser();
    const names: Record<keyof typeof ids, string> = {
      editor: "The Vigilant Editor",
      critic: "The Critic",
      pleaser: "The Pleaser",
      helper: "The Helper",
      worrier: "The Worrier",
      fretter: "The Fretter",
    };
    for (const key of Object.keys(names) as (keyof typeof ids)[]) {
      ids[key] = randomUUID();
      await sql`
        insert into public.parts (id, user_id, name, canonical_name, role_category, frequency, created_at, updated_at)
        values (${ids[key]}, ${fx.userId}, ${names[key]}, public.canonicalize_part_name(${names[key]}), 'MANAGER', 1, now(), now())
      `;
    }
  });

  afterEach(async () => {
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("replaces its own open prompts but keeps the analyze_user_label one", async () => {
    await insertPrompt(ids.editor, ids.critic, { source: "analyze_user_label" });
    await insertPrompt(ids.pleaser, ids.helper, { confidence: 0.7 });

    await sql.begin(async (tx) =>
      replaceOpenPartDisambiguations(tx, fx.userId, [
        confirmed([ids.worrier, "The Worrier"], [ids.fretter, "The Fretter"]),
      ], randomUUID(), {}, await loadNameKeys(fx.userId, { enabled: false })),
    );

    const open = await openPartPrompts();
    const pairs = open.map((p) => [p.target_id, p.target_id_2, p.source]);
    expect(pairs).toContainEqual([ids.editor, ids.critic, "analyze_user_label"]);
    expect(pairs).toContainEqual([ids.worrier, ids.fretter, null]);
    expect(pairs).not.toContainEqual([ids.pleaser, ids.helper, null]);
    expect(open).toHaveLength(2);
  });

  it("does not add a second prompt for a pair analyze already asked about, in either order", async () => {
    await insertPrompt(ids.editor, ids.critic, { source: "analyze_user_label" });

    await sql.begin(async (tx) =>
      replaceOpenPartDisambiguations(tx, fx.userId, [
        confirmed([ids.critic, "The Critic"], [ids.editor, "The Vigilant Editor"]),
      ], randomUUID(), {}, await loadNameKeys(fx.userId, { enabled: false })),
    );

    const open = await openPartPrompts();
    expect(open).toHaveLength(1);
    expect(open[0]!.source).toBe("analyze_user_label");
  });
});
