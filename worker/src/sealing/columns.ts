/**
 * What the sealer seals, table by table (decision 031 step 6, GOO-1027). It mirrors the expand
 * migration (`…_encryption_expand.sql`, data map §7): every plaintext column here has a
 * `<column>_enc bytea` sibling, and every table has `key_version`.
 *
 * How a column's value becomes the bytes that are sealed:
 *
 * - `text`: the column's UTF-8 bytes (`convert_to(col, 'UTF8')`). The vault opens it with
 *   `openText`.
 * - `json`: `to_jsonb(col)::text` as UTF-8, for text[] arrays, jsonb and numeric scores. An
 *   empty array is `[]`, a numeric keeps its stored digits (`0.50` stays `0.50`), and jsonb is
 *   Postgres' own normalized text. The vault opens it with `encoding: "json"`.
 * - `halfvec`: pgvector's binary send format, `extensions.halfvec_send(col)`: dimension u16,
 *   unused u16, then each element as IEEE 754 binary16, all big-endian. These are the stored
 *   bits exactly, so no float conversion runs on either side, and the dimension travels with
 *   the value. 4 + 2 × 1024 bytes for an embedding_1024.
 *
 * A NULL plaintext seals as NULL: `<col>_enc IS NULL` means "not sealed", never "empty".
 *
 * Blind indexes (`nameIndex`) are HMACs under the row's `k_bidx`, in the domain of the name they
 * are matched against (crypto/blind-index.ts): `name_bidx` from the stored `canonical_name`, the
 * key the existing unique constraints use, and `alias_bidx` from each canonicalized alias.
 * part_suggestions are matched against parts, so they index in `parts.name`.
 *
 * `sealing-columns.test.ts` holds this list to the migration's seal guard arguments, so a column
 * the migration seals and this file forgets fails the unit suite.
 */

export type SealEncoding = "text" | "json" | "halfvec";

export interface NameIndexSpec {
  /** Blind-index domain, `<table>.<column>`. */
  readonly domain: string;
  /** Whether the table has `name_aliases`/`alias_bidx` too. */
  readonly aliases: boolean;
}

export interface SealedTable {
  readonly table: SealedTableName;
  /** The primary key column: `id`, or `user_id` for the one-row-per-user tables. */
  readonly pk: "id" | "user_id";
  readonly columns: Readonly<Record<string, SealEncoding>>;
  readonly nameIndex?: NameIndexSpec;
  /**
   * `parts_preserve_user_corrections` puts back a user's description and aliases, sealed copies
   * included, unless `app.part_corrections = 'rpc'`. The sealer writes only sealed values, so
   * it sets the bypass: what it seals is already the user's plaintext.
   */
  readonly correctionsBypass?: boolean;
}

export const SEALED_TABLE_NAMES = [
  "entries",
  "entry_parts",
  "entry_persons",
  "parts",
  "persons",
  "insights",
  "memory",
  "forecasts",
  "prompts",
  "part_suggestions",
  "part_relationships",
  "part_visits",
  "part_merge_history",
] as const;

export type SealedTableName = (typeof SEALED_TABLE_NAMES)[number];

export const SEALED_TABLES: Readonly<Record<SealedTableName, SealedTable>> = {
  entries: {
    table: "entries",
    pk: "id",
    columns: {
      transcript: "text",
      cleaned_transcript: "text",
      summary: "text",
      title: "text",
      reflection: "text",
      themes: "json",
      mood_primary: "text",
      mood_score: "json",
      letter_addressee_name: "text",
      embedding_1024: "halfvec",
    },
  },
  entry_parts: { table: "entry_parts", pk: "id", columns: { name: "text", quote: "text", sentiment: "json" } },
  entry_persons: {
    table: "entry_persons",
    pk: "id",
    columns: { name: "text", context: "text", triggered_parts: "json" },
  },
  parts: {
    table: "parts",
    pk: "id",
    columns: {
      name: "text",
      name_aliases: "json",
      description: "text",
      summary: "text",
      triggers: "json",
      beliefs: "json",
      embedding_1024: "halfvec",
    },
    nameIndex: { domain: "parts.name", aliases: true },
    correctionsBypass: true,
  },
  persons: {
    table: "persons",
    pk: "id",
    columns: {
      name: "text",
      name_aliases: "json",
      relationship: "text",
      summary: "text",
      valence: "json",
      embedding_1024: "halfvec",
    },
    nameIndex: { domain: "persons.name", aliases: true },
  },
  insights: { table: "insights", pk: "id", columns: { title: "text", body: "text", detail_body: "text" } },
  memory: {
    table: "memory",
    pk: "user_id",
    columns: {
      summary: "text",
      key_insights: "json",
      active_parts: "json",
      recurring_themes: "json",
      trigger_patterns: "json",
      growth_areas: "json",
    },
  },
  forecasts: {
    table: "forecasts",
    pk: "user_id",
    columns: {
      mood_trajectory: "text",
      predicted_mood: "json",
      risk_factors: "json",
      protective_factors: "json",
    },
  },
  prompts: { table: "prompts", pk: "id", columns: { text: "text", payload: "json" } },
  part_suggestions: {
    table: "part_suggestions",
    pk: "id",
    columns: { name: "text", description: "text", triggers: "json", beliefs: "json", evidence: "json" },
    nameIndex: { domain: "parts.name", aliases: false },
  },
  part_relationships: { table: "part_relationships", pk: "id", columns: { evidence: "text" } },
  part_visits: { table: "part_visits", pk: "id", columns: { label: "text", note: "text" } },
  part_merge_history: { table: "part_merge_history", pk: "id", columns: { snapshot: "json" } },
};
