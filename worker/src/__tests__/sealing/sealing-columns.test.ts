import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SEALED_TABLE_NAMES, SEALED_TABLES } from "../../sealing/columns.ts";

/**
 * The sealer's column list is the expand migration's, exactly: every `zz_seal_guard` trigger's
 * 'plain:dependent' arguments name the plaintext columns and their sealed siblings. A column the
 * migration seals and columns.ts forgets would stay plaintext-only forever without this.
 */
const MIGRATIONS = join(import.meta.dirname, "../../../../supabase/migrations");

function guardArguments(): Map<string, string[]> {
  const file = readdirSync(MIGRATIONS).find((f) => f.endsWith("_encryption_expand.sql"));
  if (!file) throw new Error("expand migration not found");
  const text = readFileSync(join(MIGRATIONS, file), "utf8");
  const out = new Map<string, string[]>();
  const trigger = /create trigger zz_seal_guard before insert or update on public\.(\w+)\s+for each row execute function private\.seal_guard\(([^;]*?)\);/g;
  for (const match of text.matchAll(trigger)) {
    const args = [...(match[2] as string).matchAll(/'([^']+)'/g)].map((a) => a[1] as string);
    out.set(match[1] as string, args);
  }
  return out;
}

describe("sealing columns", () => {
  const guards = guardArguments();

  it("covers exactly the 13 guarded tables", () => {
    expect([...guards.keys()].sort()).toEqual([...SEALED_TABLE_NAMES].sort());
  });

  it.each([...SEALED_TABLE_NAMES])("%s: seals every column the guard links to a sibling, and no other", (table) => {
    const args = guards.get(table) ?? [];
    const sealedPairs = args
      .map((a) => a.split(":"))
      .filter(([, dep]) => dep?.endsWith("_enc"))
      .map(([plain, dep]) => `${plain}:${dep}`);
    const ours = Object.keys(SEALED_TABLES[table].columns).map((c) => `${c}:${c}_enc`);
    expect(ours.sort()).toEqual(sealedPairs.sort());
  });

  it.each([...SEALED_TABLE_NAMES])("%s: has a name index exactly when the guard links canonical_name", (table) => {
    const args = guards.get(table) ?? [];
    expect(Boolean(SEALED_TABLES[table].nameIndex)).toBe(args.includes("canonical_name:name_bidx"));
    expect(Boolean(SEALED_TABLES[table].nameIndex?.aliases)).toBe(args.includes("name_aliases:name_aliases_enc:alias_bidx"));
  });

  it("uses the corrections bypass on parts only, where parts_preserve_user_corrections runs", () => {
    const bypassed = SEALED_TABLE_NAMES.filter((t) => SEALED_TABLES[t].correctionsBypass);
    expect(bypassed).toEqual(["parts"]);
  });
});
