import type { PromptEchoes } from "../names/echo.ts";
import type { ContentEpoch } from "./entry-alive-fence.ts";

/** Shared state threaded through the pipeline stages for one entry. */
export interface StageContext {
  entryId: string;
  userId: string;
  /**
   * The job generation this run claimed, when there is one (GOO-659).
   *
   * Stages that write to `entries` must condition those writes on it. The status patches
   * processEntry issues were generation-guarded, but a stage's own output -- the cleaned
   * transcript, the summary and title -- was not, so a run whose generation had been
   * superseded could still commit its analysis after the replacement started, leaving the
   * entry's final content decided by completion order.
   *
   * Absent for POST_ENRICHMENT_STAGES, which run after the job is done and never claimed
   * one; those stages fall back to the unguarded write.
   */
  attempt?: number;
  /**
   * POST_ENRICHMENT_STAGES only: the job generation the post-enrichment message was queued for,
   * when it carries one. processPostEnrichment already skips a superseded delivery before any
   * stage starts; a stage whose write must not outlive a reanalysis that starts DURING its model
   * call (reflect-entry, GOO-763) fences the write on this as well. Absent for legacy messages.
   */
  deliveryGeneration?: number;
  /**
   * The entry's import class, entry_imports.source_kind, read by getEntry's one join (GOO-785).
   * Null or absent for a take. For a suggest-only class (part-suggestions/types.ts) analyze skips
   * its part write and post-enrichment runs suggest-parts; every other class is unaffected.
   */
  importSourceKind?: string | null;
  /**
   * GOO-1040: the account's content epoch, read when the run started and before any stage read the
   * journal. Every write that derives text from more than its own entry re-reads it under the
   * account lock and throws ContentEpochMovedError when a delete moved it (entry-alive-fence.ts).
   * Absent only for callers that predate it (unit doubles, the admin backfill): no fence then.
   */
  contentEpoch?: ContentEpoch;
  /**
   * GOO-1040: a resynthesis run, which has no triggering entry to fence on. `entryId` then names
   * the newest surviving take the memory synthesis reads as its latest entry (or is empty), and
   * every write fences on the account lock and `contentEpoch` alone (stageWriteFence).
   */
  accountScoped?: boolean;
  transcript: string;
  cleanedTranscript: string | null;
  analysis?: AnalysisResult;
  /**
   * The names analyze's prompt could show, read before its prompt reads (GOO-1139, echo.ts).
   * detect-persons shows `analysis.parts` names, opened by analyze, so its echo check needs the
   * rows analyze read: a part deleted between the two stages is in neither of its own loads.
   */
  promptEchoes?: PromptEchoes;
  /**
   * This entry's embedding, set by `embedStage` for the stages that run after it.
   * Absent when embedding failed or the transcript was empty — every consumer must
   * treat that as "no similarity available" and fall back, never as an error.
   */
  embedding?: number[];
}

export interface Stage {
  /** Value written to pipeline_jobs.stage while this stage runs. */
  name: string;
  run(ctx: StageContext): Promise<void>;
}

export interface DetectedPart {
  name: string;
  /**
   * The user's own words for this part, when they named it themselves (GOO-928). Absent when
   * they did not. Checked against `name` in analyze's upsertParts: a model that answers with
   * an existing roster name the label does not match has merged two parts the user told
   * apart, and the label wins.
   */
  userLabel?: string;
  roleCategory: "PROTECTOR" | "EXILE" | "FIREFIGHTER" | "MANAGER" | "UNKNOWN";
  description?: string;
  quote?: string;
  sentiment?: number;
  /**
   * How the user was relating to this part in this entry — not which part it is, but
   * whether they spoke AS it or ABOUT it. Null when the entry did not show one.
   *
   * Roughly ordered (blended at one end, compassionate at the other) and deliberately a
   * label rather than a 1-5 number, so no mean can be taken of it without someone
   * choosing a mapping on purpose. GOO-377.
   */
  stance: "blended" | "critical" | "observing" | "curious" | "compassionate" | null;
}

export interface AnalysisResult {
  title: string | null;
  /** score: 1 (very low) to 10 (very good), or null when the model gave none on that scale (GOO-930). */
  mood: { primary: string; score: number | null };
  themes: string[];
  summary: string;
  parts: DetectedPart[];
  /** Set by the deterministic crisis classifier, not supplied by the model. */
  crisisDetected?: boolean;
}

const VALID_ROLES = new Set(["PROTECTOR", "EXILE", "FIREFIGHTER", "MANAGER", "UNKNOWN"]);

export function coerceRole(value: unknown): DetectedPart["roleCategory"] {
  const v = String(value ?? "").toUpperCase();
  return (VALID_ROLES.has(v) ? v : "UNKNOWN") as DetectedPart["roleCategory"];
}

/**
 * The stance vocabulary (GOO-377). Lower-case everywhere, exactly these five.
 *
 * THIS IS THE ENFORCEMENT COPY. The vocabulary exists at four sites, which is a known
 * hazard rather than an oversight — it crosses a process boundary (worker → db) and a
 * network one (db → client):
 *
 *   here                                       VALID_STANCES + coerceStance — the enforcement
 *   supabase/migrations/20260813000002_…sql     the entry_parts_stance_known CHECK — the backstop
 *   ./analyze.ts                                STANCE_GUIDE in the prompt — only a request
 *   goodparts client                            per-appearance rendering — degrades structurally
 *
 * A fifth copy lags on purpose: worker/evals/analyze.prompt.js mirrors the SYSTEM constant
 * for the model-comparison rig (CLAUDE.md requires editing both together). It carries the
 * stance additions, but predates other worker prompt changes — GOO-432 tracks that.
 *
 * One collision worth knowing before you grep: "blended" is ALSO a part-to-part relationship
 * type in ./map-relationships.ts, written to a different table on a different axis. A search
 * for it returns both vocabularies, and they are unrelated — one is how the user relates to a
 * part, the other is how two parts relate to each other.
 *
 * Every detected part passes through coerceStance before any write, so the CHECK should
 * never fire in normal operation; it is there for a write that bypassed this function. The
 * prompt cannot enforce anything at all — a model returning "detached" is an ordinary
 * event, not an error, and it lands here as null.
 */
const VALID_STANCES = new Set(["blended", "critical", "observing", "curious", "compassionate"]);

/**
 * Mirrors `coerceRole` in shape, and differs from it in exactly one way that matters:
 * an unrecognised value becomes NULL, never a default.
 *
 * coerceRole has UNKNOWN to fall back on — a real not-yet-classified sentinel, and every
 * part genuinely has SOME functional role even before we can name it. Stance has no such
 * sentinel, because there is no unknown-but-present way of relating: either the entry
 * showed how the user was meeting the part or it did not. Coercing an unrecognised label
 * to, say, "observing" would be inventing a claim about somebody's inner life from a
 * parsing failure. Null is the honest answer and the client renders nothing for it.
 *
 * The `typeof` guard is the second, smaller divergence, and it is not pedantry: coerceRole's
 * `String(value ?? "")` accepts a one-element array, because `String(["curious"])` is
 * `"curious"`. A hedging model returning `"stance": ["curious"]` is exactly that shape, and
 * unwrapping it would be reading a stance out of a structure we never asked for. Only a
 * string is a stance.
 */
export function coerceStance(value: unknown): DetectedPart["stance"] {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return (VALID_STANCES.has(v) ? v : null) as DetectedPart["stance"];
}

/**
 * The source analyze stamps on its user-label disambiguate prompts (GOO-928). These three tags
 * are prompts.source's CHECK set (GOO-1031 PR2): the column readers filter on, written beside
 * payload.source, which stays until step 15 drops the plaintext payload.
 */
export const ANALYZE_USER_LABEL_SOURCE = "analyze_user_label";

/**
 * The payload source reconcile_person stamps on the person disambiguate prompt it queues when it
 * records a relationship-only mention apart from a person named by a different relationship
 * (GOO-938, 20261002000017).
 */
export const RELATIONSHIP_GUARD_SOURCE = "relationship_guard";

/** The source suggest-prompts stamps on its quote-back follow-up prompt. */
export const QUOTE_BACK_SOURCE = "quote_back";
