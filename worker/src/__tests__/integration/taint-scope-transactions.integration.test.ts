import { expect, it } from "vitest";
import { sql } from "../../db.ts";
import { isTainted, markTainted, withTaintScope } from "../../sealing/taint.ts";
import { describeDb } from "./harness.ts";

/**
 * GOO-1146: a taint scope holds through a transaction. Reads under an account lock (an opener in
 * sql.begin) mark the job's scope, and a write in one reads it, even when the transaction waited
 * for a pooled connection behind other work.
 */

describeDb("taint scopes through transactions (GOO-1146)", () => {
  it("a mark inside sql.begin reaches the scope, and the scope is seen inside, with the pool saturated", async () => {
    // Hold every connection a moment, so the transactions below queue for one. A postgres.js query
    // runs only once executed: started now, before the scopes, not when awaited below.
    const hold = Array.from({ length: 12 }, () => sql`select pg_sleep(0.2)`.execute());
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        withTaintScope(async () => {
          if (i % 2 === 0) markTainted();
          const seenInside = await sql.begin(async (tx) => {
            await tx`select 1`;
            return isTainted();
          });
          await sql.begin(async (tx) => {
            await tx`select 1`;
            if (i === 1) markTainted();
          });
          return { i, seenInside, after: isTainted() };
        }),
      ),
    );
    await Promise.all(hold);
    for (const r of results) {
      expect(r.seenInside).toBe(r.i % 2 === 0);
      expect(r.after).toBe(r.i % 2 === 0 || r.i === 1);
    }
  });
});
