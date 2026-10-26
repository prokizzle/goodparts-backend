/**
 * The vault's fixed queries (decision 031, step 7). Every table, select list, filter and order
 * is a constant here. From the request only these reach PostgREST: the verified `sub`, a
 * validated uuid, `limit` (1..100) and a decoded, validated cursor.
 *
 * The select lists mirror what the app reads today, so step 13 can move each reader to the
 * vault without changing the row shapes it maps:
 * - entries: the feed's select list is defined here (`ENTRIES_SELECT`), since GOO-1034 PR4
 *   removed the app's own copy (journalEntryFeed.ts); the detail adds the entry's parts and
 *   persons (journalLibrary.ts `loadEntryParts`, `loadEntryPersons`) as aliased embeds.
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

// GOO-1034 PR1: every content column's `_enc` sibling and the row's key_version ride along, so the
// sealed codec opens a sealed-only value; the codec drops them from what a route returns.
export const ENTRIES_SELECT =
  "id,transcript,transcript_enc,cleaned_transcript,cleaned_transcript_enc,status,analysis_error,title,title_enc," +
  "mood_primary,mood_primary_enc,themes,themes_enc,summary,summary_enc,reflection,reflection_enc,key_version," +
  "created_at,updated_at,occurred_at,source,subject_kind,subject_id,client_submit_key,audio_object_key,deleting_at," +
  "entry_parts(parts(role_category,name,name_enc,key_version))," +
  "letter_kind,letter_part_id,letter_person_id,letter_addressee_name,letter_addressee_name_enc";

export const ENTRY_DETAIL_SELECT =
  `${ENTRIES_SELECT},part_rows:entry_parts(part_id,name,name_enc,role_category,quote,quote_enc,sentiment,key_version),` +
  "person_rows:entry_persons(person_id,name,name_enc,context,context_enc,key_version,persons(name,name_enc,key_version))";

export const PARTS_SELECT =
  "id,name,name_enc,canonical_name,role_category,description,description_enc,summary,summary_enc,key_version," +
  "frequency,color,first_seen,last_seen";

export const PERSONS_SELECT =
  "id,name,name_enc,canonical_name,relationship,relationship_enc,kind,valence,frequency,summary,summary_enc," +
  "key_version,first_mentioned,last_mentioned";

export const PROMPTS_SELECT =
  "id,type,text,text_enc,target_kind,target_id,target_id_2,payload,payload_enc,key_version,priority,created_at";

/** journalLibrary.ts APPEARANCE_SELECT: where a part surfaced, newest first, lived or imported. */
export const APPEARANCES_SELECT = "entry_id,quote,quote_enc,sentiment,stance,created_at,key_version,entries!inner(source,occurred_at)";
export const APPEARANCE_SHAPE: RowShape = { table: "entry_parts", text: ["quote"] };

/** journalLibrary.ts loadMentionAppearances: where a person was mentioned, newest first. */
export const PERSON_APPEARANCES_SELECT = "entry_id,context,context_enc,key_version,created_at";
export const PERSON_APPEARANCE_SHAPE: RowShape = { table: "entry_persons", text: ["context"] };

/**
 * journalLibrary.ts ENTRY_FINDINGS_SELECT: what one entry found, for the completion card. Without
 * its insight_entries(insights(id,expires_at)) embed: insights_select_own hides a sealed-only insight
 * from the caller's JWT, so the route reads the references through vault_entry_insight_refs and
 * attaches them in the embed's shape (GOO-1165).
 */
export const FINDINGS_SELECT =
  "id,created_at,occurred_at,source,reflection,reflection_enc,key_version,subject_kind,subject_id," +
  "entry_parts(part_id,parts(name,name_enc,key_version,first_seen))," +
  "entry_persons(person_id,persons(name,name_enc,key_version,first_mentioned))";

/** journalLetters.ts LETTER_SELECT: the letters addressed to a part or a person. */
export const LETTERS_SELECT =
  "id,created_at,title,title_enc,key_version,letter_kind,letter_part_id,letter_person_id," +
  "letter_addressee_name,letter_addressee_name_enc";
export const LETTER_SHAPE: RowShape = { table: "entries", text: ["title", "letter_addressee_name"] };

/** journalImports.ts: a run's suggestions, open and confirmed, by confidence. */
export const SUGGESTIONS_SELECT =
  "id,run_id,name,name_enc,role_category,description,description_enc,evidence,evidence_enc,key_version," +
  "existing_part_id,status,confidence";
export const SUGGESTION_SHAPE: RowShape = { table: "part_suggestions", text: ["name", "description"], json: ["evidence"] };

/**
 * The review after a single-entry delete (GOO-1041, GOO-1034 PR5a): the facts the app decides it
 * from, for the candidates the delete named. The description is read only to answer whether there
 * is one; its text never leaves the vault.
 */
export const REVIEW_PARTS_SELECT =
  "id,name,name_enc,description,description_enc,key_version,description_set_by,description_model_written_at";
export const REVIEW_PART_SHAPE: RowShape = { table: "parts", text: ["name", "description"] };
export const REVIEW_PERSONS_SELECT = "id,name,name_enc,name_aliases,name_aliases_enc,key_version,kind,relationship_set_by";
export const REVIEW_PERSON_SHAPE: RowShape = { table: "persons", text: ["name"], json: ["name_aliases"] };

/** journalImports.ts: the runs' state (a view, no content). */
export const SUGGESTION_RUNS_SELECT = "run_id,state,entry_count,open_count,created_at,dismissed_at,source_kind";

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

export const FINDINGS_SHAPE: RowShape = {
  table: "entries",
  text: ["reflection"],
  embeds: {
    entry_parts: { table: "entry_parts", embeds: { parts: PART_NAME } },
    entry_persons: { table: "entry_persons", embeds: { persons: { table: "persons", text: ["name"] } } },
  },
};

/** An endpoint of a system edge, as vault_system_edges attaches its sealed values (GOO-1034 PR0). */
export const EDGE_ENDPOINT_SHAPE: RowShape = {
  table: "parts",
  text: ["name", "description", "summary"],
  json: ["name_aliases", "beliefs", "triggers"],
};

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

/**
 * The insights list reads through vault_insights (GOO-1034 PR0), which returns the caller's
 * sealed-only insights too; the direct table hides them from old bundles. Same cursor as the feed.
 */
export const INSIGHTS_CURSOR = createdDesc;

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
