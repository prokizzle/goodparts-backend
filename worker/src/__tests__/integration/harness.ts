import { randomUUID } from "node:crypto";
import { describe } from "vitest";
import { sql } from "../../db.ts";
import { embeddingColumns } from "../../embedding-width.ts";

/**
 * Shared fixture for the SQL integration suite.
 *
 * Everything here talks to a real database. If none answers, the suites skip rather than
 * fail: the point is that `npm test` stays runnable with nothing installed, while
 * `npm run test:integration` covers what unit tests structurally cannot.
 */

/**
 * Whether a database answered, resolved ONCE at import.
 *
 * A trivial query rather than a TCP check — a listening port is not the same as a
 * reachable database, and a suite that skips on connection refused but hangs on an
 * unmigrated one would be worse than either.
 */
export const dbAvailable: boolean = await sql`select 1`.then(
  () => true,
  () => false,
);

/**
 * `describe` that skips the whole file when no database answered.
 *
 * Deliberately not `it.skipIf` per test: without a database the beforeAll seeding would
 * throw first, and the failure would name the seed rather than the missing stack.
 */
export const describeDb: typeof describe | typeof describe.skip = dbAvailable ? describe : describe.skip;

/**
 * Skipping is right on a laptop and wrong in CI.
 *
 * A workflow that starts a database and then silently skips every test reports green while
 * asserting nothing — the exact vacuous pass this repo has been bitten by before. CI sets
 * INTEGRATION_REQUIRE_DB=1, which turns "no database" from a skip into a failure at import.
 *
 * Checked here rather than by pinging the container from the workflow, so the assertion is
 * about the thing that actually matters — whether these tests can reach a database — and
 * does not depend on a container name derived from the checkout directory.
 */
if (!dbAvailable) {
  const message =
    "integration: no database answered at DATABASE_URL. " +
    "Start one with `supabase db start` from the repo root.";
  if (process.env.INTEGRATION_REQUIRE_DB === "1") {
    throw new Error(`${message} INTEGRATION_REQUIRE_DB=1 is set, so this is a failure, not a skip.`);
  }
  console.warn(`\n  ${message} Skipping the SQL integration suites.\n`);
}

/** A seeded user and the ids created under it, for teardown. */
export interface Fixture {
  userId: string;
  entryIds: string[];
  partIds: string[];
}

/**
 * Create an auth user plus its profile row.
 *
 * Mirrors the seed the pgTAP suites use. `auth.users` is the FK target, and `profiles` is
 * inserted because several worker queries join or upsert against it — seeding it here
 * keeps each test from having to remember.
 */
export async function seedUser(): Promise<Fixture> {
  const userId = randomUUID();
  await sql`
    insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
    values (${userId}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
            ${`it-${userId}@test.dev`}, now(), now())
  `;
  await sql`insert into public.profiles (user_id) values (${userId}) on conflict do nothing`;
  return { userId, entryIds: [], partIds: [] };
}

/**
 * Delete everything the fixture created.
 *
 * Deleting the auth user cascades to the owned rows, but pgmq messages are not
 * FK-attached to anything, so queues are drained separately by the tests that enqueue.
 */
export async function teardown(fx: Fixture): Promise<void> {
  await deleteUser(fx.userId);
}

/**
 * Delete a seeded auth user, and the vendor records its deletion registers.
 *
 * Since GOO-867 every auth.users delete writes a revenuecat_subscriber row (and a
 * posthog_person row when a profile exists, or posthog_person_if_orphan for an anonymous
 * account swept with no JWT, GOO-882) to vendor_erasure_inbox, which the drain admits into
 * deletion_register. Left behind, those rows pile up across runs at the head of the drain's
 * oldest-first query and crowd out the rows a later test inserts and then reads back with a
 * small limit.
 */
export async function deleteUser(userId: string): Promise<void> {
  await sql`delete from auth.users where id = ${userId}`;
  await sql`delete from public.vendor_erasure_inbox where user_id = ${userId}`;
  await sql`
    delete from public.deletion_register
     where user_id = ${userId}
       and artifact_kind in ('posthog_person', 'revenuecat_subscriber', 'posthog_person_if_orphan')
  `;
}

/**
 * An `import_entries` class (`entry_imports.source_kind`). `journal_export` is a journal's history
 * (GOO-780, 20260929000001); `text`, `file` and `chatgpt` are the generic Day-Zero seed (GOO-620).
 */
export type ImportSourceKind = "chatgpt" | "text" | "file" | "journal_export";

/** One entry of an `import_entries` payload, in the RPC's own shape (20260926000004). */
export type ImportPayloadEntry =
  | { text: string; occurred_at?: string | null }
  | { turns: { role: string; text: string }[]; occurred_at?: string | null };

/** What {@link importEntriesAs} admitted: the batch, and each entry with the generation its message carried. */
export interface ImportedBatch {
  importId: string;
  entries: { id: string; generation: number }[];
}

/**
 * Admit `entries` for the fixture's user through the real `import_entries` RPC (GOO-620).
 *
 * It is called as the connection's own role with `request.jwt.claims` set for the transaction,
 * which is what `auth.uid()` reads: the pattern the pgTAP suite uses
 * (backend/supabase/tests/import_entries_test.sql). So these tests do not depend on the client
 * grant, which GOO-620 PR 3 (20260926000012) added for `authenticated`.
 *
 * The RPC also queues one entry_pipeline message per entry, 30 seconds apart since PR 3. They
 * are all deleted here, by payload, the ones still hidden included, so tests drive processEntry
 * themselves and nothing else (a later suite, a running worker) consumes them. Entries come back
 * in admission order, which is `occurred_at` ascending with undated entries last.
 *
 * The payload binds as `::text::jsonb`, never a bare `::jsonb`: postgres.js serializes a string
 * bound to a jsonb parameter as a JSON string, so the RPC would see a jsonb string rather than an
 * array and raise invalid_import_entries (see db.ts's enqueue).
 */
export async function importEntriesAs(
  fx: Fixture,
  sourceKind: ImportSourceKind,
  entries: readonly ImportPayloadEntry[],
): Promise<ImportedBatch> {
  const claims = JSON.stringify({ sub: fx.userId, role: "authenticated" });
  const importId = (await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${claims}, true)`;
    const rows = await tx<{ import_id: string }[]>`
      select public.import_entries(${sourceKind}, ${JSON.stringify(entries)}::text::jsonb, ${randomUUID()}) as import_id
    `;
    return rows[0]!.import_id;
  })) as string;
  const rows = await sql<{ id: string; attempt: number }[]>`
    select e.id, j.attempt
      from public.entries e
      join public.pipeline_jobs j on j.entry_id = e.id
     where e.import_id = ${importId}
     order by e.created_at
  `;
  const ids = rows.map((r) => r.id);
  await sql`
    delete from pgmq.q_entry_pipeline
     where public.pgmq_payload(message)->>'entry_id' = any(${ids}::text[])
  `;
  fx.entryIds.push(...ids);
  return { importId, entries: rows.map((r) => ({ id: r.id, generation: Number(r.attempt) })) };
}

/**
 * The embedding column and width this run reads and writes: the selected route's
 * (embedding-width.ts), so the suite runs once per width — plain, and again with
 * LLM_PROVIDER=bedrock for the 1024 columns (GOO-874). Fixtures interpolate VECTOR_COLUMN as an
 * identifier and cast to the unconstrained `extensions.halfvec`; the column holds the width.
 */
export const VECTOR_COLUMN = embeddingColumns.vector;

/**
 * A unit vector of the selected width with its 1 at `axis`.
 *
 * Orthogonal axes make distance ordering exact and independent of the metric's scaling,
 * so an ordering assertion cannot pass by coincidence: cosine distance from axis i to
 * axis i is 0 and to any other axis is 1.
 */
export const VECTOR_DIM: number = embeddingColumns.dimensions;
export function axisVector(axis: number): number[] {
  const v = new Array<number>(VECTOR_DIM).fill(0);
  v[axis % VECTOR_DIM] = 1;
  return v;
}

/** A vector between two axes, closer to `a` the larger `weight` is. */
export function blendVector(a: number, b: number, weight: number): number[] {
  const v = new Array<number>(VECTOR_DIM).fill(0);
  v[a % VECTOR_DIM] = weight;
  v[b % VECTOR_DIM] = 1 - weight;
  return v;
}
