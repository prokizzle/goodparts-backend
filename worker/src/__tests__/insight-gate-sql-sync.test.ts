// Contract: the SQL evidence floor (migration 20261008000020, GOO-1005) must equal
// INSIGHT_GATE.backstop. SQL cannot import the worker's constants, so the two numbers are
// duplicated by necessity. The floor is deliberately looser than the worker's per-insight gate
// (it must never expire an insight the gate accepted); if someone raised the SQL literals past
// the gate, or lowered the gate under them, nothing would fail except insights silently
// expiring. So compare the literals directly, from source.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { INSIGHT_GATE } from "../stages/insight-gate.ts";

const MIGRATIONS = new URL("../../../supabase/migrations/", import.meta.url);
const PREFIX = "20261008000020_";

function migrationSql(): string {
  const names = readdirSync(MIGRATIONS).filter((n) => n.startsWith(PREFIX) && n.endsWith(".sql"));
  expect(names, `exactly one migration named ${PREFIX}*.sql`).toHaveLength(1);
  return readFileSync(new URL(names[0], MIGRATIONS), "utf8");
}

/** Every integer compared with `>=` against the given aggregate, e.g. `count(distinct x) >= 3`. */
function floorLiterals(sql: string, aggregate: RegExp): number[] {
  const pattern = new RegExp(`${aggregate.source}\\s*>=\\s*(\\d+)`, "g");
  return [...sql.matchAll(pattern)].map((m) => Number(m[1]));
}

describe("SQL insight evidence floor mirrors INSIGHT_GATE.backstop", () => {
  const sql = migrationSql();

  test("minimum cited entries", () => {
    const literals = floorLiterals(sql, /count\(distinct ie\.entry_id\)/);
    expect(literals).toEqual([INSIGHT_GATE.backstop.minEntries]);
  });

  test("minimum distinct UTC days", () => {
    const literals = floorLiterals(sql, /count\(distinct \(coalesce\(e\.occurred_at, e\.created_at\) at time zone 'UTC'\)::date\)/);
    expect(literals).toEqual([INSIGHT_GATE.backstop.minDistinctDays]);
  });

  test("the floor is no stricter than the worker gate at its loosest", () => {
    expect(INSIGHT_GATE.backstop.minEntries).toBeLessThanOrEqual(INSIGHT_GATE.minEntriesFloor);
    expect(INSIGHT_GATE.backstop.minDistinctDays).toBeLessThanOrEqual(INSIGHT_GATE.minDistinctDays);
  });
});
