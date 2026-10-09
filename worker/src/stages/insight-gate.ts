import { createHash } from "node:crypto";

/**
 * The evidence gate for insights (GOO-1005, PR 1 of GOO-1004).
 *
 * An insight is a pattern ACROSS entries. Before this gate the synthesize stage stored whatever the
 * model returned, so a card could rest on one entry, or on none. The prompt now states the bar, but
 * the prompt is advisory: only `passesEvidenceGate` decides what is stored, and it reads the cited
 * entries' dates from public.entries rather than trusting anything the model said about them.
 *
 * Pure on purpose: no database, no clock. The stage fetches the cited rows and hands them in.
 *
 * Every number lives in INSIGHT_GATE. The eval mirrors it (evals/synthesize.prompt.js, held equal
 * by stage-eval-prompt-sync.test.ts) and the SQL backstop's literals are pinned to `backstop` by a
 * sync test, so a change here cannot leave either behind silently.
 */
export const INSIGHT_GATE = {
  /** minEntries = clamp(ceil(entriesPct × N), floor, cap), N = the user's enriched takes. */
  entriesPct: 0.05,
  minEntriesFloor: 3,
  /** The model can only cite what is in the prompt pool (pool.maxPool), so the bar must stay reachable. */
  minEntriesCap: 6,
  minDistinctDays: 3,
  /** Days from the earliest cited day to the latest; see passesEvidenceGate. */
  minSpanDays: 7,
  /** No single UTC day may supply more than this share of an insight's citations. */
  maxShareOneDay: 0.5,
  /**
   * The database backstop (migration A's data step, its AFTER DELETE trigger on insight_entries,
   * and its commit-time AFTER INSERT check on insights) expires an insight below THIS floor. The
   * insert check exists for the deploy window: the migration applies on merge, before this gated
   * worker is redeployed, and the old worker keeps inserting ungated insights until then; keep-on-
   * fail would otherwise keep those. Deliberately looser than the per-insight gate: it is a safety
   * net for ungated writes and for rows losing evidence after they were written (an entry deleted,
   * a cascade), and it must never expire an insight the worker gate accepted. The worker counts days in UTC today;
   * if the day key later moves to the user's local date, a looser SQL floor still cannot disagree
   * with it, where a SQL copy of the full gate could.
   */
  backstop: { minEntries: 3, minDistinctDays: 2 },
  /** The prompt pool the model may cite from. Takes only; imports are neither counted nor citable. */
  pool: {
    /** The newest takes after LATEST. */
    newestTakes: 6,
    /** One take per active day over this many days, newest day first... */
    perDayDays: 90,
    /** ...up to this many days. */
    perDayMax: 10,
    /** Entries retrieved by meaning... */
    similarMax: 8,
    /** ...each written at least this many days before LATEST... */
    similarMinAgeDays: 7,
    /** ...within this cosine distance of it. */
    similarMaxDistance: 0.6,
    /** Every entry the prompt numbers, LATEST included, after dedupe. */
    maxPool: 24,
  },
  /** The most insights one run may store. */
  maxInsights: 4,
} as const;

export interface GateThresholds {
  minEntries: number;
  minDistinctDays: number;
  minSpanDays: number;
  maxShareOneDay: number;
}

export type GateReason = "too_few_entries" | "too_few_days" | "span_too_short" | "burst_dominated";

/** A cited entry, verified against public.entries; `day` is the UTC date "YYYY-MM-DD". */
export interface CitedEntry {
  id: string;
  day: string;
}

export interface GateResult {
  ok: boolean;
  reasons: GateReason[];
}

/**
 * ceil(pct × n) for a take count, a missing, negative or non-finite count being 0. Rounded before
 * the ceiling so float noise (0.05 × 60 is 3 exactly, but other pcts may not be) can never push an
 * exact multiple up a step.
 */
function ceilShare(pct: number, n: number): number {
  const takes = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  return Math.ceil(Number((pct * takes).toFixed(9)));
}

/** The bars for a user with `n` enriched takes. A missing, negative or non-finite count gets the floor. */
export function gateThresholds(n: number): GateThresholds {
  const scaled = ceilShare(INSIGHT_GATE.entriesPct, n);
  return {
    minEntries: Math.min(INSIGHT_GATE.minEntriesCap, Math.max(INSIGHT_GATE.minEntriesFloor, scaled)),
    minDistinctDays: INSIGHT_GATE.minDistinctDays,
    minSpanDays: INSIGHT_GATE.minSpanDays,
    maxShareOneDay: INSIGHT_GATE.maxShareOneDay,
  };
}

const DAY_MS = 86_400_000;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Days since the epoch for a real "YYYY-MM-DD" date, or null (a malformed or impossible date). */
function dayNumber(day: string): number | null {
  const match = DAY_PATTERN.exec(day);
  if (!match) return null;
  const [, y, m, d] = match;
  const ms = Date.UTC(Number(y), Number(m) - 1, Number(d));
  // Date.UTC rolls "02-30" into March; a round trip that changes the text was not a real date.
  if (new Date(ms).toISOString().slice(0, 10) !== day) return null;
  return ms / DAY_MS;
}

/**
 * Whether these citations are enough evidence for a cross-entry insight.
 *
 * Ids are deduped first (the first row for an id wins), and a row whose day is not a real date is
 * ignored, so padding a list with repeats or junk cannot buy a pass.
 *
 * Span is the whole number of days from the earliest cited day to the latest, so Sep 1 and Sep 8
 * are 7 days apart and pass a 7-day bar, and Sep 1 and Sep 7 are 6 and fail. It also means the
 * oldest citation is at least a week older than the newest: an insight cannot rest on one week.
 *
 * The burst share is the largest number of citations on one day over the total: exactly half
 * passes, anything more fails.
 */
export function passesEvidenceGate(cited: ReadonlyArray<CitedEntry>, t: GateThresholds): GateResult {
  const dayById = new Map<string, number>();
  for (const row of cited) {
    if (dayById.has(row.id)) continue;
    const day = dayNumber(row.day);
    if (day !== null) dayById.set(row.id, day);
  }
  const days = [...dayById.values()];
  const perDay = new Map<number, number>();
  for (const day of days) perDay.set(day, (perDay.get(day) ?? 0) + 1);

  const total = days.length;
  const span = total > 0 ? Math.max(...days) - Math.min(...days) : 0;
  const largestDay = Math.max(0, ...perDay.values());

  const reasons: GateReason[] = [];
  if (total < t.minEntries) reasons.push("too_few_entries");
  if (perDay.size < t.minDistinctDays) reasons.push("too_few_days");
  if (span < t.minSpanDays) reasons.push("span_too_short");
  if (total > 0 && largestDay / total > t.maxShareOneDay) reasons.push("burst_dominated");
  return { ok: reasons.length === 0, reasons };
}

/**
 * GOO-1006 (PR 2 of GOO-1004): synthesis runs on a cadence, not on every upload.
 *
 * Kept apart from INSIGHT_GATE on purpose: the eval mirrors INSIGHT_GATE by value
 * (evals/insight-gate.js, held equal by stage-eval-prompt-sync.test.ts) and the eval has no use
 * for when a run happens.
 *
 * "New takes" is the larger of N minus synthesized_take_count (the N the last run read before its
 * model call) and the enriched takes created after synthesized_at; see newTakesSince.
 */
export const SYNTHESIS_CADENCE = {
  /**
   * Cold start: no synthesis until the account has this much history. Span as in passesEvidenceGate.
   * The app's Insights tab shows progress toward it from a generated copy
   * (apps/goodparts/src/data/insight-eligibility.ts): run node scripts/generate-app-contracts.mjs
   * after changing it (GOO-1007).
   */
  eligibility: { minTakes: 6, minDistinctDays: 3, minSpanDays: 7 },
  /** Hours from synthesized_at before a normal run (the null and expired overrides skip it). */
  minHoursBetween: 24,
  /** After the 24h floor, a run needs max(newTakesFloor, ceil(newTakesPct × N)) new takes... */
  newTakesPct: 0.05,
  newTakesFloor: 3,
  /** ...or this many days since the last run and at least minNewTakes new take. */
  staleDays: 7,
  /** Every path to a run, the overrides included, needs at least this many new takes. */
  minNewTakes: 1,
} as const;

/** One read of the account, taken before any other query in the stage (synthesize-memory loadSynthesisStats). */
export interface SynthesisStats {
  /** N: enriched takes. Imports are not counted. */
  takeCount: number;
  /** Distinct UTC days among those takes. */
  distinctDays: number;
  /** First and last UTC day, "YYYY-MM-DD", or null with no takes. */
  firstDay: string | null;
  lastDay: string | null;
  /** Insights with expires_at null or in the future. */
  activeInsights: number;
  /** memory.synthesized_at: when the last recorded run read its stats (its readAt). */
  synthesizedAt: Date | null;
  /** memory.synthesized_take_count: N as that run read it. */
  synthesizedTakeCount: number | null;
  /** Enriched takes created after memory.synthesized_at; 0 when it is null. */
  takesCreatedSince: number;
  /** The newest expires_at already past, over all the user's insights: when an insight last expired. */
  lastExpiredAt: Date | null;
  /**
   * The database clock when this row was read, as ISO-8601 UTC text with microseconds, or null if
   * unknown. Text, not a Date: a JS Date keeps milliseconds, and created_at and synthesized_at
   * compare at microseconds. Not a cadence input: the stamp records it as synthesized_at, and
   * compares it with the stored one so a run that commits late cannot undo a run that read later.
   */
  readAt: string | null;
  /**
   * GOO-1040: memory.stale_since, set by delete_entry when it cleared the memory an entry may have
   * fed, and by cancel_entry_delete (text kept) when a run may have left the reinstated entry out.
   * Absent or null when nothing was stamped. Synthesis is due while it is later than
   * synthesizedAt (or synthesizedAt is null), with no new-take requirement.
   */
  staleSince?: Date | null;
}

export type CadenceOutcome = "due" | "skipped_ineligible" | "skipped_cadence";

export type CadenceReason =
  | "cold_start"
  | "no_new_takes"
  | "first_run"
  | "content_removed"
  | "insights_expired"
  | "too_soon"
  | "new_takes"
  | "stale"
  | "too_few_new_takes";

export interface CadenceDecision {
  outcome: CadenceOutcome;
  reason: CadenceReason;
  newTakes: number;
  /** max(3, ceil(5% of N)): the new takes a normal run needs. */
  threshold: number;
  /** Hours since synthesized_at, or null when it is null. */
  hoursSince: number | null;
}

const HOUR_MS = 3_600_000;

/** Whole UTC days from the first take's day to the last, or null without two real days. */
function spanDays(stats: SynthesisStats): number | null {
  if (stats.firstDay === null || stats.lastDay === null) return null;
  const first = dayNumber(stats.firstDay);
  const last = dayNumber(stats.lastDay);
  return first === null || last === null ? null : last - first;
}

const wholeCount = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

/**
 * Takes the last run did not see: the larger of two lower bounds, each blind where the other sees.
 *  - N now minus N as the last run read it (clamped at 0). Catches a take uploaded before the run
 *    but enriched after it (an entry has no enriched_at). Blind to deletions: deleting k takes
 *    lowers N and hides k new ones.
 *  - Enriched takes created after synthesized_at. A deletion cannot hide these, so a cited take
 *    deleted (which expires the insight it supported) and one uploaded still makes a new take,
 *    and the insights_expired override and the 7-day path fire on that upload, not one later.
 *    Blind to the late-enriched take above. created_at, not occurred_at, which can be backdated.
 * Neither overcounts: synthesized_at is the instant the last run read its stats, so a take created
 * after it was not in that read, and one created during its model call still counts here when a
 * deletion in the same window cancels the N difference. No stored count means every take is new.
 */
export function newTakesSince(stats: SynthesisStats): number {
  const sinceCount = Math.max(0, wholeCount(stats.takeCount) - (stats.synthesizedTakeCount ?? 0));
  return Math.max(sinceCount, wholeCount(stats.takesCreatedSince));
}

/** max(newTakesFloor, ceil(newTakesPct × N)), with the same float-safe ceiling as the evidence gate. */
export function newTakesThreshold(n: number): number {
  return Math.max(SYNTHESIS_CADENCE.newTakesFloor, ceilShare(SYNTHESIS_CADENCE.newTakesPct, n));
}

/** Cold start: at least 6 enriched takes, on at least 3 UTC days, spanning at least 7 days. */
export function isEligible(stats: SynthesisStats): boolean {
  const { minTakes, minDistinctDays, minSpanDays } = SYNTHESIS_CADENCE.eligibility;
  const span = spanDays(stats);
  return stats.takeCount >= minTakes && stats.distinctDays >= minDistinctDays && span !== null && span >= minSpanDays;
}

/**
 * Whether this run may call the model, and why. Checked in this order:
 *  1. not eligible: skipped_ineligible;
 *  2. no new take since the last run: skipped (every path needs one, the overrides included);
 *  3. synthesized_at null (first eligible run, post-migration, after delete_app_data): due now;
 *  4. 0 active insights AND an insight expired after the last run (a part rename or delete, an
 *     evidence-floor expiry): due now, so the set is refilled promptly. 0 active with no expiry
 *     since the last run (a 0-pass run, or a set emptied before it) is NOT due now: it follows
 *     steps 5 to 8;
 *  5. under 24h since the last run: skipped (exactly 24h is due);
 *  6. at least max(3, ceil(5% of N)) new takes: due;
 *  7. at least 7 days since the last run (exactly 7 is due): due;
 *  8. otherwise skipped.
 *
 * Step 4 deliberately does not fire on "0 active insights" alone. A run that stores nothing
 * still bumps synthesized_at, so an account whose insights never pass the gate would otherwise
 * be due on every upload: the load the cadence exists to remove. Requiring the expiry to postdate
 * the last run keeps the override for what it is for, a set that was emptied under the user.
 */
export function cadenceDecision(stats: SynthesisStats, now: Date): CadenceDecision {
  const newTakes = newTakesSince(stats);
  const threshold = newTakesThreshold(stats.takeCount);
  const elapsed = stats.synthesizedAt === null ? null : now.getTime() - stats.synthesizedAt.getTime();
  const hoursSince = elapsed === null ? null : Math.round((elapsed / HOUR_MS) * 10) / 10;
  const decide = (outcome: CadenceOutcome, reason: CadenceReason): CadenceDecision => ({
    outcome,
    reason,
    newTakes,
    threshold,
    hoursSince,
  });

  if (!isEligible(stats)) return decide("skipped_ineligible", "cold_start");
  // GOO-1040: a single-entry delete cleared the memory and stamped stale_since (or a cancel stamped
  // it with the text kept). The rebuild is due
  // whatever the take count did (a delete lowers it, so the new-take check would skip it), but
  // never below eligibility: there the memory stays cleared, as delete_entry left it.
  if (isMemoryStale(stats)) return decide("due", "content_removed");
  if (newTakes < SYNTHESIS_CADENCE.minNewTakes) return decide("skipped_cadence", "no_new_takes");
  if (stats.synthesizedAt === null || elapsed === null) return decide("due", "first_run");
  // The immediate override is expiry-only: 0 active insights AND one expired after the last run.
  // "0 active" alone is not enough and must stay that way: a 0-pass run stores no insight but
  // still stamps synthesized_at, so that reading would make such an account due on every upload.
  if (stats.activeInsights === 0 && stats.lastExpiredAt !== null && stats.lastExpiredAt > stats.synthesizedAt) {
    return decide("due", "insights_expired");
  }
  if (elapsed < SYNTHESIS_CADENCE.minHoursBetween * HOUR_MS) return decide("skipped_cadence", "too_soon");
  if (newTakes >= threshold) return decide("due", "new_takes");
  if (elapsed >= SYNTHESIS_CADENCE.staleDays * DAY_MS) return decide("due", "stale");
  return decide("skipped_cadence", "too_few_new_takes");
}

/** GOO-1040: stale_since later than the last recorded run (or no recorded run). */
export function isMemoryStale(stats: SynthesisStats): boolean {
  const stale = stats.staleSince ?? null;
  if (stale === null) return false;
  return stats.synthesizedAt === null || stale.getTime() > stats.synthesizedAt.getTime();
}

/** Whether synthesis is due now. See cadenceDecision. */
export function isSynthesisDue(stats: SynthesisStats, now: Date): boolean {
  return cadenceDecision(stats, now).outcome === "due";
}

/** How long a userHash is: enough to tell accounts apart in the logs, too short to be an id. */
const USER_HASH_HEX = 12;

/** A log-safe stand-in for the account: the first 12 hex of sha256(uid), or "none" without one. */
export function userLogHash(userId: string): string {
  return userId ? createHash("sha256").update(userId).digest("hex").slice(0, USER_HASH_HEX) : "none";
}

/** The log's outcome: a skip as decided, and "ran" for a run that goes on to chat(). */
export type CadenceLogOutcome = Exclude<CadenceOutcome, "due"> | "ran";

/**
 * The cadence verdict as one structured log line, the convention gateLogLine set: GOO-971's
 * worker_job_runs row is per queue message (one post_enrichment message runs every stage) and has
 * no column for a stage's outcome, so it goes to the log. One line per run decision, greppable by
 * `"event":"insight_cadence"` and `"stage":"synthesize_memory"`:
 *  - outcome skipped_ineligible (reason cold_start) or skipped_cadence (no_new_takes, too_soon,
 *    too_few_new_takes), logged where the stage returns;
 *  - outcome ran (reason first_run, insights_expired, new_takes or stale), logged just before
 *    chat(). Each ran line is one run, not one llm_calls row: a run writes a row (stage
 *    'synthesizing') per response it gets, so retries and truncation bumps add rows, and a call
 *    with no response, or whose entry was deleted, adds none. Compare ran lines with the distinct
 *    entry_id values among those rows, never with raw row counts.
 * Content-free: counts and codes, and the account only as userLogHash, never its id or any text.
 */
export function cadenceLogLine(decision: CadenceDecision, stats: SynthesisStats, userId: string): string {
  const outcome: CadenceLogOutcome = decision.outcome === "due" ? "ran" : decision.outcome;
  return JSON.stringify({
    event: "insight_cadence",
    stage: "synthesize_memory",
    outcome,
    reason: decision.reason,
    userHash: userLogHash(userId),
    takeCount: stats.takeCount,
    distinctDays: stats.distinctDays,
    spanDays: spanDays(stats),
    newTakes: decision.newTakes,
    threshold: decision.threshold,
    hoursSince: decision.hoursSince,
    activeInsights: stats.activeInsights,
  });
}

/**
 * GOO-1007 (PR 3 of GOO-1004): stable insight identity. A run no longer replaces the user's
 * insight set; it carries matching insights forward in place (same id, created_at and is_read),
 * inserts the rest, and retires old ones by expiry, never by delete.
 *
 * Kept apart from INSIGHT_GATE for the reason SYNTHESIS_CADENCE is: the eval mirrors INSIGHT_GATE
 * by value and has no use for lifecycle numbers. `maxActive` is the most insights a user has active
 * at once; INSIGHT_GATE.maxInsights is the most one run may store, and is smaller.
 */
export const INSIGHT_LIFECYCLE = {
  /** The most active insights per user after a write. */
  maxActive: 5,
  /** Not carried forward for this many days AND newest cited evidence older than this: expired. */
  staleDays: 60,
  /** A passing insight carries an active one forward at this entry-id Jaccard overlap or more. */
  minJaccard: 0.5,
} as const;

/** An active insight as the write reads it, after the full-gate re-check. */
export interface ActiveInsight {
  id: string;
  title: string;
  /** The entry ids its insight_entries rows cite. */
  entryIds: ReadonlyArray<string>;
  priority: number;
  createdAt: Date;
  /** When a run last wrote this row's content; null for rows older than the column (read as createdAt). */
  carriedForwardAt: Date | null;
  /** The UTC day "YYYY-MM-DD" of its newest cited enriched take, or null when none is readable. */
  newestEvidenceDay: string | null;
}

/** An insight this run's gate kept, with its verified evidence ids. */
export interface PassingInsight {
  title: string;
  evidenceIds: ReadonlyArray<string>;
}

export type ExpireReason = "stale" | "duplicate" | "over_cap";

export interface CarryForwardPlan {
  /** Active rows refreshed in place by the passing insight at `passingIndex`. */
  update: { activeId: string; passingIndex: number }[];
  /** Passing insights stored as new rows, in passing order. */
  insert: number[];
  /** Active rows left as they are and still active after the write, in input order. */
  keep: string[];
  /** Active rows to expire (expires_at = now()): stale ones, then duplicate titles, then over-cap ones in expiry order. */
  expire: { id: string; reason: ExpireReason }[];
  /**
   * Passing insights not stored: a title an earlier passing insight already has, or past the cap
   * (updates and inserts alone would pass it), in passing order.
   */
  skipped: number[];
}

/**
 * The title key two insights are compared on: Unicode NFKC (full-width and compatibility forms
 * fold to plain ones), lower-cased, every punctuation or symbol character (\p{P}, \p{S}: dashes,
 * quotes, apostrophes, emoji) replaced by a space, runs of whitespace collapsed to one space, and
 * trimmed. So "Rest keeps returning." and "rest  keeps-returning" are equal, and "don't" and
 * "don’t" are equal to each other. A title of nothing but punctuation normalizes to "" and never
 * title-matches anything.
 */
export function normalizeInsightTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/** |A ∩ B| / |A ∪ B| over distinct ids; 0 when both are empty. */
export function evidenceJaccard(a: ReadonlyArray<string>, b: ReadonlyArray<string>): number {
  const left = new Set(a);
  const right = new Set(b);
  let shared = 0;
  for (const id of left) if (right.has(id)) shared++;
  const union = left.size + right.size - shared;
  return union === 0 ? 0 : shared / union;
}

/**
 * The key no two active insights may share: the normalized title, or the raw title when that
 * normalizes to nothing (so "..." and "!!!" stay distinct, as they never title-match either).
 */
const titleKey = (title: string): string => normalizeInsightTitle(title) || `raw:${title}`;

const lastCarried = (row: ActiveInsight): number => (row.carriedForwardAt ?? row.createdAt).getTime();

/** -Infinity for a missing or unreadable day, so it sorts (and ages) as the oldest. */
const evidenceDayNumber = (row: ActiveInsight): number =>
  (row.newestEvidenceDay === null ? null : dayNumber(row.newestEvidenceDay)) ?? Number.NEGATIVE_INFINITY;

/**
 * Stale, the GOO-1004 lifecycle rule word for word: "not carried forward for 60 days, and whose
 * newest evidence is more than 60 days old". So both must hold:
 *  - at least `staleDays` × 24h since the row was last carried forward (created_at when it never
 *    was): exactly 60 days is long enough, a minute less is not;
 *  - its newest cited evidence MORE than `staleDays` UTC days before today's UTC day: 61 days old
 *    is stale, exactly 60 is not.
 * A row with no readable evidence day counts as having old evidence (the SQL backstop expires a
 * row with no evidence anyway).
 */
function isStale(row: ActiveInsight, now: Date): boolean {
  const { staleDays } = INSIGHT_LIFECYCLE;
  const today = Math.floor(now.getTime() / DAY_MS);
  return now.getTime() - lastCarried(row) >= staleDays * DAY_MS && today - evidenceDayNumber(row) > staleDays;
}

interface Candidate {
  active: ActiveInsight;
  passingIndex: number;
  jaccard: number;
  titleEqual: boolean;
}

/** The pairs that may match, best first: Jaccard, then an equal title, then the oldest row, then id, then passing order. */
function candidatePairs(
  active: ReadonlyArray<ActiveInsight>,
  passing: ReadonlyArray<PassingInsight>,
  excluded: ReadonlySet<number>,
): Candidate[] {
  const pairs: Candidate[] = [];
  passing.forEach((p, passingIndex) => {
    if (excluded.has(passingIndex)) return;
    const title = normalizeInsightTitle(p.title);
    for (const a of active) {
      const jaccard = evidenceJaccard(a.entryIds, p.evidenceIds);
      const titleEqual = title !== "" && title === normalizeInsightTitle(a.title);
      if (titleEqual || jaccard >= INSIGHT_LIFECYCLE.minJaccard) {
        pairs.push({ active: a, passingIndex, jaccard, titleEqual });
      }
    }
  });
  return pairs.sort(
    (x, y) =>
      y.jaccard - x.jaccard ||
      Number(y.titleEqual) - Number(x.titleEqual) ||
      x.active.createdAt.getTime() - y.active.createdAt.getTime() ||
      (x.active.id < y.active.id ? -1 : x.active.id > y.active.id ? 1 : 0) ||
      x.passingIndex - y.passingIndex,
  );
}

/** Over-cap expiry order: least recently carried forward, oldest newest evidence, lowest priority, id. */
function capOrder(x: ActiveInsight, y: ActiveInsight): number {
  return (
    lastCarried(x) - lastCarried(y) ||
    (evidenceDayNumber(x) === evidenceDayNumber(y) ? 0 : evidenceDayNumber(x) < evidenceDayNumber(y) ? -1 : 1) ||
    x.priority - y.priority ||
    (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
  );
}

/** Indices of passing insights whose title key an earlier passing insight already has. */
function repeatedPassingTitles(passing: ReadonlyArray<PassingInsight>): Set<number> {
  const seen = new Set<string>();
  const repeated = new Set<number>();
  passing.forEach((p, i) => {
    const key = titleKey(p.title);
    if (seen.has(key)) repeated.add(i);
    else seen.add(key);
  });
  return repeated;
}

/**
 * Ids of unmatched rows to expire so no title key repeats: every row whose key a stored (refreshed
 * or inserted) insight has, and of rows sharing a key among themselves, all but the last in
 * capOrder (the most recently carried forward).
 */
function duplicateRows(rows: ReadonlyArray<ActiveInsight>, storedTitles: ReadonlySet<string>): Set<string> {
  const taken = new Set(storedTitles);
  const duplicate = new Set<string>();
  for (const row of [...rows].sort(capOrder).reverse()) {
    const key = titleKey(row.title);
    if (taken.has(key)) duplicate.add(row.id);
    else taken.add(key);
  }
  return duplicate;
}

/**
 * The run where no insight passed (#904's keep-on-fail): the re-checked set is kept with no
 * staleness and no cap, but key_insights names it, so its titles must still be distinct. Active
 * rows written before GOO-1007 can share a normalized title. Returns the ids to expire so each
 * title key keeps one row, the most recently carried forward (the last in capOrder), as
 * matchCarryForward's step 3 does for unmatched rows.
 */
export function duplicateTitleRows(active: ReadonlyArray<ActiveInsight>): Set<string> {
  return duplicateRows(active, new Set());
}

/**
 * How one write turns the user's active insights and this run's passing insights into the next set.
 *
 *  1. Match. A passing insight carries an active one forward when their normalized titles are
 *     equal (normalizeInsightTitle) or their entry-id Jaccard overlap is at least 0.5 (exactly
 *     0.5 matches). Matching is one to one and greedy over the candidate pairs, best first:
 *     highest Jaccard, then an equal title, then the oldest active row (created_at), then the
 *     lowest id, then the earliest passing insight. Ties are therefore deterministic. A matched
 *     row is refreshed in place; an unmatched passing insight is inserted. When unsure the
 *     matcher inserts: a missed match costs one churned row, a wrong merge loses an insight.
 *     A passing insight whose title (normalizeInsightTitle) repeats an earlier passing insight's
 *     is skipped before matching.
 *  2. Staleness. An unmatched active row is expired when it is stale (see isStale). A matched
 *     row is never stale: this run carries it forward.
 *  3. Duplicate titles. key_insights names the active set, so no two active rows may share a
 *     normalized title. A refreshed row takes its passing insight's title, which an unmatched row
 *     can already carry (the passing insight matched another row on higher overlap): that
 *     unmatched row is expired. Of unmatched rows sharing a title among themselves, the most
 *     recently carried forward (the last in capOrder) is kept and the rest are expired.
 *  4. Cap. If matched + inserted + kept rows exceed maxActive, unmatched rows are expired in
 *     capOrder (least recently carried forward first, then the oldest newest evidence, then the
 *     lowest priority, then the id): the rows the model has gone longest without restating go
 *     first. A row this run wrote is never expired. Passing insights beyond the cap on their own
 *     are skipped, which cannot happen while INSIGHT_GATE.maxInsights <= maxActive.
 *
 * Pure: `now` is the database's transaction time, so staleness and the expiry agree.
 */
export function matchCarryForward(
  active: ReadonlyArray<ActiveInsight>,
  passing: ReadonlyArray<PassingInsight>,
  now: Date,
): CarryForwardPlan {
  const duplicatePassing = repeatedPassingTitles(passing);
  const matchedActive = new Set<string>();
  const matchedPassing = new Set<number>();
  const update: CarryForwardPlan["update"] = [];
  for (const pair of candidatePairs(active, passing, duplicatePassing)) {
    if (matchedActive.has(pair.active.id) || matchedPassing.has(pair.passingIndex)) continue;
    matchedActive.add(pair.active.id);
    matchedPassing.add(pair.passingIndex);
    update.push({ activeId: pair.active.id, passingIndex: pair.passingIndex });
  }
  update.sort((x, y) => x.passingIndex - y.passingIndex);

  const room = Math.max(0, INSIGHT_LIFECYCLE.maxActive - update.length);
  const unmatchedPassing = passing.map((_, i) => i).filter((i) => !matchedPassing.has(i) && !duplicatePassing.has(i));
  const insert = unmatchedPassing.slice(0, room);
  const skipped = [...duplicatePassing, ...unmatchedPassing.slice(room)].sort((x, y) => x - y);

  const expire: CarryForwardPlan["expire"] = [];
  const fresh: ActiveInsight[] = [];
  for (const row of active) {
    if (matchedActive.has(row.id)) continue;
    if (isStale(row, now)) expire.push({ id: row.id, reason: "stale" });
    else fresh.push(row);
  }

  const storedTitles = new Set([...update.map((u) => u.passingIndex), ...insert].map((i) => titleKey(passing[i]!.title)));
  const duplicate = duplicateRows(fresh, storedTitles);
  for (const row of fresh) if (duplicate.has(row.id)) expire.push({ id: row.id, reason: "duplicate" });
  const untouched = fresh.filter((row) => !duplicate.has(row.id));

  const over = Math.max(0, update.length + insert.length + untouched.length - INSIGHT_LIFECYCLE.maxActive);
  const overCap = new Set<string>();
  for (const row of [...untouched].sort(capOrder).slice(0, over)) {
    overCap.add(row.id);
    expire.push({ id: row.id, reason: "over_cap" });
  }
  const keep = untouched.filter((row) => !overCap.has(row.id)).map((row) => row.id);
  return { update, insert, keep, expire, skipped };
}
