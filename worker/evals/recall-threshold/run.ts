/**
 * Recall-threshold eval for Titan Text Embeddings V2 at 1024 dimensions (GOO-874).
 *
 *   cd backend/worker
 *   AWS_PROFILE=bedrock node evals/recall-threshold/run.ts            # embed (cached) + report
 *   AWS_PROFILE=bedrock node evals/recall-threshold/run.ts --write    # also refresh results.json
 *                                                                      # and regression-vectors.json
 *
 * readRecallEvidence (src/recallEvidence.ts) keeps a row only within RECALL_MAX_DISTANCE of the
 * question and calls fewer than RECALL_MIN_EVIDENCE_ROWS (2) such rows `thin`. That ceiling is
 * absolute, so it is a property of the embedding model, and text-embedding-3-small's 0.8 (a
 * similarity floor of 0.2) cannot be ported to Titan. This measures Titan's own distribution on
 * fixture.json and sweeps the floor; README.md has the method, the numbers and the decision.
 *
 * DATA: fixture.json is synthetic and is the ONLY text this sends to Bedrock (evals/README.md's
 * rule: never real journal text). Vectors are cached in .cache/ (gitignored) keyed by model,
 * width and a hash of the text, so the sweep can be re-run without Bedrock. Nothing here logs
 * a text: only ids, counts and numbers.
 *
 * Embeddings go through the worker's own Bedrock adapter (llm/http-port.ts + llm/bedrock.ts), so
 * the model, width and `normalize: true` are exactly what the worker and embed-query send.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE = join(HERE, ".cache", "vectors.json");
const RESULTS = join(HERE, "results.json");
const REGRESSION = join(HERE, "regression-vectors.json");
const WRITE = process.argv.includes("--write");

/** readRecallEvidence's rule, restated: RECALL_MIN_EVIDENCE_ROWS and RECALL_EVIDENCE_LIMIT. */
const MIN_ROWS = 2;
const MAX_ROWS = 20;
/** Head-room above the highest unrelated second-best similarity, so one new phrasing does not flip it. */
const MARGIN = 0.03;

interface Fixture {
  personas: {
    id: string;
    entries: { id: string; text: string }[];
    questions: { id: string; kind: "on_topic" | "near_miss"; text: string; relevant: string[] }[];
  }[];
  unrelated: { id: string; text: string }[];
}

const fixture = JSON.parse(readFileSync(join(HERE, "fixture.json"), "utf8")) as Fixture;

// The worker's config.ts reads its env at import. Route it to Bedrock (the adapter is all this
// uses) and give it the one value it insists on; no database is ever opened.
process.env.LLM_PROVIDER = "bedrock";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
const { createHttpLlmPort } = await import("../../src/llm/http-port.ts");
const { bedrockAdapterConfig } = await import("../../src/llm/bedrock.ts");
const { BEDROCK_EMBED_MODEL, EMBED_DIMENSIONS } = await import("../../src/config.ts");
const port = createHttpLlmPort(bedrockAdapterConfig);

// ---------------------------------------------------------------------------------------------
// Embeddings, cached.

type Cache = Record<string, number[]>;
const cache: Cache = existsSync(CACHE) ? (JSON.parse(readFileSync(CACHE, "utf8")) as Cache) : {};
const keyOf = (text: string): string =>
  createHash("sha256").update(`${BEDROCK_EMBED_MODEL}|${EMBED_DIMENSIONS}|${text}`).digest("hex");

async function embedAll(texts: string[]): Promise<Map<string, number[]>> {
  const missing = [...new Set(texts)].filter((t) => !cache[keyOf(t)]);
  let done = 0;
  const queue = [...missing];
  async function worker(): Promise<void> {
    for (let text = queue.shift(); text !== undefined; text = queue.shift()) {
      cache[keyOf(text)] = await port.embed(text);
      done++;
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  if (missing.length > 0) {
    mkdirSync(dirname(CACHE), { recursive: true });
    writeFileSync(CACHE, JSON.stringify(cache));
  }
  console.log(`embedded ${done} new text(s) on Bedrock, ${texts.length - missing.length} from cache`);
  return new Map(texts.map((t) => [t, cache[keyOf(t)]!]));
}

const allTexts = [
  ...fixture.personas.flatMap((p) => [...p.entries.map((e) => e.text), ...p.questions.map((q) => q.text)]),
  ...fixture.unrelated.map((u) => u.text),
];
const vectors = await embedAll(allTexts);
const vec = (text: string): number[] => vectors.get(text)!;

// Titan with normalize:true returns unit vectors, so cosine is the dot product. Checked, not assumed.
const dot = (a: number[], b: number[]): number => a.reduce((sum, x, i) => sum + x * b[i]!, 0);
for (const v of vectors.values()) {
  const norm = Math.sqrt(dot(v, v));
  if (Math.abs(norm - 1) > 1e-3) throw new Error(`a vector has norm ${norm}, not 1: normalize is off`);
}

// ---------------------------------------------------------------------------------------------
// Pairs.

interface Case {
  id: string;
  kind: "on_topic" | "near_miss" | "unrelated";
  persona: string;
  relevant: Set<string>;
  sims: { entry: string; sim: number }[]; // sorted, highest first
}

const cases: Case[] = [];
for (const persona of fixture.personas) {
  const score = (text: string) =>
    persona.entries.map((e) => ({ entry: e.id, sim: dot(vec(text), vec(e.text)) })).sort((a, b) => b.sim - a.sim);
  for (const q of persona.questions) {
    cases.push({ id: q.id, kind: q.kind, persona: persona.id, relevant: new Set(q.relevant), sims: score(q.text) });
  }
  for (const u of fixture.unrelated) {
    cases.push({ id: `${u.id}@${persona.id}`, kind: "unrelated", persona: persona.id, relevant: new Set(), sims: score(u.text) });
  }
}

const pct = (values: number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (rank - lo);
};
const summary = (values: number[]) => ({
  n: values.length,
  min: round(Math.min(...values)),
  p05: round(pct(values, 5)),
  p50: round(pct(values, 50)),
  p95: round(pct(values, 95)),
  max: round(Math.max(...values)),
});
const round = (x: number, places = 3): number => Number(x.toFixed(places));

const onTopic = cases.filter((c) => c.kind === "on_topic");
const nearMiss = cases.filter((c) => c.kind === "near_miss");
const unrelated = cases.filter((c) => c.kind === "unrelated");
const second = (c: Case): number => c.sims[MIN_ROWS - 1]!.sim;

const distributions = {
  relevantPairs: summary(onTopic.flatMap((c) => c.sims.filter((s) => c.relevant.has(s.entry)).map((s) => s.sim))),
  nonRelevantPairsOnTopic: summary(onTopic.flatMap((c) => c.sims.filter((s) => !c.relevant.has(s.entry)).map((s) => s.sim))),
  nearMissPairs: summary(nearMiss.flatMap((c) => c.sims.map((s) => s.sim))),
  unrelatedPairs: summary(unrelated.flatMap((c) => c.sims.map((s) => s.sim))),
  // What decides `thin`: a case is thin at floor t exactly when its SECOND-best similarity is below t.
  onTopicSecondBest: summary(onTopic.map(second)),
  nearMissSecondBest: summary(nearMiss.map(second)),
  unrelatedSecondBest: summary(unrelated.map(second)),
  unrelatedBest: summary(unrelated.map((c) => c.sims[0]!.sim)),
};

// ---------------------------------------------------------------------------------------------
// Sweep: the full rule at each floor t (similarity >= t, capped at 20, thin under 2).

interface Row {
  t: number;
  unrelatedThin: number;
  nearMissThin: number;
  onTopicAnswered: number;
  recall: number;
  precision: number;
}

function evaluate(t: number): Row {
  const kept = (c: Case) => c.sims.filter((s) => s.sim >= t).slice(0, MAX_ROWS);
  const thin = (c: Case) => kept(c).length < MIN_ROWS;
  const answered = onTopic.filter((c) => !thin(c));
  const relevantTotal = onTopic.reduce((n, c) => n + c.relevant.size, 0);
  const relevantKept = answered.reduce((n, c) => n + kept(c).filter((s) => c.relevant.has(s.entry)).length, 0);
  const keptTotal = answered.reduce((n, c) => n + kept(c).length, 0);
  return {
    t: round(t, 2),
    unrelatedThin: round(unrelated.filter(thin).length / unrelated.length),
    nearMissThin: round(nearMiss.filter(thin).length / nearMiss.length),
    onTopicAnswered: round(answered.length / onTopic.length),
    recall: round(relevantKept / relevantTotal),
    precision: keptTotal === 0 ? 0 : round(relevantKept / keptTotal),
  };
}

const sweep: Row[] = [];
for (let i = 5; i <= 95; i++) sweep.push(evaluate(i / 100));

// The floor. Two bounds, MARGIN above the higher, rounded up to 0.01:
//   - every unrelated case must be thin: above the highest unrelated SECOND-best similarity;
//   - a typical non-relevant row must not count: above the p95 similarity of every same-persona
//     pair that is not labelled relevant (on-topic misses and near-miss questions alike), which is
//     "nearest is not related" measured, the case recallEvidence.ts's floor exists for.
const unrelatedCeiling = Math.max(...unrelated.map(second));
const nonRelevantP95 = pct(
  [...onTopic, ...nearMiss].flatMap((c) => c.sims.filter((s) => !c.relevant.has(s.entry)).map((s) => s.sim)),
  95,
);
const floor = Math.ceil((Math.max(unrelatedCeiling, nonRelevantP95) + MARGIN) * 100 - 1e-9) / 100;
const chosen = evaluate(floor);
// The most permissive floor that still keeps every unrelated case thin, for the trade-off record.
const loosest = Math.ceil((unrelatedCeiling + 1e-9) * 100) / 100;
const report = {
  model: BEDROCK_EMBED_MODEL,
  dimensions: EMBED_DIMENSIONS,
  normalize: true,
  cases: { onTopic: onTopic.length, nearMiss: nearMiss.length, unrelated: unrelated.length },
  distributions,
  rule:
    `floor = ceil(max(max unrelated second-best ${round(unrelatedCeiling)}, ` +
    `p95 same-persona non-relevant ${round(nonRelevantP95)}) + ${MARGIN}, 0.01)`,
  floor,
  maxDistance: round(1 - floor, 2),
  atFloor: chosen,
  loosestUnrelatedThinFloor: evaluate(loosest),
  // The 1536 ceiling's similarity floor (0.2), had it been ported unchanged.
  atPortedFloor: evaluate(0.2),
  // Every 0.01 where the trade-off lives, every 0.05 elsewhere.
  sweep: sweep.filter((row) => (row.t >= 0.1 && row.t <= 0.3) || Math.round(row.t * 100) % 5 === 0),
};

console.log(JSON.stringify(report, null, 2));

if (WRITE) {
  writeFileSync(RESULTS, `${JSON.stringify(report, null, 2)}\n`);
  // A small committed subset for recall-threshold.integration.test.ts, which runs the real SQL
  // on these vectors: one persona, two answerable questions, one near miss, two unrelated.
  const maya = fixture.personas.find((p) => p.id === "maya")!;
  const pick = (ids: string[]) => maya.questions.filter((q) => ids.includes(q.id));
  const r5 = (v: number[]) => v.map((x) => Number(x.toFixed(5)));
  const regression = {
    _note: "Titan V2 (1024, normalize) vectors of SYNTHETIC fixture.json text, written by run.ts --write. No text is stored here.",
    model: BEDROCK_EMBED_MODEL,
    dimensions: EMBED_DIMENSIONS,
    entries: maya.entries.map((e) => ({ id: e.id, vector: r5(vec(e.text)) })),
    questions: [
      ...pick(["maya-q1", "maya-q2", "maya-q6"]).map((q) => ({ id: q.id, kind: q.kind, relevant: q.relevant, vector: r5(vec(q.text)) })),
      ...fixture.unrelated
        .filter((u) => ["u-01", "u-05"].includes(u.id))
        .map((u) => ({ id: u.id, kind: "unrelated", relevant: [], vector: r5(vec(u.text)) })),
    ],
  };
  writeFileSync(REGRESSION, `${JSON.stringify(regression)}\n`);
  console.log(`wrote ${RESULTS} and ${REGRESSION}`);
}
