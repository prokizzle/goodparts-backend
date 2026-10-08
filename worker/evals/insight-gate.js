// The insight evidence gate, for the synthesize eval (GOO-1005).
//
// A copy of worker/src/stages/insight-gate.ts: INSIGHT_GATE by value, gateThresholds and
// passesEvidenceGate by behaviour. promptfoo cannot import the worker's .ts modules, so
// worker/src/__tests__/stage-eval-prompt-sync.test.ts holds this copy to the original. See that
// file for the reasoning behind each rule; this one only repeats it.
export const INSIGHT_GATE = {
  entriesPct: 0.05,
  minEntriesFloor: 3,
  minEntriesCap: 6,
  minDistinctDays: 3,
  minSpanDays: 7,
  maxShareOneDay: 0.5,
  backstop: { minEntries: 3, minDistinctDays: 2 },
  pool: {
    newestTakes: 6,
    perDayDays: 90,
    perDayMax: 10,
    similarMax: 8,
    similarMinAgeDays: 7,
    similarMaxDistance: 0.6,
    maxPool: 24,
  },
  maxInsights: 4,
};

export function gateThresholds(n) {
  const takes = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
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

function dayNumber(day) {
  const match = DAY_PATTERN.exec(day);
  if (!match) return null;
  const [, y, m, d] = match;
  const ms = Date.UTC(Number(y), Number(m) - 1, Number(d));
  if (new Date(ms).toISOString().slice(0, 10) !== day) return null;
  return ms / DAY_MS;
}

// cited: [{ id, day: "YYYY-MM-DD" }]. Ids deduped first; span is earliest-to-latest in whole days.
export function passesEvidenceGate(cited, t) {
  const dayById = new Map();
  for (const row of cited) {
    if (dayById.has(row.id)) continue;
    const day = dayNumber(row.day);
    if (day !== null) dayById.set(row.id, day);
  }
  const days = [...dayById.values()];
  const perDay = new Map();
  for (const day of days) perDay.set(day, (perDay.get(day) ?? 0) + 1);

  const total = days.length;
  const span = total > 0 ? Math.max(...days) - Math.min(...days) : 0;
  const largestDay = Math.max(0, ...perDay.values());

  const reasons = [];
  if (total < t.minEntries) reasons.push("too_few_entries");
  if (perDay.size < t.minDistinctDays) reasons.push("too_few_days");
  if (span < t.minSpanDays) reasons.push("span_too_short");
  if (total > 0 && largestDay / total > t.maxShareOneDay) reasons.push("burst_dominated");
  return { ok: reasons.length === 0, reasons };
}
