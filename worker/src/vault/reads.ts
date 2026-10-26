/**
 * The reads the app's data layer needs beyond the first lists (GOO-1034 PR1, decision 031 step 13),
 * and the two lists that moved onto their vault RPCs (PR0). Each mirrors one app query
 * (apps/goodparts/src/supabase/*.ts) with a fixed select and fixed filters, scoped to the caller,
 * and runs every content column through the codec. The sealed-only rows the direct reads withhold
 * from old bundles come through here, opened.
 *
 *   GET /vault/v1/insights                   vault_insights            ?limit&cursor
 *   GET /vault/v1/insights/:id               vault_insight
 *   GET /vault/v1/visits                     vault_list_visits         ?limit&part_id&kind
 *   GET /vault/v1/parts/:id                  one part
 *   GET /vault/v1/parts/:id/appearances      entry_parts               ?limit&provenance=lived|imported
 *   GET /vault/v1/parts/:id/undoable-merge   vault_undoable_merge
 *   GET /vault/v1/entries/:id/findings       one entry's findings
 *   GET /vault/v1/letters                    entries                   ?part_id|person_id&limit
 *   GET /vault/v1/part-suggestions           part_suggestions          ?run_id
 *   GET /vault/v1/part-suggestion-runs       part_suggestion_run_status ?source_kind
 *   GET /vault/v1/system/edges               vault_system_edges        ?part_id
 *   GET /vault/v1/persons/:id/related-parts  vault_related_parts_for_mention ?limit
 *   GET /vault/v1/persons/:id                one person
 *   GET /vault/v1/persons/:id/appearances    entry_persons             ?limit
 *   GET /vault/v1/entries/written            entries written in a range ?from&to&limit
 *   GET /vault/v1/review-facts               parts, persons by id      ?part_ids&person_ids (csv)
 *
 * vault_system_edges attaches each endpoint's sealed values; this opens them back into the
 * candidate's plaintext fields (source_description and the rest), so the app's mapper runs its
 * crisis check over text it could not see before, and drops the sealed fields.
 */
import { type FieldCodec, openRows, type RowShape } from "./codec.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import { invalidRequest, VaultHttpError } from "./errors.ts";
import { parseLimit, VAULT_LIMITS } from "./limits.ts";
import type { PostgrestClient } from "./postgrest.ts";
import {
  APPEARANCE_SHAPE,
  APPEARANCES_SELECT,
  EDGE_ENDPOINT_SHAPE,
  ENTRIES_SELECT,
  ENTRY_SHAPE,
  FINDINGS_SELECT,
  FINDINGS_SHAPE,
  INSIGHT_SHAPE,
  INSIGHTS_CURSOR,
  LETTER_SHAPE,
  LETTERS_SELECT,
  PART_SHAPE,
  PARTS_SELECT,
  PERSON_APPEARANCE_SHAPE,
  PERSON_APPEARANCES_SELECT,
  PERSON_SHAPE,
  PERSONS_SELECT,
  REVIEW_PART_SHAPE,
  REVIEW_PARTS_SELECT,
  REVIEW_PERSON_SHAPE,
  REVIEW_PERSONS_SELECT,
  SUGGESTION_RUNS_SELECT,
  SUGGESTION_SHAPE,
  SUGGESTIONS_SELECT,
  VISIT_KINDS,
  VISIT_SHAPE,
} from "./queries.ts";
import { UUID } from "./write-bodies.ts";
import { EXPECTED_CALLER_HEADER } from "./writes.ts";

export interface ReadContext {
  readonly caller: { readonly sub: string; readonly token: string };
  readonly params: URLSearchParams;
  /** The uuid in the path, for the routes that take one; already validated and lowercased. */
  readonly id: string | null;
}

export type ReadAction = (ctx: ReadContext) => Promise<unknown>;

export interface ReadActions {
  readonly insights: ReadAction;
  readonly insight: ReadAction;
  readonly visits: ReadAction;
  readonly part: ReadAction;
  readonly appearances: ReadAction;
  readonly undoableMerge: ReadAction;
  readonly findings: ReadAction;
  readonly letters: ReadAction;
  readonly suggestions: ReadAction;
  readonly suggestionRuns: ReadAction;
  readonly systemEdges: ReadAction;
  readonly relatedParts: ReadAction;
  readonly person: ReadAction;
  readonly personAppearances: ReadAction;
  readonly entriesWrittenIn: ReadAction;
  readonly reviewFacts: ReadAction;
}

export const PROVENANCES = ["lived", "imported"] as const;
/** entries.source for an imported entry (apps/goodparts/src/data/entryProvenance.ts IMPORTED_ENTRY_SOURCE). */
const IMPORTED_SOURCE = "import";
/** journalImports.ts reads a run's open and confirmed suggestions. */
const SUGGESTION_STATUSES = "in.(open,confirmed)";
/** part_suggestion_run_status.source_kind values the app asks for (journalImports.ts). */
const RUN_SOURCE_KINDS = ["journal_export"] as const;

const PART_NAME_ROW: RowShape = { table: "parts", text: ["name"] };
const EDGE_SIDES = ["source", "target"] as const;
const EDGE_TEXT = ["name", "description", "summary"] as const;
const EDGE_LISTS = ["name_aliases", "beliefs", "triggers"] as const;

function singleParam(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  if (values.length > 1) throw invalidRequest();
  return values[0] ?? null;
}

function uuidParam(params: URLSearchParams, name: string): string | null {
  const value = singleParam(params, name);
  if (value === null) return null;
  if (!UUID.test(value)) throw invalidRequest();
  return value.toLowerCase();
}

/**
 * A comma-separated list of uuids, deduplicated and lowercased; absent or empty is none. More
 * than `VAULT_LIMITS.reviewIdsMax`, or any member that is not a uuid, is 400.
 */
function uuidListParam(params: URLSearchParams, name: string): string[] {
  const value = singleParam(params, name);
  if (value === null || value === "") return [];
  const ids = value.split(",");
  if (ids.length > VAULT_LIMITS.reviewIdsMax || !ids.every((id) => UUID.test(id))) throw invalidRequest();
  return [...new Set(ids.map((id) => id.toLowerCase()))];
}

/** A full ISO 8601 instant with an offset, as the feed's written-in ranges carry them (journalEntryFeed.ts). */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

function instantParam(params: URLSearchParams, name: string): string {
  const value = singleParam(params, name);
  if (value === null || !ISO_INSTANT.test(value) || Number.isNaN(Date.parse(value))) throw invalidRequest();
  return value;
}

function arrayOr502(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new VaultHttpError(502, "upstream_rejected");
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createReadActions(postgrest: PostgrestClient, codec: FieldCodec): ReadActions {
  type Caller = ReadContext["caller"];

  function rpc(caller: Caller, fn: string, args: Record<string, unknown>): Promise<unknown> {
    return postgrest.rpc(caller.token, fn, args, { [EXPECTED_CALLER_HEADER]: caller.sub });
  }

  const insights: ReadAction = async ({ caller, params }) => {
    const limit = parseLimit(singleParam(params, "limit"));
    const rawCursor = singleParam(params, "cursor");
    const cursor = rawCursor === null ? null : decodeCursor("created", rawCursor);
    // One extra row says whether there is a next page, as the PostgREST lists do.
    const rows = arrayOr502(
      await rpc(caller, "vault_insights", {
        p_limit: limit + 1,
        p_before_created_at: cursor?.c ?? null,
        p_before_id: cursor?.i ?? null,
      }),
    );
    const page = rows.slice(0, limit);
    let nextCursor: string | null = null;
    if (rows.length > limit) {
      const last = page[page.length - 1];
      const key = isObject(last) ? INSIGHTS_CURSOR.keyOf(last) : null;
      if (key === null) throw new VaultHttpError(502, "upstream_rejected");
      nextCursor = encodeCursor("created", key);
    }
    return { items: await openRows(codec, INSIGHT_SHAPE, caller.sub, page), next_cursor: nextCursor };
  };

  const insight: ReadAction = async ({ caller, id }) => {
    const row = await rpc(caller, "vault_insight", { p_id: id });
    if (row === null) throw new VaultHttpError(404, "not_found");
    if (!isObject(row)) throw new VaultHttpError(502, "upstream_rejected");
    return { insight: await openRows(codec, INSIGHT_SHAPE, caller.sub, row) };
  };

  const visits: ReadAction = async ({ caller, params }) => {
    const limit = parseLimit(singleParam(params, "limit"));
    const partId = uuidParam(params, "part_id");
    const kind = singleParam(params, "kind");
    if (kind !== null && !(VISIT_KINDS as readonly string[]).includes(kind)) throw invalidRequest();
    const rows = arrayOr502(await rpc(caller, "vault_list_visits", { p_part_id: partId, p_limit: limit, p_kind: kind }));
    // No cursor; one page of up to `limit` (the RPC itself caps at 200).
    return { items: await openRows(codec, VISIT_SHAPE, caller.sub, rows), next_cursor: null };
  };

  const part: ReadAction = async ({ caller, id }) => {
    const rows = await postgrest.select(caller.token, "parts", [
      ["select", PARTS_SELECT],
      ["id", `eq.${id}`],
      ["user_id", `eq.${caller.sub}`],
      ["limit", "1"],
    ]);
    if (rows.length === 0) throw new VaultHttpError(404, "not_found");
    return { part: await openRows(codec, PART_SHAPE, caller.sub, rows[0]) };
  };

  const appearances: ReadAction = async ({ caller, params, id }) => {
    const limit = parseLimit(singleParam(params, "limit"));
    const provenance = singleParam(params, "provenance") ?? "lived";
    if (!(PROVENANCES as readonly string[]).includes(provenance)) throw invalidRequest();
    // Lived takes newest by their own created_at; imports by the entry's occurred_at, undated last
    // (journalLibrary.ts readAppearances; `entries!inner` so the source filter narrows the links).
    const ordered: Array<[string, string]> =
      provenance === "lived"
        ? [
            ["entries.source", `neq.${IMPORTED_SOURCE}`],
            ["order", "created_at.desc.nullslast"],
          ]
        : [
            ["entries.source", `eq.${IMPORTED_SOURCE}`],
            ["order", "entries(occurred_at).desc.nullslast"],
          ];
    const rows = await postgrest.select(caller.token, "entry_parts", [
      ["select", APPEARANCES_SELECT],
      ["part_id", `eq.${id}`],
      ["user_id", `eq.${caller.sub}`],
      ...ordered,
      ["limit", String(limit)],
    ]);
    return { items: await openRows(codec, APPEARANCE_SHAPE, caller.sub, rows), next_cursor: null };
  };

  const undoableMerge: ReadAction = async ({ caller, id }) => {
    const row = await rpc(caller, "vault_undoable_merge", { p_primary_part_id: id });
    if (row === null) return { merge: null };
    if (!isObject(row)) throw new VaultHttpError(502, "upstream_rejected");
    // The snapshot's secondary was sealed as a parts row: its name opens under parts.name.
    const opened = (await openRows(
      codec,
      PART_NAME_ROW,
      caller.sub,
      { name: row.secondary_name ?? null, name_enc: row.secondary_name_enc, key_version: row.key_version },
    )) as { name?: unknown };
    return { merge: { merge_id: row.merge_id, merged_at: row.merged_at, secondary_name: opened.name ?? null } };
  };

  const findings: ReadAction = async ({ caller, id }) => {
    const rows = await postgrest.select(caller.token, "entries", [
      ["select", FINDINGS_SELECT],
      ["id", `eq.${id}`],
      ["user_id", `eq.${caller.sub}`],
      ["limit", "1"],
    ]);
    if (rows.length === 0) throw new VaultHttpError(404, "not_found");
    // The insights citing the entry come from an owner-scoped definer read (GOO-1165): the
    // insight_entries(insights(...)) embed hides a sealed-only insight behind insights_select_own.
    // Attached in the embed's shape, so the app's entryFindingsMapper reads it as before.
    const refs = arrayOr502(await rpc(caller, "vault_entry_insight_refs", { p_entry_id: id }));
    const insight_entries = refs.map((ref) => {
      if (!isObject(ref) || typeof ref.id !== "string") throw new VaultHttpError(502, "upstream_rejected");
      return { insights: { id: ref.id, expires_at: ref.expires_at ?? null } };
    });
    const entry = (await openRows(codec, FINDINGS_SHAPE, caller.sub, rows[0])) as Record<string, unknown>;
    return { entry: { ...entry, insight_entries } };
  };

  const letters: ReadAction = async ({ caller, params }) => {
    const limit = parseLimit(singleParam(params, "limit"));
    const partId = uuidParam(params, "part_id");
    const personId = uuidParam(params, "person_id");
    // Exactly one addressee column, as journalLetters.ts asks by part or by person.
    if ((partId === null) === (personId === null)) throw invalidRequest();
    const rows = await postgrest.select(caller.token, "entries", [
      ["select", LETTERS_SELECT],
      partId !== null ? ["letter_part_id", `eq.${partId}`] : ["letter_person_id", `eq.${personId}`],
      ["user_id", `eq.${caller.sub}`],
      ["order", "created_at.desc"],
      ["limit", String(limit)],
    ]);
    return { items: await openRows(codec, LETTER_SHAPE, caller.sub, rows), next_cursor: null };
  };

  const suggestions: ReadAction = async ({ caller, params }) => {
    const runId = uuidParam(params, "run_id");
    if (runId === null) throw invalidRequest();
    const rows = await postgrest.select(caller.token, "part_suggestions", [
      ["select", SUGGESTIONS_SELECT],
      ["run_id", `eq.${runId}`],
      ["user_id", `eq.${caller.sub}`],
      ["status", SUGGESTION_STATUSES],
      ["order", "confidence.desc"],
    ]);
    return { items: await openRows(codec, SUGGESTION_SHAPE, caller.sub, rows), next_cursor: null };
  };

  const suggestionRuns: ReadAction = async ({ caller, params }) => {
    const sourceKind = singleParam(params, "source_kind");
    if (sourceKind === null || !(RUN_SOURCE_KINDS as readonly string[]).includes(sourceKind)) throw invalidRequest();
    const rows = await postgrest.select(caller.token, "part_suggestion_run_status", [
      ["select", SUGGESTION_RUNS_SELECT],
      ["source_kind", `eq.${sourceKind}`],
      ["user_id", `eq.${caller.sub}`],
      ["order", "created_at.desc"],
    ]);
    return { items: rows, next_cursor: null };
  };

  /** One endpoint's plaintext fields filled from its opened sealed values; the sealed fields gone. */
  async function openEndpoint(caller: Caller, candidate: Record<string, unknown>, side: "source" | "target") {
    const sealed = candidate[`${side}_sealed`];
    const out: Record<string, unknown> = { ...candidate };
    delete out[`${side}_sealed`];
    if (!isObject(sealed)) return out;
    const row: Record<string, unknown> = { key_version: sealed.key_version };
    for (const column of [...EDGE_TEXT, ...EDGE_LISTS]) {
      row[column] = candidate[`${side}_${column}`] ?? null;
      row[`${column}_enc`] = sealed[`${column}_enc`];
    }
    const opened = (await openRows(codec, EDGE_ENDPOINT_SHAPE, caller.sub, row)) as Record<string, unknown>;
    for (const column of [...EDGE_TEXT, ...EDGE_LISTS]) out[`${side}_${column}`] = opened[column] ?? null;
    return out;
  }

  const systemEdges: ReadAction = async ({ caller, params }) => {
    const partId = uuidParam(params, "part_id");
    const rows = arrayOr502(await rpc(caller, "vault_system_edges", { p_part_id: partId }));
    const items: unknown[] = [];
    for (const row of rows) {
      if (!isObject(row)) throw new VaultHttpError(502, "upstream_rejected");
      let candidate = row;
      for (const side of EDGE_SIDES) candidate = await openEndpoint(caller, candidate, side);
      items.push(candidate);
    }
    return { items, next_cursor: null };
  };

  const person: ReadAction = async ({ caller, id }) => {
    const rows = await postgrest.select(caller.token, "persons", [
      ["select", PERSONS_SELECT],
      ["id", `eq.${id}`],
      ["user_id", `eq.${caller.sub}`],
      ["limit", "1"],
    ]);
    if (rows.length === 0) throw new VaultHttpError(404, "not_found");
    return { person: await openRows(codec, PERSON_SHAPE, caller.sub, rows[0]) };
  };

  const personAppearances: ReadAction = async ({ caller, params, id }) => {
    const limit = parseLimit(singleParam(params, "limit"));
    const rows = await postgrest.select(caller.token, "entry_persons", [
      ["select", PERSON_APPEARANCES_SELECT],
      ["person_id", `eq.${id}`],
      ["user_id", `eq.${caller.sub}`],
      ["order", "created_at.desc.nullslast"],
      ["limit", String(limit)],
    ]);
    return { items: await openRows(codec, PERSON_APPEARANCE_SHAPE, caller.sub, rows), next_cursor: null };
  };

  /**
   * Lived takes by created_at and imports by occurred_at, in [from, to). The definition lives here
   * since GOO-1034 PR4 removed the app's own (journalEntryFeed.ts writtenInFilter).
   */
  const entriesWrittenIn: ReadAction = async ({ caller, params }) => {
    const limit = parseLimit(singleParam(params, "limit"));
    const from = JSON.stringify(instantParam(params, "from"));
    const to = JSON.stringify(instantParam(params, "to"));
    const rows = await postgrest.select(caller.token, "entries", [
      ["select", ENTRIES_SELECT],
      ["user_id", `eq.${caller.sub}`],
      ["or", `(and(source.eq.take,created_at.gte.${from},created_at.lt.${to}),and(source.eq.import,occurred_at.gte.${from},occurred_at.lt.${to}))`],
      ["status", "eq.enriched"],
      ["order", "created_at.desc"],
      ["limit", String(limit)],
    ]);
    return { items: await openRows(codec, ENTRY_SHAPE, caller.sub, rows), next_cursor: null };
  };

  const relatedParts: ReadAction = async ({ caller, params, id }) => {
    const limit = parseLimit(singleParam(params, "limit"));
    const rows = arrayOr502(await rpc(caller, "vault_related_parts_for_mention", { p_person_id: id, p_limit: limit }));
    return { items: await openRows(codec, PART_NAME_ROW, caller.sub, rows), next_cursor: null };
  };

  /**
   * The facts the review after a single-entry delete is decided from (entryDeleteReviewReads.ts,
   * GOO-1041): each named part's name, whether it has a description and who set it, and each named
   * person's name, aliases, kind and who set its relationship. Scoped to the caller, so another
   * account's id is simply not in the answer. The description is opened only to say whether there
   * is one, and never returned. Link counts, verdicts and suggestions hold no content and stay
   * the app's own reads.
   */
  const reviewFacts: ReadAction = async ({ caller, params }) => {
    const partIds = uuidListParam(params, "part_ids");
    const personIds = uuidListParam(params, "person_ids");
    const byIds = (select: string, ids: readonly string[]): Array<[string, string]> => [
      ["select", select],
      ["id", `in.(${ids.join(",")})`],
      ["user_id", `eq.${caller.sub}`],
      ["order", "id"],
    ];
    const [partRows, personRows] = await Promise.all([
      partIds.length === 0 ? [] : postgrest.select(caller.token, "parts", byIds(REVIEW_PARTS_SELECT, partIds)),
      personIds.length === 0 ? [] : postgrest.select(caller.token, "persons", byIds(REVIEW_PERSONS_SELECT, personIds)),
    ]);
    const parts = await openRows(codec, REVIEW_PART_SHAPE, caller.sub, partRows);
    const persons = await openRows(codec, REVIEW_PERSON_SHAPE, caller.sub, personRows);
    return {
      parts: parts.map((row) => {
        const { description, ...rest } = row as Record<string, unknown>;
        return { ...rest, has_description: typeof description === "string" && description.trim() !== "" };
      }),
      persons,
    };
  };

  return {
    insights,
    insight,
    visits,
    part,
    appearances,
    undoableMerge,
    findings,
    letters,
    suggestions,
    suggestionRuns,
    systemEdges,
    relatedParts,
    person,
    personAppearances,
    entriesWrittenIn,
    reviewFacts,
  };
}
