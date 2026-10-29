import type { TransactionSql } from "postgres";
import { expect, it } from "vitest";
import { sql } from "../../db.ts";
import { M1_REVOKED_COLUMNS, selectColumns } from "../../vault/select-columns.ts";
import { VAULT_SELECTS } from "../../vault/queries.ts";
import { describeDb } from "./harness.ts";

/**
 * goodparts-b7f (decision 031 step 15, P4): the vault's reads must work once M1 (GOO-1036) revokes
 * every sealed plaintext column, and parts/persons/part_suggestions.canonical_name, from
 * `authenticated`. This file simulates M1's grant shape on every table it touches, as
 * realtime_sealed_columns_test.sql does, and then runs every select list in `VAULT_SELECTS` as the
 * caller's role would through PostgREST: a column M1 revokes raises 42501 here before it would in
 * production. The negative half proves the simulation bites: a plaintext column is refused.
 *
 * Everything runs in one transaction that is rolled back, so the grants of the local database are
 * as they were afterwards. No rows are needed: a `where false` select still checks privileges.
 */

class Rollback extends Error {}

const REVOKED_TABLES = [...new Set([...M1_REVOKED_COLUMNS].map((c) => c.split(".")[0] as string))].sort();

/** M1 on one table: nothing for anon, every column but the revoked ones for authenticated. */
async function simulateM1(tx: TransactionSql, table: string): Promise<void> {
  const revoked = [...M1_REVOKED_COLUMNS].filter((c) => c.startsWith(`${table}.`)).map((c) => c.slice(table.length + 1));
  const [row] = await tx<{ cols: string | null }[]>`
    select string_agg(quote_ident(attname), ', ' order by attnum) as cols
      from pg_attribute
     where attrelid = ${`public.${table}`}::regclass and attnum > 0 and not attisdropped
       and attname <> all(${revoked}::text[])`;
  if (!row?.cols) throw new Error(`${table}: no column left to grant`);
  await tx.unsafe(`revoke select on public.${table} from anon, authenticated`);
  await tx.unsafe(`grant select (${row.cols}) on public.${table} to authenticated`);
}

/** Run `fn` under M1's grants as `authenticated`, then roll everything back. */
async function underM1<T>(fn: (tx: TransactionSql) => Promise<T>): Promise<T> {
  let result: T | undefined;
  await sql
    .begin(async (tx) => {
      for (const table of REVOKED_TABLES) await simulateM1(tx, table);
      await tx`set local role authenticated`;
      result = await fn(tx);
      throw new Rollback();
    })
    .catch((err: unknown) => {
      if (!(err instanceof Rollback)) throw err;
    });
  return result as T;
}

describeDb("the vault's reads under M1's grants (goodparts-b7f)", () => {
  it("names every table M1 revokes a column on", () => {
    expect(REVOKED_TABLES).toContain("entries");
    expect(REVOKED_TABLES).toContain("parts");
    expect(REVOKED_TABLES).toContain("persons");
    expect(REVOKED_TABLES).toContain("part_suggestions");
  });

  it("every select list in VAULT_SELECTS reads as authenticated with the sealed plaintext revoked", async () => {
    const refused = await underM1(async (tx) => {
      const failures: string[] = [];
      for (const entry of VAULT_SELECTS) {
        const byTable = new Map<string, string[]>();
        for (const { table, column } of selectColumns(entry.table, entry.select)) {
          byTable.set(table, [...(byTable.get(table) ?? []), column]);
        }
        for (const [table, columns] of byTable) {
          const list = columns.map((c) => `"${c}"`).join(", ");
          await tx.savepoint((sp) => sp.unsafe(`select ${list} from public."${table}" where false`)).catch((err: unknown) => {
            const code = (err as { code?: string }).code;
            failures.push(`${entry.name}: ${table}(${columns.join(",")}) -> ${code ?? String(err)}`);
          });
        }
      }
      return failures;
    });
    expect(refused).toEqual([]);
  });

  it("the simulation bites: a sealed plaintext column and canonical_name are refused with 42501", async () => {
    const codes = await underM1(async (tx) => {
      // One savepoint at a time: they share the transaction's connection.
      const code = (q: string) =>
        tx
          .savepoint((sp) => sp.unsafe(q))
          .then(() => "ok")
          .catch((err: unknown) => (err as { code?: string }).code ?? "error");
      const codes: string[] = [];
      for (const q of [
        "select transcript from public.entries where false",
        "select canonical_name from public.parts where false",
        "select name from public.persons where false",
        "select id, name_enc, key_version from public.parts where false",
      ]) {
        codes.push(await code(q));
      }
      return codes;
    });
    expect(codes).toEqual(["42501", "42501", "42501", "ok"]);
  });
});
