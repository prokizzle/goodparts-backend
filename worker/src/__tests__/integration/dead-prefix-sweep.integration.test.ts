import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readDeadObjects } from "../../dead-prefix-sweep.ts";
import { sql } from "../../db.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1170: the dead-object selection against the real schema. An object is selected only when its
 * uid has no auth.users row, no entries row names it, and it is older than the grace. The claim case
 * is the one that matters: claim_anonymous_data re-owns the anonymous account's entries and deletes
 * the source user, and the recordings stay under the anonymous uid's prefix (20261011000000), so a
 * prefix with no auth.users row can still be a live user's audio. The objects are rows only (no
 * backing file), which is all the selection reads. Synthetic names.
 */

describeDb("the dead-object sweep's selection", () => {
  let claimer: Fixture;
  let anon: Fixture;
  const deadQuiet = randomUUID();
  const deadFresh = randomUUID();
  const stray = `stray-${randomUUID()}.wav`;
  let claimedEntryId: string;
  const claimedKey = () => `${anon.userId}/claimed.wav`;
  const names = () => [
    `${claimer.userId}/live.wav`,
    claimedKey(),
    `${deadQuiet}/a.wav`,
    `${deadQuiet}/b.wav`,
    `${deadFresh}/c.wav`,
    stray,
  ];

  beforeEach(async () => {
    claimer = await seedUser();
    anon = await seedUser();
    claimedEntryId = randomUUID();
    // The anonymous account's take, recorded under its own prefix...
    await sql`insert into public.entries (id, user_id, status, transcript, audio_object_key)
              values (${claimedEntryId}, ${anon.userId}, 'enriched', 'a plain take', ${claimedKey()})`;
    await sql`insert into storage.objects (bucket_id, name, owner_id, created_at, updated_at) values
      ('entry-audio', ${`${claimer.userId}/live.wav`}, ${claimer.userId}, now() - interval '2 days', now() - interval '2 days'),
      ('entry-audio', ${claimedKey()}, ${anon.userId}, now() - interval '2 days', now() - interval '2 days'),
      ('entry-audio', ${`${deadQuiet}/a.wav`}, ${deadQuiet}, now() - interval '2 days', now() - interval '2 days'),
      ('entry-audio', ${`${deadQuiet}/b.wav`}, ${deadQuiet}, now() - interval '4 hours', now() - interval '4 hours'),
      ('entry-audio', ${`${deadFresh}/c.wav`}, ${deadFresh}, now() - interval '2 days', now() - interval '10 minutes'),
      ('entry-audio', ${stray}, null, now() - interval '2 days', now() - interval '2 days')`;
    // ...then what claim_anonymous_data does: the entry gets the claimer as owner, the recording
    // stays where it is, and the anonymous user is deleted (its cascade would take an entry it still
    // owned, so the re-own comes first, as in the RPC).
    await sql`update public.entries set user_id = ${claimer.userId} where id = ${claimedEntryId}`;
    await sql`delete from auth.users where id = ${anon.userId}`;
  });
  afterEach(async () => {
    // storage.protect_delete refuses a direct delete unless the session opts in (as the pgTAP files do).
    await sql.begin(async (tx) => {
      await tx`set local storage.allow_delete_query = 'true'`;
      await tx`delete from storage.objects where bucket_id = 'entry-audio' and name = any(${names()})`;
    });
    await teardown(claimer);
  });

  it("leaves a claimed account's recording alone: its uid is gone, but a live entry still names it", async () => {
    expect(await sql`select 1 from auth.users where id = ${anon.userId}`).toHaveLength(0);
    const out = await readDeadObjects();
    expect(out).not.toContain(claimedKey());
    expect(out).not.toContain(`${claimer.userId}/live.wav`);
  });

  it("selects the quiet dead objects only, oldest first, and never a stray top-level object", async () => {
    const out = await readDeadObjects();
    const mine = out.filter((n) => names().includes(n));
    expect(mine).toEqual([`${deadQuiet}/a.wav`, `${deadQuiet}/b.wav`]);
    expect(out).not.toContain(stray);
  });

  it("once the claimed entry is gone, its recording is a dead object like any other", async () => {
    await sql`delete from public.entries where id = ${claimedEntryId}`;
    expect(await readDeadObjects()).toContain(claimedKey());
  });

  it("a shorter grace brings the fresh dead object in; the live user's never; the limit is in SQL", async () => {
    const out = await readDeadObjects(60);
    expect(out).toContain(`${deadFresh}/c.wav`);
    expect(out).not.toContain(`${claimer.userId}/live.wav`);
    expect(out.indexOf(`${deadQuiet}/a.wav`)).toBeLessThan(out.indexOf(`${deadFresh}/c.wav`));
    expect(await readDeadObjects(60, 1)).toHaveLength(1);
  });
});
