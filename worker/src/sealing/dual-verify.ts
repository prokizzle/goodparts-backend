import { isDeepStrictEqual } from "node:util";
import { captureError } from "../sentry.ts";
import { SEALED_TABLES, type SealedTableName } from "./columns.ts";
import { type OpenerDeps, openerFor } from "./opener.ts";

/**
 * Verify-and-repair (decision 031 step 10, GOO-1031). Where SQL computes a plaintext value and
 * the worker computes its sealed copy in the same statement (a part's triggers and beliefs
 * union, GOO-1127), the two can disagree: the worker's twin of the SQL is exact only where both
 * sides agree on Unicode (names/union-capped.ts). A sealed copy that disagrees with its plaintext
 * would be read in its place by every opener, so after such a write the worker reads the row's
 * plaintext and sealed copy together and compares them.
 *
 * - A sealed value that opens to its plaintext (text equal, json deeply equal: postgres.js's
 *   text[] or jsonb against the parsed `to_jsonb(col)::text`) stands.
 * - One that opens to anything else is nulled, under `app.seal_only` (rule S2 allows it, as only a
 *   sealed column changes; S3 keeps updated_at), and the sealer reseals it from the plaintext.
 *   The mark is transaction-local; it is cleared again before this returns, so the caller's later
 *   statements in the same transaction are ordinary writes. Should the update throw, the
 *   transaction is aborted and the mark goes with it.
 * - One that does not open (keys missing, another column's value) cannot be compared and is left;
 *   the opener reports it by code.
 * - One whose plaintext is null is sealed-only (GOO-1146): the sealed copy is the value, and there
 *   is nothing to compare it with. It is left.
 *
 * Text and json columns of text, text[] or jsonb values only: a numeric reads back from
 * postgres.js as a string, never equal to its parsed copy.
 *
 * Nothing opened leaves this module. A mismatch is reported as `dual_mismatch:<table>.<column>`,
 * once per code per process, and the returned list names the columns it nulled.
 *
 * `openerDeps` are the caller's preloaded keys (NameKeys.openerDeps): this runs under the account
 * lock and must not call out.
 */

/** Codes already reported this process. */
const reported = new Set<string>();

function report(code: string): void {
  if (reported.has(code)) return;
  reported.add(code);
  console.warn(JSON.stringify({ severity: "WARNING", message: "dual-verify: sealed copy disagreed (reported once)", code }));
  captureError(new Error(`dual-verify: ${code}`), { component: "dual-verify", code });
}

function encodingOf(table: SealedTableName, column: string): "text" | "json" {
  const encoding = SEALED_TABLES[table]?.columns[column];
  if (encoding !== "text" && encoding !== "json") {
    throw new Error(`verifyAndRepair: ${table}.${column} is not a sealed text or json column`);
  }
  return encoding;
}

export async function verifyAndRepair(
  tx: any,
  owner: string,
  table: SealedTableName,
  id: string,
  fields: readonly string[],
  openerDeps: OpenerDeps,
): Promise<string[]> {
  if (fields.length === 0) return [];
  const specs = fields.map((column) => ({ column, encoding: encodingOf(table, column) }));
  const columns = specs.flatMap(({ column }) => [column, `${column}_enc`]);
  const rows: Record<string, unknown>[] = await tx`
    select ${tx(columns)} from ${tx(`public.${table}`)} where id = ${id} and user_id = ${owner}
  `;
  const row = rows[0];
  if (!row) return [];
  const sealedOf = (column: string) => {
    const value = row[`${column}_enc`];
    return value instanceof Uint8Array ? value : null;
  };
  // Comparing the copies is no prompt read: it never marks the taint scope (GOO-1146).
  const opener = await openerFor(owner, specs.map(({ column }) => sealedOf(column)), { ...openerDeps, taints: false });
  // No await from here until every comparison is made (opener.ts).
  const mismatched = specs
    .filter(({ column, encoding }) => {
      const sealed = sealedOf(column);
      if (sealed === null || (row[column] ?? null) === null) return false;
      const ctx = { table, column };
      const opened = encoding === "text" ? opener.text(ctx, sealed, null) : opener.json(ctx, sealed, null);
      if (opened === null) return false;
      return !isDeepStrictEqual(opened, row[column] ?? null);
    })
    .map(({ column }) => column);
  if (mismatched.length === 0) return [];

  await tx`select set_config('app.seal_only', 'on', true)`;
  await tx`
    update ${tx(`public.${table}`)} set ${tx(Object.fromEntries(mismatched.map((c) => [`${c}_enc`, null])))}
     where id = ${id} and user_id = ${owner}
  `;
  await tx`select set_config('app.seal_only', '', true)`;
  for (const column of mismatched) report(`dual_mismatch:${table}.${column}`);
  return mismatched;
}

/** For tests: forget what was reported. */
export function resetDualVerifyReportsForTests(): void {
  reported.clear();
}
