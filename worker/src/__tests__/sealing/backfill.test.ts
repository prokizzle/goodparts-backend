import { describe, expect, it } from "vitest";
import { AwsJsonError } from "../../crypto/aws-json.ts";
import { UserKeyRecordError } from "../../crypto/aws-adapters.ts";
import { KeyNotFoundError, KeyShreddedError, KeysForgottenError } from "../../crypto/errors.ts";
import { BACKFILL_SWEEPS_PER_USER, type BackfillDeps, backfillEncrypt } from "../../sealing/backfill.ts";
import type { UserSealResult } from "../../sealing/sealer.ts";

const U1 = "00000000-0000-4000-8000-0000000000a1";
const U2 = "00000000-0000-4000-8000-0000000000a2";
const U3 = "00000000-0000-4000-8000-0000000000a3";

function sweep(userId: string, sealed: number, extra: Partial<UserSealResult> = {}, failed: string[] = []): UserSealResult {
  return {
    userId,
    deleteBegun: false,
    busy: false,
    tables: [{ table: "entries", sealed, raced: 0, failed }],
    ...extra,
  };
}

/** Each user's sweeps in order; a user past its list sweeps nothing. */
function deps(users: string[], sweeps: Record<string, (UserSealResult | Error)[]>): BackfillDeps & { calls: string[]; asked: unknown[] } {
  const calls: string[] = [];
  const asked: unknown[] = [];
  return {
    calls,
    asked,
    pendingUsers: async (after, limit) => {
      asked.push({ after, limit });
      return users.filter((u) => after === null || u > after).slice(0, limit);
    },
    seal: async (userId) => {
      calls.push(userId);
      const next = sweeps[userId]?.shift() ?? sweep(userId, 0, { tables: [] });
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

describe("backfillEncrypt", () => {
  it("sweeps each user until a sweep seals nothing, and totals counts only", async () => {
    const d = deps([U1, U2], {
      [U1]: [sweep(U1, 200), sweep(U1, 30)],
      [U2]: [sweep(U2, 4, {}, ["23514"])],
    });
    const result = await backfillEncrypt({ after: null, users: 10 }, d);
    expect(d.calls).toEqual([U1, U1, U1, U2, U2]);
    expect(result).toEqual({
      users: 2,
      sealed: 234,
      raced: 0,
      failed: { "23514": 1 },
      keyFailures: {},
      busy: 0,
      deleteBegun: 0,
      unfinished: 0,
      next: null,
    });
  });

  it("asks for at most `users` users after the cursor, and hands back the last one while more may follow", async () => {
    const d = deps([U1, U2, U3], { [U1]: [sweep(U1, 1)], [U2]: [sweep(U2, 1)] });
    const first = await backfillEncrypt({ after: null, users: 2 }, d);
    expect(d.asked).toEqual([{ after: null, limit: 2 }]);
    expect(first.next).toBe(U2);
    const second = await backfillEncrypt({ after: first.next, users: 2 }, d);
    expect(d.asked[1]).toEqual({ after: U2, limit: 2 });
    expect(second).toMatchObject({ users: 1, next: null });
  });

  it("goes on past a user whose keys cannot be had, recording the code alone", async () => {
    const d = deps([U1, U2], {
      [U1]: [new KeyShreddedError()],
      [U2]: [new AwsJsonError("kms", "Decrypt", 400, "AccessDeniedException"), sweep(U2, 3)],
    });
    const result = await backfillEncrypt({ after: null, users: 10 }, d);
    expect(result.keyFailures).toEqual({ KeyShreddedError: 1, "AwsJsonError:AccessDeniedException": 1 });
    expect(result.sealed).toBe(0);
    expect(d.calls).toEqual([U1, U2]);
  });

  it("stops the whole call on any other failure, so the cursor never passes a user it could not try", async () => {
    const dbDown = Object.assign(new Error("connection terminated"), { code: "08006" });
    for (const err of [dbDown, new TypeError("fetch failed"), new Error("anything else")]) {
      const d = deps([U1, U2], { [U1]: [err], [U2]: [sweep(U2, 3)] });
      await expect(backfillEncrypt({ after: null, users: 10 }, d)).rejects.toBe(err);
      expect(d.calls).toEqual([U1]);
    }
  });

  it("counts every key failure the keyring and its adapters raise", async () => {
    const d = deps([U1, U2, U3], {
      [U1]: [new KeyNotFoundError(2)],
      [U2]: [new UserKeyRecordError("unknown status")],
      [U3]: [new KeysForgottenError()],
    });
    const result = await backfillEncrypt({ after: null, users: 10 }, d);
    expect(result.keyFailures).toEqual({ KeyNotFoundError: 1, UserKeyRecordError: 1, KeysForgottenError: 1 });
  });

  it("leaves a user whose own write holds the lock, or whose delete is begun, for the next pass", async () => {
    const d = deps([U1, U2], {
      [U1]: [sweep(U1, 2, { busy: true })],
      [U2]: [sweep(U2, 0, { deleteBegun: true, tables: [] })],
    });
    const result = await backfillEncrypt({ after: null, users: 10 }, d);
    expect(result).toMatchObject({ busy: 1, deleteBegun: 1, sealed: 2 });
    expect(d.calls).toEqual([U1, U2]);
  });

  it("stops on a sweep where nothing took, rather than spinning on rows that stay pending", async () => {
    const d = deps([U1], { [U1]: [sweep(U1, 0, {}, ["verify_failed", "verify_failed"])] });
    const result = await backfillEncrypt({ after: null, users: 10 }, d);
    expect(d.calls).toEqual([U1]);
    expect(result.failed).toEqual({ verify_failed: 2 });
  });

  it("caps the sweeps per user and counts the user as unfinished", async () => {
    const many = Array.from({ length: BACKFILL_SWEEPS_PER_USER + 5 }, () => sweep(U1, 200));
    const d = deps([U1], { [U1]: many });
    const result = await backfillEncrypt({ after: null, users: 10 }, d);
    expect(d.calls).toHaveLength(BACKFILL_SWEEPS_PER_USER);
    expect(result.unfinished).toBe(1);
  });

  it("counts raced rows across sweeps", async () => {
    const raced = (n: number): UserSealResult => ({
      userId: U1,
      deleteBegun: false,
      busy: false,
      tables: [{ table: "parts", sealed: 1, raced: n, failed: [] }],
    });
    const d = deps([U1], { [U1]: [raced(2), raced(1)] });
    expect((await backfillEncrypt({ after: null, users: 10 }, d)).raced).toBe(3);
  });
});
