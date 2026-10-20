import type { DetectedPart } from "../stages/types.ts";

/**
 * Part suggestions (GOO-785, decision 020): the pure half. Nothing in this directory touches the
 * database or the model, so GOO-713's therapy source can reuse it with its own framing.
 */

/**
 * The import classes whose parts are SUGGESTED instead of written (decision 020, amending 017 §4).
 *
 * For these, analyze skips its part write and post-enrichment runs the suggest-parts stage; every
 * other class (chatgpt, text, file) keeps auto-creating parts. The database's source_kind checks
 * already admit 'therapy_session', so GOO-713 joins by adding it here and to
 * entry_imports_source_kind_known.
 *
 * The spelling has to be the same in all three places. The stage copies entry_imports.source_kind
 * into part_suggestion_runs and part_suggestions, whose checks admit only 'journal_export' and
 * 'therapy_session'. 017's build notes and import_journal_export_test.sql call the future class
 * 'therapy_transcript'. If it lands under that name, both part_suggestions source_kind checks
 * change with it. Otherwise every settle insert for it fails the check.
 */
export const SUGGEST_ONLY_SOURCE_KINDS = ["journal_export"] as const;
export type SuggestOnlySourceKind = (typeof SUGGEST_ONLY_SOURCE_KINDS)[number];

export function isSuggestOnlySource(kind: string | null | undefined): kind is SuggestOnlySourceKind {
  return typeof kind === "string" && (SUGGEST_ONLY_SOURCE_KINDS as readonly string[]).includes(kind);
}

/** part_suggestion_runs.extractor_version: which prompt produced a run. Bump when the prompt changes. */
export const EXTRACTOR_VERSION = "suggest-parts-v1";

/**
 * Owner decision 6 (confidence, per-entry cap) and the column checks in 20260930000002. The
 * database checks are the backstop; these are what the worker actually enforces.
 */
export const SUGGESTION_LIMITS = {
  minConfidence: 0.6,
  maxPerEntry: 5,
  maxListItems: 8,
  maxItemChars: 200,
  maxNameChars: 60,
  maxDescriptionChars: 500,
  maxQuoteChars: 300,
  /** A batch holds at most 50 entries, so every entry that named a part fits. */
  maxEvidence: 50,
} as const;

export type SuggestionRole = DetectedPart["roleCategory"];

/** One candidate part from one entry, after normalisation. */
export interface PartSuggestionDraft {
  name: string;
  /**
   * The model's whole name, when `name` is its cut to maxNameChars: the echo check reads it, since
   * a cut copy of an opened name matches no form of it (GOO-1146).
   */
  modelName?: string;
  canonicalName: string;
  roleCategory: SuggestionRole;
  description: string | null;
  triggers: string[];
  beliefs: string[];
  quote: string | null;
  confidence: number;
}

export type SuggestionParseResult =
  | { kind: "ok"; drafts: PartSuggestionDraft[] }
  /** The model answered readably and found no part worth suggesting. */
  | { kind: "empty" }
  /** Nothing usable came back: zero suggestion rows, zero parts rows. */
  | { kind: "unparseable"; reason: "no_json" | "not_object" | "no_suggestions_array" };

/**
 * part_suggestion_run_entries.outcome. `unparseable` means an answer came back and could not be
 * read. `failed` means the text was never read: the model call failed, or the stage's own write
 * did. `failed` is the one outcome a later delivery of the entry may replace.
 */
export type SuggestionOutcome = "suggested" | "empty" | "unparseable" | "crisis" | "skipped" | "failed";

/** parts_triggers_bounded and parts_beliefs_bounded (20260930000002): the part's own lists. */
export const PART_LIST_CAP = 16;

export interface SuggestionEvidence {
  entryId: string;
  quote: string | null;
}

/** A part_suggestions row's content, merged across every entry of the batch that named it. */
export interface StoredSuggestion {
  name: string;
  canonicalName: string;
  roleCategory: SuggestionRole;
  description: string | null;
  triggers: string[];
  beliefs: string[];
  evidence: SuggestionEvidence[];
  confidence: number;
  existingPartId: string | null;
}

/** One of the user's parts, for matching a suggestion to it by canonical name or alias. */
export interface KnownPart {
  id: string;
  canonicalName: string;
  aliases: string[];
}
