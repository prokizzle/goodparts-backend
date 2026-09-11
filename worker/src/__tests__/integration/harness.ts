import { randomUUID } from "node:crypto";
import { describe } from "vitest";
import { sql } from "../../db.ts";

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
  await sql`delete from auth.users where id = ${fx.userId}`;
}

/**
 * A unit vector of the schema's width with its 1 at `axis`.
 *
 * Orthogonal axes make distance ordering exact and independent of the metric's scaling,
 * so an ordering assertion cannot pass by coincidence: cosine distance from axis i to
 * axis i is 0 and to any other axis is 1.
 */
export const VECTOR_DIM = 1536;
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
