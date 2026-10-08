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

/** The bars for a user with `n` enriched takes. A missing, negative or non-finite count gets the floor. */
export function gateThresholds(n: number): GateThresholds {
  const takes = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  // Rounded before the ceiling so float noise (0.05 × 60 is 3 exactly, but other pcts may not be)
  // can never push an exact multiple up a step.
  const scaled = Math.ceil(Number((INSIGHT_GATE.entriesPct * takes).toFixed(9)));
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
