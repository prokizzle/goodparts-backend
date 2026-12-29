import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { analysisErrorCopy } from "../../analysis-error.ts";
import { sql } from "../../db.ts";
import {
  admitVendorErasureKinds,
  analyticsIdsOwned,
  claimRekeyState,
  countBlockedDeletions,
  markDeletionCovered,
  markDeletionErased,
  readOutstandingDeletions,
  recordDeletionFailure,
  recordPermanentDeletionFailure,
} from "../../db.ts";
import { VENDOR_ARTIFACT_KINDS } from "../../deletion-register.ts";
import { confirmEnforcedCollectionWithdrawals } from "../../withdrawalGate.ts";
import { deleteUser, describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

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
    kind:
      | "storage_object"
      | "assemblyai_transcript"
      | "posthog_person"
      | "revenuecat_subscriber"
      | "posthog_person_if_orphan"
      | "content_key"
      | "claim_rekey",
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

  /** Older than anything another file leaves outstanding in the shared database. */
  const LONG_AGO = "2000-01-01T00:00:00Z";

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
    // Recorded long ago, so they lead the oldest-first batch whatever else the shared database
    // holds: CI runs the suite twice on one stack, and the first pass leaves vendor residue behind.
    await register("storage_object", `${fx.userId}/poisoned.wav`, { attempts: 10, recordedAt: LONG_AGO });
    await register("storage_object", `${fx.userId}/fresh.wav`, { attempts: 9, recordedAt: LONG_AGO });

    const refs = (await readOutstandingDeletions(10, 10))
      .filter((r) => r.userId === fx.userId)
      .map((r) => r.artifactRef);
    expect(refs).toEqual([`${fx.userId}/fresh.wav`]);

    expect(await countBlockedDeletions(10)).toBeGreaterThanOrEqual(1);
  });

  // GOO-867. A vendor row is not read until it has settled, so a last SDK flush cannot recreate
  // what the drain just deleted; an unconfigured vendor's rows are left out entirely, so they
  // cannot fill the oldest-first batch and starve the erasures that can run.
  // GOO-1035. A content_key whose claim_rekey is unerased is held, uncharged, so it never ages
  // out. Left in the work set, a batch's worth of held keys, oldest first, would fill every batch
  // and starve each newer row behind them.
  it("leaves content keys a claim rekey still holds out of the batch, so newer rows are read", async () => {
    const limit = 25;
    for (let i = 0; i < limit + 1; i++) {
      const source = randomUUID();
      await register("claim_rekey", source, { attempts: 10, recordedAt: "2000-01-01T00:00:00Z" });
      await register("content_key", source, { recordedAt: "2000-01-01T00:00:01Z" });
    }
    const openSource = randomUUID();
    await register("claim_rekey", openSource, { recordedAt: "2000-01-01T00:00:02Z" });
    const heldByOpen = await register("content_key", openSource, { recordedAt: "2000-01-01T00:00:03Z" });
    const doneSource = randomUUID();
    await register("claim_rekey", doneSource, { erasedAt: true, recordedAt: "2000-01-01T00:00:04Z" });
    const free = await register("content_key", doneSource, { recordedAt: "2000-01-01T00:00:05Z" });
    const vendor = await register("posthog_person", randomUUID(), { recordedAt: "2000-01-02T00:00:00Z" });

    const batch = await readOutstandingDeletions(limit, 10);
    expect(batch.map((r) => String(r.id))).toContain(vendor);
    const keys = batch.filter((r) => r.userId === fx.userId && r.artifactKind === "content_key");
    expect(keys.map((r) => String(r.id))).toEqual([free]);
    expect(heldByOpen).not.toBe(free);
  });

  it("reads a source's claim rekey as none, open, or blocked past the ceiling", async () => {
    const source = randomUUID();
    expect(await claimRekeyState(source, 10)).toBe("none");
    const id = await register("claim_rekey", source, { recordedAt: "2000-01-01T00:00:00Z" });
    expect(await claimRekeyState(source, 10)).toBe("open");
    await sql`update public.deletion_register set attempts = 10 where id = ${id}`;
    expect(await claimRekeyState(source, 10)).toBe("blocked");
    await sql`update public.deletion_register set erased_at = now() where id = ${id}`;
    expect(await claimRekeyState(source, 10)).toBe("none");
  });

  it("holds vendor rows until they settle and leaves skipped kinds out of the batch", async () => {
    const settled = `${randomUUID()}`;
    const fresh = `${randomUUID()}`;
    const skipped = `${randomUUID()}`;
    await register("revenuecat_subscriber", settled, {
      recordedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    });
    await register("revenuecat_subscriber", fresh);
    await register("posthog_person", skipped, { recordedAt: "2026-09-20T08:00:00Z" });
    await register("storage_object", `${fx.userId}/audio.wav`);

    const refs = (
      await readOutstandingDeletions(10_000, 10, {
        skipKinds: ["posthog_person"],
        settleKinds: ["posthog_person", "revenuecat_subscriber"],
        settleSeconds: 15 * 60,
      })
    )
      .filter((r) => r.userId === fx.userId)
      .map((r) => r.artifactRef);
    expect(refs).toEqual([settled, `${fx.userId}/audio.wav`]);

    // No options keeps the old behaviour: every outstanding row, every kind.
    const all = (await readOutstandingDeletions(10_000, 10))
      .filter((r) => r.userId === fx.userId)
      .map((r) => r.artifactRef);
    expect(all).toEqual(expect.arrayContaining([settled, fresh, skipped]));
  });

  // GOO-867. The auth.users trigger writes vendor rows to the inbox, which a pre-GOO-867 worker
  // never reads; admitting moves them into the register with the deletion's recorded_at, so the
  // settle window still counts from the deletion.
  it("admits a deleted account's vendor rows from the inbox, keeping recorded_at", async () => {
    const gone = await seedUser(); // with a profile, so it has an analytics id
    await sql`delete from auth.users where id = ${gone.userId}`;
    try {
      const inbox = await sql<{ artifact_kind: string; recorded_at: Date }[]>`
        select artifact_kind, recorded_at from public.vendor_erasure_inbox
         where user_id = ${gone.userId} and artifact_kind = any(${[...VENDOR_ARTIFACT_KINDS]}::text[])
         order by artifact_kind
      `;
      expect(inbox.map((r) => r.artifact_kind)).toEqual(["posthog_person", "revenuecat_subscriber"]);
      const before = await sql`
        select 1 from public.deletion_register where user_id = ${gone.userId}
      `;
      expect(before).toHaveLength(0);

      expect(
        await admitVendorErasureKinds(["posthog_person", "revenuecat_subscriber", "posthog_person_if_orphan"], 10_000),
      ).toBeGreaterThanOrEqual(2);

      const admitted = await sql<{ artifact_kind: string; recorded_at: Date }[]>`
        select artifact_kind, recorded_at from public.deletion_register
         where user_id = ${gone.userId} order by artifact_kind
      `;
      expect(admitted.map((r) => r.artifact_kind)).toEqual(["posthog_person", "revenuecat_subscriber"]);
      expect(admitted.map((r) => r.recorded_at.getTime())).toEqual(
        inbox.map((r) => r.recorded_at.getTime()),
      );
      const left = await sql`
        select 1 from public.vendor_erasure_inbox
         where user_id = ${gone.userId} and artifact_kind = any(${[...VENDOR_ARTIFACT_KINDS]}::text[])
      `;
      expect(left).toHaveLength(0);
    } finally {
      await deleteUser(gone.userId);
    }
  });

  // GOO-1035. The deletion also writes a content_key row to the inbox. This drain's kinds, and the
  // older admit_vendor_erasures(), leave it there: a worker that cannot shred keys never reads it.
  it("leaves a deleted account's content key in the inbox for a worker that knows the kind", async () => {
    const gone = await seedUser();
    await sql`delete from auth.users where id = ${gone.userId}`;
    try {
      const keyRows = () => sql`
        select 1 from public.vendor_erasure_inbox
         where user_id = ${gone.userId} and artifact_kind = 'content_key'
      `;
      expect(await keyRows()).toHaveLength(1);

      await admitVendorErasureKinds(VENDOR_ARTIFACT_KINDS, 10_000);
      await sql`select public.admit_vendor_erasures(10000)`;

      expect(await keyRows()).toHaveLength(1);
      const registered = await sql`
        select 1 from public.deletion_register
         where user_id = ${gone.userId} and artifact_kind not in ('posthog_person', 'revenuecat_subscriber')
      `;
      expect(registered).toHaveLength(0);
    } finally {
      await deleteUser(gone.userId);
    }
  });

  // GOO-882. An anonymous account swept with no JWT registers its PostHog person under a kind a
  // GOO-867-era worker cannot erase. Its admit_vendor_erasures() must leave that row in the
  // inbox, or the row would sit at the head of its batch; the new worker admits it by kind.
  it("leaves a swept orphan's row in the inbox for the old admit, and admits it by kind", async () => {
    const swept = randomUUID();
    await sql`
      insert into auth.users (id, instance_id, aud, role, created_at, updated_at, is_anonymous)
      values (${swept}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
              now(), now(), true)
    `;
    await sql`insert into public.profiles (user_id) values (${swept})`;
    const [{ analytics_id: analyticsId }] = await sql<{ analytics_id: string }[]>`
      select analytics_id::text from public.profiles where user_id = ${swept}
    `;
    await sql`delete from auth.users where id = ${swept}`;
    try {
      const inbox = await sql<{ artifact_kind: string; artifact_ref: string; recorded_at: Date }[]>`
        select artifact_kind, artifact_ref, recorded_at from public.vendor_erasure_inbox
         where user_id = ${swept} and artifact_kind = 'posthog_person_if_orphan'
      `;
      expect(inbox.map((r) => r.artifact_ref)).toEqual([analyticsId]);

      await sql`select public.admit_vendor_erasures(10000)`;
      const stillWaiting = await sql`
        select 1 from public.vendor_erasure_inbox
         where user_id = ${swept} and artifact_kind = 'posthog_person_if_orphan'
      `;
      expect(stillWaiting).toHaveLength(1);

      expect(await admitVendorErasureKinds(["posthog_person_if_orphan"], 10_000)).toBeGreaterThanOrEqual(1);
      const [admitted] = await sql<{ recorded_at: Date }[]>`
        select recorded_at from public.deletion_register
         where user_id = ${swept} and artifact_kind = 'posthog_person_if_orphan'
      `;
      expect(admitted!.recorded_at.getTime()).toBe(inbox[0]!.recorded_at.getTime());
    } finally {
      await deleteUser(swept);
    }
  });

  // GOO-1017. Each app but GoodParts has its own PostHog id for the account. Deleting the account
  // registers every one beside the GoodParts id, under the kind the drain already erases, so the
  // worker deletes each person by its ref with no code of its own for apps.
  it("admits a PostHog row for every per-app analytics id of a deleted account (GOO-1017)", async () => {
    const gone = await seedUser(); // with a profile, so it has the GoodParts id
    await sql`insert into public.app_analytics_ids (user_id, app) values
                (${gone.userId}, 'becomingone'), (${gone.userId}, 'meditation')`;
    const ids = await sql<{ id: string }[]>`
      select analytics_id::text as id from public.profiles where user_id = ${gone.userId}
      union all
      select analytics_id::text from public.app_analytics_ids where user_id = ${gone.userId}
    `;
    expect(await analyticsIdsOwned([ids[2]!.id])).toBe(true);
    await sql`delete from auth.users where id = ${gone.userId}`;
    try {
      await admitVendorErasureKinds(["posthog_person", "revenuecat_subscriber", "posthog_person_if_orphan"], 10_000);
      const refs = (await readOutstandingDeletions(10_000, 1_000))
        .filter((r) => r.userId === gone.userId && r.artifactKind === "posthog_person")
        .map((r) => r.artifactRef);
      expect(refs.sort()).toEqual(ids.map((r) => r.id).sort());
      expect(await analyticsIdsOwned([ids[2]!.id])).toBe(false);
    } finally {
      await deleteUser(gone.userId);
    }
  });

  it("asks the database who owns an analytics id (GOO-882)", async () => {
    const [{ analytics_id: live }] = await sql<{ analytics_id: string }[]>`
      select analytics_id::text from public.profiles where user_id = ${fx.userId}
    `;
    expect(await analyticsIdsOwned([randomUUID(), live.toUpperCase()])).toBe(true);
    expect(await analyticsIdsOwned([randomUUID(), "device-id-not-a-uuid"])).toBe(false);
    expect(await analyticsIdsOwned([])).toBe(false);
  });

  it("settles a covered row: out of the work set, marked as nothing erased (GOO-882)", async () => {
    const id = await register("posthog_person_if_orphan", randomUUID());

    await markDeletionCovered(Number(id));

    const [row] = await sql<{ erased_at: Date | null; settled_as: string | null }[]>`
      select erased_at, settled_as from public.deletion_register where id = ${id}
    `;
    expect(row!.erased_at).not.toBeNull();
    expect(row!.settled_as).toBe("covered");
    expect((await readOutstandingDeletions(10_000, 10)).some((r) => String(r.id) === id)).toBe(false);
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
    // Long ago, so it is inside the batch of 10 read below (see the ceiling test).
    const id = await register("storage_object", `${fx.userId}/stuck.wav`, { recordedAt: LONG_AGO });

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

  it("blocks a permanently refused row at the ceiling, kept unerased and counted (GOO-883)", async () => {
    const id = await register("revenuecat_subscriber", fx.userId, { attempts: 2 });
    const blockedBefore = await countBlockedDeletions(10);

    await recordPermanentDeletionFailure(Number(id), "revenuecat customer delete failed: 400", 10);

    const [row] = await sql<{ attempts: number; last_error: string; erased_at: Date | null }[]>`
      select attempts, last_error, erased_at from public.deletion_register where id = ${id}
    `;
    expect(row!.attempts).toBe(10);
    expect(row!.last_error).toBe("revenuecat customer delete failed: 400");
    expect(row!.erased_at).toBeNull();
    expect(await countBlockedDeletions(10)).toBe(blockedBefore + 1);
    expect((await readOutstandingDeletions(10, 10)).some((r) => String(r.id) === id)).toBe(false);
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
        insert into public.entries (user_id, transcript, status, transcript_provider_id, analysis_error, analysis_error_code)
        values
          (${fx.userId}, '', 'failed', ${timeoutProvider}, ${analysisErrorCopy("transcription_timeout")}, 'transcription_timeout'),
          (${fx.userId}, '', 'failed', ${legacyFailureProvider}, ${analysisErrorCopy("transcription_failed")}, 'transcription_failed'),
          (${other.userId}, '', 'failed', ${noWithdrawalProvider}, ${analysisErrorCopy("transcription_timeout")}, 'transcription_timeout')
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
      await deleteUser(other.userId);
    }
  });
});
