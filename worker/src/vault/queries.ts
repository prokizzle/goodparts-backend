/**
 * The vault's fixed queries (decision 031, step 7). Every table, select list, filter and order
 * is a constant here. From the request only these reach PostgREST: the verified `sub`, a
 * validated uuid, `limit` (1..100) and a decoded, validated cursor.
 *
 * The select lists mirror what the app reads today, so step 13 can move each reader to the
 * vault without changing the row shapes it maps:
 * - entries: apps/goodparts/src/supabase/journalEntryFeed.ts `ENTRIES_SELECT`; the detail
 *   adds journalLibrary.ts `loadEntryParts` and `loadEntryPersons` as aliased embeds.
 * - parts, persons: journalLibrary.ts `PART_COLUMNS`, `PERSON_COLUMNS`.
 * - insights: journalInsights.ts `INSIGHT_SELECT`, with its server-side expiry filter.
 * - prompts: journalPrompts.ts `loadPrompts` (open prompts only).
 * - visits: journalVisits.ts, through the `list_visits` RPC (part_visits has no table grant).
 * - export: accountExport.ts, through the `export_account_data_sealed` RPC, opened in export.ts.
 *
 * Each list orders on a unique key (an `id` tiebreak is added where the app had none) so
 * keyset paging is exact.
 */
import type { RowShape } from "./codec.ts";
import { type CursorKind, type CursorValues, isCursorTimestamp, isCursorUuid } from "./cursor.ts";

export const ENTRIES_SELECT =
  "id,transcript,cleaned_transcript,status,analysis_error,title,mood_primary,themes,summary,reflection," +
  "created_at,updated_at,occurred_at,source,subject_kind,subject_id,entry_parts(parts(role_category,name))," +
  "letter_kind,letter_part_id,letter_person_id,letter_addressee_name";

export const ENTRY_DETAIL_SELECT =
  `${ENTRIES_SELECT},part_rows:entry_parts(part_id,name,role_category,quote,sentiment),` +
  "person_rows:entry_persons(person_id,name,context,persons(name))";

export const PARTS_SELECT =
  "id,name,canonical_name,role_category,description,summary,frequency,color,first_seen,last_seen";

export const PERSONS_SELECT =
  "id,name,canonical_name,relationship,kind,valence,frequency,summary,first_mentioned,last_mentioned";

export const INSIGHTS_SELECT =
  "id,type,title,body,detail_body,icon,accent_color,priority,is_read,created_at,expires_at," +
  "insight_entries(entries(id,title,summary,created_at)),insight_parts(parts(id,name,role_category))";

export const PROMPTS_SELECT = "id,type,text,target_kind,target_id,target_id_2,payload,priority,created_at";

/** Content columns, for the codec. Names, quotes and every free-text field count. */
const PART_NAME: RowShape = { table: "parts", text: ["name"] };

export const ENTRY_SHAPE: RowShape = {
  table: "entries",
  text: [
    "transcript",
    "cleaned_transcript",
    "analysis_error",
    "title",
    "mood_primary",
    "summary",
    "reflection",
    "letter_addressee_name",
  ],
  json: ["themes"],
  embeds: {
    entry_parts: { table: "entry_parts", embeds: { parts: PART_NAME } },
    part_rows: { table: "entry_parts", text: ["name", "quote"] },
    person_rows: {
      table: "entry_persons",
      text: ["name", "context"],
      embeds: { persons: { table: "persons", text: ["name"] } },
    },
  },
};

export const PART_SHAPE: RowShape = {
  table: "parts",
  text: ["name", "canonical_name", "description", "summary"],
};

export const PERSON_SHAPE: RowShape = {
  table: "persons",
  text: ["name", "canonical_name", "relationship", "summary"],
};

export const INSIGHT_SHAPE: RowShape = {
  table: "insights",
  text: ["title", "body", "detail_body"],
  embeds: {
    insight_entries: { table: "insight_entries", embeds: { entries: { table: "entries", text: ["title", "summary"] } } },
    insight_parts: { table: "insight_parts", embeds: { parts: PART_NAME } },
  },
};

export const PROMPT_SHAPE: RowShape = { table: "prompts", text: ["text"], json: ["payload"] };

export const VISIT_SHAPE: RowShape = { table: "part_visits", text: ["label", "note"] };

/** A PostgREST logic-tree value, double-quoted. Only validated timestamps reach this. */
function quoted(value: string): string {
  return `"${value}"`;
}

export interface ListQuery<K extends CursorKind> {
  readonly table: string;
  readonly select: string;
  /** Fixed equality filters after `user_id`. */
  readonly filters: ReadonlyArray<readonly [string, string]>;
  readonly order: string;
  readonly shape: RowShape;
  readonly cursorKind: K;
  /** Fixed logic trees that always apply (e.g. insight expiry). */
  readonly trees: (nowIso: string) => string[];
  /** The keyset filter for rows strictly after the cursor. */
  readonly after: (cursor: CursorValues[K]) => string;
  /** The sort key of a returned row, or null when the row lacks it. */
  readonly keyOf: (row: Record<string, unknown>) => CursorValues[K] | null;
}

const createdDesc = {
  cursorKind: "created" as const,
  after: (c: CursorValues["created"]) =>
    `or(created_at.lt.${quoted(c.c)},and(created_at.eq.${quoted(c.c)},id.lt.${c.i}))`,
  keyOf: (row: Record<string, unknown>): CursorValues["created"] | null =>
    isCursorTimestamp(row.created_at) && isCursorUuid(row.id) ? { c: row.created_at, i: row.id } : null,
};

const frequencyDesc = {
  cursorKind: "frequency" as const,
  after: (c: CursorValues["frequency"]) => `or(frequency.lt.${c.f},and(frequency.eq.${c.f},id.gt.${c.i}))`,
  keyOf: (row: Record<string, unknown>): CursorValues["frequency"] | null =>
    typeof row.frequency === "number" && Number.isSafeInteger(row.frequency) && row.frequency >= 0 && isCursorUuid(row.id)
      ? { f: row.frequency, i: row.id }
      : null,
};

const noTrees = () => [];

export const ENTRIES_QUERY: ListQuery<"created"> = {
  table: "entries",
  select: ENTRIES_SELECT,
  filters: [],
  order: "created_at.desc,id.desc",
  shape: ENTRY_SHAPE,
  trees: noTrees,
  ...createdDesc,
};

export const PARTS_QUERY: ListQuery<"frequency"> = {
  table: "parts",
  select: PARTS_SELECT,
  filters: [],
  order: "frequency.desc,id.asc",
  shape: PART_SHAPE,
  trees: noTrees,
  ...frequencyDesc,
};

export const PERSONS_QUERY: ListQuery<"frequency"> = {
  table: "persons",
  select: PERSONS_SELECT,
  filters: [],
  order: "frequency.desc,id.asc",
  shape: PERSON_SHAPE,
  trees: noTrees,
  ...frequencyDesc,
};

export const INSIGHTS_QUERY: ListQuery<"created"> = {
  table: "insights",
  select: INSIGHTS_SELECT,
  filters: [],
  order: "created_at.desc,id.desc",
  shape: INSIGHT_SHAPE,
  // Expiry server-side, as the app does, so `limit` counts active rows.
  trees: (nowIso) => [`or(expires_at.is.null,expires_at.gt.${quoted(nowIso)})`],
  ...createdDesc,
};

export const PROMPTS_QUERY: ListQuery<"prompt"> = {
  table: "prompts",
  select: PROMPTS_SELECT,
  filters: [["status", "eq.open"]],
  order: "priority.desc,created_at.desc,id.desc",
  shape: PROMPT_SHAPE,
  trees: noTrees,
  cursorKind: "prompt",
  after: (c) =>
    `or(priority.lt.${c.p},and(priority.eq.${c.p},created_at.lt.${quoted(c.c)}),` +
    `and(priority.eq.${c.p},created_at.eq.${quoted(c.c)},id.lt.${c.i}))`,
  keyOf: (row) =>
    typeof row.priority === "number" &&
    Number.isSafeInteger(row.priority) &&
    isCursorTimestamp(row.created_at) &&
    isCursorUuid(row.id)
      ? { p: row.priority, c: row.created_at, i: row.id }
      : null,
};

/** Every query filters on the verified caller as well as relying on RLS. */
export function listParams<K extends CursorKind>(
  query: ListQuery<K>,
  sub: string,
  limit: number,
  cursor: CursorValues[K] | null,
  nowIso: string,
): Array<[string, string]> {
  const trees = [...query.trees(nowIso), ...(cursor ? [query.after(cursor)] : [])];
  return [
    ["select", query.select],
    ["user_id", `eq.${sub}`],
    ...query.filters.map(([k, v]) => [k, v] as [string, string]),
    ...(trees.length > 0 ? [["and", `(${trees.join(",")})`] as [string, string]] : []),
    ["order", query.order],
    // One extra row says whether there is a next page.
    ["limit", String(limit + 1)],
  ];
}

export function entryDetailParams(sub: string, id: string): Array<[string, string]> {
  return [
    ["select", ENTRY_DETAIL_SELECT],
    ["id", `eq.${id}`],
    ["user_id", `eq.${sub}`],
    ["limit", "1"],
  ];
}

export const VISIT_KINDS = ["part", "self_finding"] as const;
export type VisitKind = (typeof VISIT_KINDS)[number];
