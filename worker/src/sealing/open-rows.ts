import type { FieldContext } from "../crypto/field.ts";
import { SEALED_TABLES, type SealedTableName } from "./columns.ts";
import { type OpenerDeps, openerFor } from "./opener.ts";

/**
 * A query's rows with their sealed fields opened (decision 031 step 9b, GOO-1120). The query
 * selects each sealed field twice, its plaintext `<key>` and its sealed `<key>_enc`, under the
 * same result key; `fields` maps each key to the table column it reads, which the AAD names. The
 * opener's rule applies (opener.ts): a sealed value that opens is the value, one not sealed yet
 * is its plaintext, and one that does not open falls back to its plaintext until step 15.
 *
 * Text and json columns only. A halfvec is ranked in memory through `ContentOpener.vector`
 * (vector-search.ts), not handed back as a row field.
 *
 * Every key is loaded before any value is opened, so no await falls between the load and the
 * reads. The rows given are not changed; the returned rows are new objects without `_enc` keys.
 */

export interface SealedField extends FieldContext {
  readonly table: SealedTableName;
  readonly column: string;
}

export type SealedFields = Readonly<Record<string, SealedField>>;

export type OpenedRow<R, F extends SealedFields> = Omit<R, `${keyof F & string}_enc`>;

export interface OpenedRows<T> {
  readonly rows: T[];
  /** Sealed values that did not open and had no plaintext to fall back to (opener.ts). */
  readonly unreadable: number;
  /**
   * Per row: whether it held a sealed value that did not open, plaintext or not (opener.ts
   * `unopened`). Such a row read as its plaintext, which may not be what another read opened.
   */
  readonly unopened: readonly boolean[];
}

function encodingOf(field: SealedField): "text" | "json" {
  const encoding = SEALED_TABLES[field.table]?.columns[field.column];
  if (encoding !== "text" && encoding !== "json") {
    throw new Error(`openRows: ${field.table}.${field.column} is not a sealed text or json column`);
  }
  return encoding;
}

/** The sealed copy, or null: not sealed yet, or not in the row (a stub; the static guard,
 *  sealed-reads-guard.test.ts, holds every query to select it). */
function sealedOf(row: object, key: string): Uint8Array | null {
  const value = (row as Readonly<Record<string, unknown>>)[`${key}_enc`];
  return value instanceof Uint8Array ? value : null;
}

export async function openRows<R extends object, F extends SealedFields>(
  userId: string,
  rows: readonly R[],
  fields: F,
  deps: OpenerDeps = {},
): Promise<OpenedRows<OpenedRow<R, F>>> {
  const specs = Object.entries(fields).map(([key, field]) => ({ key, field, encoding: encodingOf(field) }));
  if (rows.length === 0) return { rows: [], unreadable: 0, unopened: [] };
  const sealed = rows.map((row) => specs.map(({ key }) => sealedOf(row, key)));
  const opener = await openerFor(userId, sealed.flat(), deps);
  // No await from here: the opener's keys are only good until the next one (opener.ts).
  const unopened: boolean[] = [];
  const opened = rows.map((row, i) => {
    const before = opener.unopened;
    const out: Record<string, unknown> = {};
    const source = row as Readonly<Record<string, unknown>>;
    for (const [key, value] of Object.entries(source)) {
      if (!specs.some((s) => `${s.key}_enc` === key)) out[key] = value;
    }
    specs.forEach(({ key, field, encoding }, j) => {
      const enc = sealed[i]?.[j] ?? null;
      const plain = source[key];
      out[key] =
        encoding === "text"
          ? opener.text(field, enc, typeof plain === "string" ? plain : null)
          : opener.json(field, enc, plain ?? null);
    });
    unopened.push(opener.unopened > before);
    return out as OpenedRow<R, F>;
  });
  return { rows: opened, unreadable: opener.unreadable, unopened };
}
