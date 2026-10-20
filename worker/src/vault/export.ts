/**
 * The account export, opened (GOO-1153, decision 031). export_account_data_sealed() returns
 * export_account_data()'s document with each sealed value's `<col>_enc` sibling and the row's
 * `key_version` kept. Here every sealed text and json field is opened under the caller's key,
 * so a sealed-only value (plaintext null) exports as what it holds; then the siblings and
 * `key_version` are removed, leaving export_account_data()'s shape.
 *
 * Which columns are sealed comes from SEALED_TABLES, the sealer's own list, section by section.
 * part_merge_history's snapshot is sealed whole, and the rows inside it (the two parts, their
 * entry_parts and relationships) carry their own sealed siblings, opened under their tables.
 *
 * A value that does not open falls back to its plaintext, as every worker read does until step 15
 * drops the plaintext. One with no plaintext either is never passed off as empty: it exports as
 * null and is named in `unreadable` ({section, id, column, reason: "does_not_open"}), the list
 * export_account_data() keeps for the values it cannot open (reason "sealed_only"). A
 * crypto-shredded account is 410 gone, from the codec.
 */
import { SEALED_TABLES, type SealedTableName } from "../sealing/columns.ts";
import type { FieldCodec } from "./codec.ts";
import { VaultHttpError } from "./errors.ts";

export interface Unreadable {
  /** The export's section: `entries`, `memory`, `part_merge_history`... */
  readonly section: string;
  /** The row's id, or its user_id for a one-row section. */
  readonly id: string | null;
  /** The column; dotted into the snapshot for a row inside one (`snapshot.primary.name`). */
  readonly column: string;
  /**
   * Why: the sealed copy did not open, and there is no plaintext. export_account_data() names a
   * value it cannot open at all `sealed_only`, in the same list of its own document.
   */
  readonly reason: "does_not_open";
}

export interface OpenedExport {
  readonly document: Record<string, unknown>;
  readonly unreadable: readonly Unreadable[];
}

/** The export's sections that hold sealed rows, and the table each one's rows come from. */
const SECTIONS: Readonly<Record<string, SealedTableName>> = {
  entries: "entries",
  entry_parts: "entry_parts",
  entry_persons: "entry_persons",
  parts: "parts",
  persons: "persons",
  part_relationships: "part_relationships",
  part_merge_history: "part_merge_history",
  part_visits: "part_visits",
  part_suggestions: "part_suggestions",
  insights: "insights",
  prompts: "prompts",
  forecast: "forecasts",
  memory: "memory",
};

/** A merge snapshot's keys whose values are rows (merge_parts), and their tables. */
const SNAPSHOT_ROWS: Readonly<Record<string, SealedTableName>> = {
  primary: "parts",
  secondary: "parts",
  entry_parts: "entry_parts",
  relationships: "part_relationships",
};

const ENC = "_enc";

/**
 * What export_account_data() drops from every row besides the sealed siblings and key_version
 * (its `c_dropped`): every embedding column and its hash, the blind indexes and the device token.
 * The SQL drops them from the plaintext snapshot; a snapshot opened from `snapshot_enc` still holds
 * them, so they go here. export-opens-sealed.integration.test.ts holds the opened export equal to
 * the SQL's.
 */
function isDropped(key: string): boolean {
  return key.startsWith("embedding") || key.endsWith("_bidx") || key === "fcm_token";
}

/** A snapshot object without the keys the export never carries. */
function withoutDropped(row: Row): Row {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !isDropped(key)));
}

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

function rowId(row: Row): string | null {
  const id = row.id ?? row.user_id;
  return typeof id === "string" ? id : null;
}

interface Opening {
  readonly codec: FieldCodec;
  readonly userId: string;
  readonly unreadable: Unreadable[];
}

/** One sealed field: opened, else its plaintext, else null and named. */
async function openOne(
  o: Opening,
  table: SealedTableName,
  column: string,
  row: Row,
  where: Omit<Unreadable, "reason">,
): Promise<unknown> {
  const sealed = row[`${column}${ENC}`];
  const hasSealed = sealed !== undefined && sealed !== null;
  // export_account_data() writes `{}` for a null merge snapshot: beside a sealed copy, that is no
  // plaintext at all. Any other value, an empty payload included, is the plaintext it says.
  const plaintext = hasSealed && isSnapshotPlaceholder(table, column, row[column]) ? null : (row[column] ?? null);
  let value: unknown;
  try {
    value = await o.codec.openField({
      table,
      column,
      userId: o.userId,
      plaintext,
      sealed,
      keyVersion: row.key_version,
      encoding: SEALED_TABLES[table].columns[column] === "json" ? "json" : "text",
    });
  } catch (err) {
    if (!(err instanceof VaultHttpError) || err.code !== "decrypt_failed") throw err;
    if (plaintext === null) o.unreadable.push({ ...where, reason: "does_not_open" });
    return plaintext;
  }
  // A sealed copy that came back as nothing: the plaintext codec (sealing off) cannot open it.
  if (hasSealed && value === null) o.unreadable.push({ ...where, reason: "does_not_open" });
  return value;
}

/** The empty object export_account_data() puts in place of a null merge snapshot. */
function isSnapshotPlaceholder(table: SealedTableName, column: string, value: unknown): boolean {
  return table === "part_merge_history" && column === "snapshot" && isRow(value) && Object.keys(value).length === 0;
}

/**
 * One row of `table`, opened: every sealed text or json column it carries, then the siblings
 * and key_version gone. `path` prefixes the column for a row inside a snapshot.
 */
async function openRow(o: Opening, table: SealedTableName, row: Row, section: string, id: string | null, path = ""): Promise<Row> {
  const columns = Object.entries(SEALED_TABLES[table].columns).filter(([, encoding]) => encoding !== "halfvec");
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "key_version" || key.endsWith(ENC)) continue;
    out[key] = value;
  }
  for (const [column] of columns) {
    if (!(column in row) && !(`${column}${ENC}` in row)) continue;
    out[column] = await openOne(o, table, column, row, { section, id, column: `${path}${column}` });
  }
  if (table === "part_merge_history") out.snapshot = await openSnapshot(o, out.snapshot, section, id);
  return out;
}

/**
 * A merge snapshot's rows, each opened under its own table, and every object in it (or in an
 * array in it) without the keys the export drops, as export_account_data() treats the snapshot.
 */
async function openSnapshot(o: Opening, snapshot: unknown, section: string, id: string | null): Promise<unknown> {
  if (!isRow(snapshot)) return snapshot;
  const out: Row = {};
  for (const [key, value] of Object.entries(snapshot)) {
    const table = SNAPSHOT_ROWS[key];
    const one = async (item: unknown, path: string) => {
      if (!isRow(item)) return item;
      const row = withoutDropped(item);
      return table === undefined ? row : openRow(o, table, row, section, id, path);
    };
    if (Array.isArray(value)) {
      const rows: unknown[] = [];
      for (const [i, item] of value.entries()) rows.push(await one(item, `snapshot.${key}.${i}.`));
      out[key] = rows;
    } else {
      out[key] = await one(value, `snapshot.${key}.`);
    }
  }
  return out;
}

/** The export with every sealed value opened under `userId`'s key. A new document. */
export async function openExport(codec: FieldCodec, userId: string, document: Record<string, unknown>): Promise<OpenedExport> {
  const o: Opening = { codec, userId, unreadable: [] };
  const out: Record<string, unknown> = {};
  for (const [section, value] of Object.entries(document)) {
    const table = SECTIONS[section];
    if (table === undefined) {
      out[section] = value;
    } else if (Array.isArray(value)) {
      const rows: unknown[] = [];
      for (const item of value) rows.push(isRow(item) ? await openRow(o, table, item, section, rowId(item)) : item);
      out[section] = rows;
    } else {
      out[section] = isRow(value) ? await openRow(o, table, value, section, rowId(value)) : value;
    }
  }
  return { document: out, unreadable: o.unreadable };
}
