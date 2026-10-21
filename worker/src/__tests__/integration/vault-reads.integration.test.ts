import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { sql } from "../../db.ts";
import { createSealedCodec } from "../../vault/codec.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import { createReadActions, type ReadAction } from "../../vault/reads.ts";
import { FIXED_DEK } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";
import { postgrestOverSql } from "./postgrest-standin.ts";

/**
 * The RPC-backed reads against the real vault RPCs (GOO-1034 PR0 and PR1): a sealed-only insight,
 * Visit, edge endpoint and merge snapshot come through opened, where the direct reads withhold them.
 * Synthetic text only.
 */

describeDb("the vault's RPC-backed reads open sealed-only rows", () => {
  let fx: Fixture;
  let keys: KeySet;

  beforeEach(async () => {
    fx = await seedUser();
    keys = KeySet.fromDek(FIXED_DEK, fx.userId, 1);
  });
  afterEach(async () => teardown(fx));

  function reads() {
    const keyring = {
      keysForField: async () => keys,
    } as unknown as Parameters<typeof createSealedCodec>[0];
    return createReadActions(
      new PostgrestClient({ supabaseUrl: "http://127.0.0.1", anonKey: "anon", fetch: postgrestOverSql(fx.userId) }),
      createSealedCodec(keyring),
    );
  }
  const call = (action: ReadAction, query = "", id: string | null = null) =>
    action({ caller: { sub: fx.userId, token: "t" }, params: new URLSearchParams(query), id });
  const seal = (table: string, column: string, text: string) => sealText(keys, { table, column }, text);

  it("a sealed-only insight lists and opens, its cited part's sealed name too", async () => {
    const partId = randomUUID();
    const insightId = randomUUID();
    // One transaction: insights_expire_below_floor_at_commit expires an insight with fewer than three
    // cited entries over two dates when its insert commits, so the evidence has to be there by then.
    await sql.begin(async (tx) => {
      await tx`insert into public.parts (id, user_id, name, canonical_name, role_category, name_enc, key_version)
               values (${partId}, ${fx.userId}, 'Plain Guard', 'plain_guard', 'MANAGER', ${seal("parts", "name", "Plain Guard")}, 1)`;
      await tx`insert into public.insights (id, user_id, type, title, body, title_enc, body_enc, key_version, priority)
               values (${insightId}, ${fx.userId}, 'pattern', null, null, ${seal("insights", "title", "A sealed title")},
                       ${seal("insights", "body", "A sealed body.")}, 1, 1)`;
      await tx`insert into public.insight_parts (insight_id, part_id) values (${insightId}, ${partId})`;
      for (const day of ["2026-10-01", "2026-10-02", "2026-10-02"]) {
        const entry = randomUUID();
        await tx`insert into public.entries (id, user_id, status, transcript, occurred_at)
                 values (${entry}, ${fx.userId}, 'enriched', 'a plain take', ${`${day}T10:00:00Z`}::timestamptz)`;
        await tx`insert into public.insight_entries (insight_id, entry_id, user_id) values (${insightId}, ${entry}, ${fx.userId})`;
      }
    });
    const page = (await call(reads().insights)) as { items: Record<string, unknown>[]; next_cursor: null };
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ id: insightId, title: "A sealed title", body: "A sealed body." });
    expect(page.items[0]?.insight_parts).toEqual([{ parts: { id: partId, name: "Plain Guard", role_category: "MANAGER" } }]);
    expect(page.items[0]).not.toHaveProperty("title_enc");
    const one = (await call(reads().insight, "", insightId)) as { insight: Record<string, unknown> };
    expect(one.insight.title).toBe("A sealed title");
  });

  it("a Visit's sealed-only note opens", async () => {
    await sql`insert into public.part_visits (user_id, kind, prompt_id, note, note_enc, key_version, started_at, completed_at)
              values (${fx.userId}, 'self_finding', 'who-notices', null, ${seal("part_visits", "note", "a sealed note")}, 1,
                      now() - interval '3 minutes', now())`;
    const page = (await call(reads().visits)) as { items: Record<string, unknown>[] };
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.note).toBe("a sealed note");
  });

  it("an edge whose endpoint's description is sealed-only comes through with the description opened", async () => {
    const source = randomUUID();
    const target = randomUUID();
    const rel = randomUUID();
    await sql`insert into public.parts (id, user_id, name, canonical_name, role_category, description) values
              (${source}, ${fx.userId}, 'Plain Guard', 'plain_guard', 'MANAGER', 'Guards.'),
              (${target}, ${fx.userId}, 'Plain Small', 'plain_small', 'EXILE', null)`;
    await sql`update public.parts set description_enc = ${seal("parts", "description", "Feels small.")}, key_version = 1 where id = ${target}`;
    await sql`insert into public.part_relationships (id, user_id, source_part_id, target_part_id, type, strength)
              values (${rel}, ${fx.userId}, ${source}, ${target}, 'supportive', 0.8)`;
    for (const _ of [1, 2]) {
      const entry = randomUUID();
      await sql`insert into public.entries (id, user_id, status, transcript) values (${entry}, ${fx.userId}, 'enriched', 'a take')`;
      await sql`insert into public.part_relationship_evidence (relationship_id, entry_id, user_id, source_kind, type)
                values (${rel}, ${entry}, ${fx.userId}, 'lived_take', 'supportive')`;
    }
    const page = (await call(reads().systemEdges)) as { items: Record<string, unknown>[] };
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ relationship_id: rel, target_description: "Feels small.", source_description: "Guards." });
    expect(page.items[0]).not.toHaveProperty("target_sealed");
  });

  it("an entry's sealed-only insight is in its findings' references, where the RLS embed hides it (GOO-1165)", async () => {
    const entryId = randomUUID();
    const plainId = randomUUID();
    const sealedId = randomUUID();
    await sql.begin(async (tx) => {
      await tx`insert into public.entries (id, user_id, status, transcript) values (${entryId}, ${fx.userId}, 'enriched', 'a plain take')`;
      await tx`insert into public.insights (id, user_id, type, title, body, priority, created_at)
               values (${plainId}, ${fx.userId}, 'pattern', 'A plain insight', 'Its body.', 1, now() - interval '1 minute')`;
      await tx`insert into public.insights (id, user_id, type, title, body, title_enc, body_enc, key_version, priority, created_at)
               values (${sealedId}, ${fx.userId}, 'pattern', null, null, ${seal("insights", "title", "A sealed title")},
                       ${seal("insights", "body", "A sealed body.")}, 1, 1, now())`;
      // Three cited entries over two dates keep each above the floor (insights_expire_below_floor_at_commit).
      for (const insight of [plainId, sealedId]) {
        for (const day of ["2026-10-01", "2026-10-02", "2026-10-02"]) {
          const cited = randomUUID();
          await tx`insert into public.entries (id, user_id, status, transcript, occurred_at)
                   values (${cited}, ${fx.userId}, 'enriched', 'a plain take', ${`${day}T10:00:00Z`}::timestamptz)`;
          await tx`insert into public.insight_entries (insight_id, entry_id, user_id) values (${insight}, ${cited}, ${fx.userId})`;
        }
        await tx`insert into public.insight_entries (insight_id, entry_id, user_id) values (${insight}, ${entryId}, ${fx.userId})`;
      }
    });
    const postgrest = new PostgrestClient({ supabaseUrl: "http://127.0.0.1", anonKey: "anon", fetch: postgrestOverSql(fx.userId) });
    // The embed the route used to read: as the caller, insights_select_own hides the sealed-only row.
    const visible = (await postgrest.select("t", "insights", [
      ["select", "id"],
      ["user_id", `eq.${fx.userId}`],
    ])) as { id: string }[];
    expect(visible.map((r) => r.id)).toEqual([plainId]);
    // The route's read: both, with their expiry, oldest first.
    const refs = (await postgrest.rpc("t", "vault_entry_insight_refs", { p_entry_id: entryId })) as { id: string; expires_at: unknown }[];
    expect(refs.map((r) => r.id)).toEqual([plainId, sealedId]);
    expect(refs.every((r) => r.expires_at === null)).toBe(true);
  });

  it("the undoable merge's secondary name opens from the snapshot", async () => {
    const primary = randomUUID();
    const secondary = randomUUID();
    await sql`insert into public.parts (id, user_id, name, canonical_name, role_category) values (${primary}, ${fx.userId}, 'Plain Guard', 'plain_guard', 'MANAGER')`;
    await sql`insert into public.part_merge_history (user_id, primary_part_id, secondary_part_id, snapshot)
              values (${fx.userId}, ${primary}, ${secondary},
                      jsonb_build_object('primary', jsonb_build_object('id', ${primary}::uuid),
                                         'secondary', jsonb_build_object('id', ${secondary}::uuid, 'name', null,
                                                                         'name_enc', ${seal("parts", "name", "Plain Basil")}::bytea,
                                                                         'key_version', 1)))`;
    const out = (await call(reads().undoableMerge, "", primary)) as { merge: Record<string, unknown> };
    expect(out.merge.secondary_name).toBe("Plain Basil");
  });
});
