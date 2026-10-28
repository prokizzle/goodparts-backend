import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SEALED_TABLES } from "../../sealing/columns.ts";

/**
 * goodparts-i7d: the pgTAP proof that Realtime sends no sealed plaintext column under M1's grants
 * checks its own list of columns. That list must be the sealer's, exactly, for the two tables the
 * app subscribes to. A column columns.ts seals and the pgTAP list forgets would be granted in the
 * simulation and pass straight onto the websocket without failing anything.
 */
const PGTAP = join(import.meta.dirname, "../../../../supabase/tests/realtime_sealed_columns_test.sql");
const REALTIME_TABLES = ["entries", "prompts"] as const;

function pgtapSealedColumns(): Map<string, string[]> {
  const text = readFileSync(PGTAP, "utf8");
  const block = /-- BEGIN sealed columns\n([\s\S]*?)-- END sealed columns/.exec(text);
  if (!block) throw new Error("sealed columns block not found in realtime_sealed_columns_test.sql");
  const out = new Map<string, string[]>();
  for (const match of (block[1] as string).matchAll(/\('(\w+)', '(\w+)'\)/g)) {
    const [, table, column] = match as unknown as [string, string, string];
    out.set(table, [...(out.get(table) ?? []), column]);
  }
  return out;
}

describe("Realtime sealed-columns proof", () => {
  it("lists only the tables the app subscribes to", () => {
    expect([...pgtapSealedColumns().keys()].sort()).toEqual([...REALTIME_TABLES].sort());
  });

  it.each(REALTIME_TABLES)("checks every column the sealer seals on %s", (table) => {
    expect([...(pgtapSealedColumns().get(table) ?? [])].sort()).toEqual(
      Object.keys(SEALED_TABLES[table].columns).sort(),
    );
  });
});
