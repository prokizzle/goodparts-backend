import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import {
  countBlockedDeletions,
  markDeletionErased,
  readOutstandingDeletions,
  recordDeletionFailure,
} from "../../db.ts";
import { confirmEnforcedCollectionWithdrawals } from "../../withdrawalGate.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The deletion register's SQL helpers, against the real table.
 *
 * The unit suite mocks db.ts wholesale, so it proves the drain's control flow and nothing
 * about the four queries underneath it. Those queries are the half that has to agree with
 * a schema written in a different language in a different directory — the column names,
 * the `erased_at is null` work filter, the `attempts <` ceiling, and the bigint id that
 * postgres.js hands back as a string. A mock agrees with whatever it was told to agree
 * with.
 *
 * The failure this guards is quiet in the worst way. A typo'd column or a mis-typed id
 * would make the drain read zero rows forever: no error, no retry, no log — the register
 * fills up and the UI keeps saying artifacts are "recorded for erasure" while nothing ever
 * erases them. That is indistinguishable, from the outside, from a healthy system with
 * nothing to do.
 */
describeDb("deletion_register SQL helpers", () => {
  let fx: Fixture;

  async function register(
    kind: "storage_object" | "assemblyai_transcript",
    ref: string,
    over: { attempts?: number; erasedAt?: boolean; recordedAt?: string } = {},
  ): Promise<string> {
    const rows = await sql<{ id: string }[]>`
      insert into public.deletion_register
        (user_id, artifact_kind, artifact_ref, attempts, erased_at, recorded_at)
      values (${fx.userId}, ${kind}, ${ref}, ${over.attempts ?? 0},
              ${over.erasedAt ? sql`now()` : null},
              ${over.recordedAt ? sql`${over.recordedAt}::timestamptz` : sql`now()`})
      returning id
    `;
    return rows[0]!.id;
  }

  beforeEach(async () => {
    fx = await seedUser();
  });

  afterEach(async () => {
    await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  afterAll(async () => {
    await sql.end({ timeout: 5 });
  });

  it("reads only outstanding rows, oldest first, and honours the batch limit", async () => {
    // Deliberately inserted out of order, so passing cannot be an accident of insertion
    // sequence — `order by recorded_at` has to be doing the work.
    await register("storage_object", `${fx.userId}/newer.wav`, {
      recordedAt: "2026-09-20T12:00:00Z",
    });
    const oldest = await register("storage_object", `${fx.userId}/older.wav`, {
      recordedAt: "2026-09-20T09:00:00Z",
    });
    await register("assemblyai_transcript", `t_${randomUUID()}`, { erasedAt: true });

    const all = await readOutstandingDeletions(10, 10);
    const mine = all.filter((r) => r.userId === fx.userId);
    expect(mine.map((r) => r.artifactRef)).toEqual([
      `${fx.userId}/older.wav`,
      `${fx.userId}/newer.wav`,
    ]);
    // An already-erased row must never come back: re-erasing is harmless, but a row that
    // keeps reappearing would never let the register drain to empty.
    expect(mine.some((r) => r.artifactRef.startsWith("t_"))).toBe(false);

    const first = await readOutstandingDeletions(1, 10);
    expect(first).toHaveLength(1);
    // bigint arrives from postgres.js as a string; the helper must have converted it, or
    // markDeletionErased's `id = $1` silently matches nothing.
    expect(typeof first[0]!.id).toBe("number");
    expect(String(first[0]!.id)).toBe(oldest);
  });

  it("excludes rows at the attempts ceiling and counts them instead", async () => {
    await register("storage_object", `${fx.userId}/poisoned.wav`, { attempts: 10 });
    await register("storage_object", `${fx.userId}/fresh.wav`, { attempts: 9 });

    const refs = (await readOutstandingDeletions(10, 10))
      .filter((r) => r.userId === fx.userId)
      .map((r) => r.artifactRef);
    expect(refs).toEqual([`${fx.userId}/fresh.wav`]);

    expect(await countBlockedDeletions(10)).toBeGreaterThanOrEqual(1);
  });

  it("marks a row erased, which takes it out of the work set for good", async () => {
    const id = await register("assemblyai_transcript", `t_${randomUUID()}`);

    await markDeletionErased(Number(id));

    const [row] = await sql<{ erased_at: Date | null }[]>`
      select erased_at from public.deletion_register where id = ${id}
    `;
    expect(row!.erased_at).not.toBeNull();
    expect((await readOutstandingDeletions(10, 10)).some((r) => String(r.id) === id)).toBe(false);
  });

  it("records a failure as attempts + last_error, and never as an erasure", async () => {
    const id = await register("storage_object", `${fx.userId}/stuck.wav`);

    await recordDeletionFailure(Number(id), "provider said no");
    await recordDeletionFailure(Number(id), "provider said no again");

    const [row] = await sql<{ attempts: number; last_error: string; erased_at: Date | null }[]>`
      select attempts, last_error, erased_at from public.deletion_register where id = ${id}
    `;
    expect(row!.attempts).toBe(2);
    expect(row!.last_error).toBe("provider said no again");
    // The point of the whole feature: an unconfirmed response must never look like an
    // erasure, however many times it happens.
    expect(row!.erased_at).toBeNull();
    expect((await readOutstandingDeletions(10, 10)).some((r) => String(r.id) === id)).toBe(true);
  });

  it("registers failed provider transcripts only for actively withdrawn accounts", async () => {
    const other = await seedUser();
    const timeoutProvider = `timeout_${randomUUID()}`;
    const legacyFailureProvider = `legacy_${randomUUID()}`;
    const noWithdrawalProvider = `active_${randomUUID()}`;
    try {
      await sql`
        insert into public.processing_withdrawals (user_id, scope, requested_by)
        values (${fx.userId}, 'collection', 'account_holder')
      `;
      await sql`
        insert into public.entries (user_id, transcript, status, transcript_provider_id, analysis_error_code)
        values
          (${fx.userId}, '', 'failed', ${timeoutProvider}, 'transcription_timeout'),
          (${fx.userId}, '', 'failed', ${legacyFailureProvider}, 'provider_error'),
          (${other.userId}, '', 'failed', ${noWithdrawalProvider}, 'transcription_timeout')
      `;

      expect(await confirmEnforcedCollectionWithdrawals()).toBe(0);
      const registered = await sql<{ artifact_ref: string }[]>`
        select artifact_ref from public.deletion_register
         where artifact_kind = 'assemblyai_transcript'
           and artifact_ref = any(${sql.array([timeoutProvider, legacyFailureProvider, noWithdrawalProvider])})
         order by artifact_ref
      `;
      expect(registered.map((row) => row.artifact_ref)).toEqual(
        [legacyFailureProvider, timeoutProvider].sort(),
      );
    } finally {
      await sql`delete from public.deletion_register where user_id = ${other.userId}`;
      await sql`delete from auth.users where id = ${other.userId}`;
    }
  });
});
