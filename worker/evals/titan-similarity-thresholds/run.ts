/**
 * Similarity-threshold eval for Titan Text Embeddings V2 at 1024 dimensions (GOO-880).
 *
 *   cd backend/worker
 *   AWS_PROFILE=bedrock node evals/titan-similarity-thresholds/run.ts            # embed (cached) + report
 *   AWS_PROFILE=bedrock node evals/titan-similarity-thresholds/run.ts --write    # also refresh results.json
 *                                                                                # and regression-vectors.json
 *
 * Values in the worker set on text-embedding-3-small (1536) that do not carry over to Titan,
 * whose similarities run lower and in a narrower band:
 *   - ARCHETYPE_SIMILARITY_FLOOR (archetype-match.ts): the nearest corpus archetype becomes a
 *     rename hint only at or above it;
 *   - the duplicate blend and gates (detect-duplicates.ts, detect-person-duplicates.ts): a pair's
 *     score is BLEND_WEIGHTS' heuristic x name/role heuristic + cosine weight x embedding cosine,
 *     it goes to the LLM only at or above the gate, and only the top 20 by score are judged.
 * This measures Titan's distributions on fixture.json, including the whole synthetic rosters
 * through the stages' selectCandidatePairs, and derives the 1024 values (README.md has the
 * method, the numbers and the decision).
 *
 * DATA: fixture.json is synthetic and is the ONLY text this sends to Bedrock (evals/README.md:
 * never real journal text). Vectors are cached in .cache/ (gitignored) keyed by model, width and a
 * hash of the text, so the analysis re-runs without Bedrock. Nothing here logs a text.
 *
 * No text-embedding-3-small run: the gateway route is being retired (GOO-875) and must not be
 * used, and no direct OpenAI key is authorised for embeddings. The 1536 constants are not
 * re-measured. The archetype floor reapplies its 1536 rule; the blend and gates cannot (README.md).
 *
 * Embeddings go through the worker's own Bedrock adapter, and the texts through the worker's own
 * composition (corpusEmbeddingText, partEmbedText, personEmbedText) and scoring (heuristicScore,
 * blendScore, selectCandidatePairs), so every number is what the stages would compute.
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

/** Head-room past the measured bound, as in evals/recall-threshold, so one new phrasing does not flip it. */
const MARGIN = 0.03;
/** The 1536 constants, for the "ported unchanged" rows. */
const PORTED_ARCHETYPE_FLOOR = 0.55;
const PORTED_DUPLICATE_GATE = 0.3;
/** Probes whose vectors regression-vectors.json carries for archetype-floor.integration.test.ts. */
const REGRESSION_PROBES = ["ap-10", "ap-16", "ap-35", "ap-31", "an-01", "an-15", "rp-22", "rn-11"];
/** Cosine weights tried for the 1024 blend: from the 1536 design's 0.5 up to 0.8 (README: why 0.8). */
const WEIGHT_SWEEP = [0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8];

type Label = "duplicate" | "related" | "unrelated";
interface Fixture {
  corpus: { name: string; roleCategory: string; description: string }[];
  archetypeProbes: { id: string; name: string; description: string | null; expect: string[]; shape?: "rename-candidate" }[];
  parts: { id: string; name: string; role: string; description: string | null }[];
  partPairs: { id: string; a: string; b: string; label: Label }[];
  persons: { id: string; name: string; relationship: string | null }[];
  personPairs: { id: string; a: string; b: string; label: Label }[];
}

const fixture = JSON.parse(readFileSync(join(HERE, "fixture.json"), "utf8")) as Fixture;

// config.ts reads its env at import. Route it to Bedrock and give it the one value it insists on;
// no database is ever opened (the stage modules build their SQL lazily).
process.env.LLM_PROVIDER = "bedrock";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
const { createHttpLlmPort } = await import("../../src/llm/http-port.ts");
const { bedrockAdapterConfig } = await import("../../src/llm/bedrock.ts");
const { BEDROCK_EMBED_MODEL, EMBED_DIMENSIONS } = await import("../../src/config.ts");
const { corpusEmbeddingText } = await import("../../src/corpus-embeddings.ts");
const { partEmbedText, personEmbedText } = await import("../../src/embedding-cache.ts");
const { canonicalize } = await import("../../src/util.ts");
const { isRenameCandidate } = await import("../../src/stages/detect-rename-candidates.ts");
const dupParts = await import("../../src/stages/detect-duplicates.ts");
const dupPersons = await import("../../src/stages/detect-person-duplicates.ts");
const port = createHttpLlmPort(bedrockAdapterConfig);

// ---------------------------------------------------------------------------------------------
// Embeddings, cached.

type Cache = Record<string, number[]>;
const cache: Cache = existsSync(CACHE) ? (JSON.parse(readFileSync(CACHE, "utf8")) as Cache) : {};
const keyOf = (text: string): string =>
  createHash("sha256").update(`${BEDROCK_EMBED_MODEL}|${EMBED_DIMENSIONS}|${text}`).digest("hex");

async function embedAll(texts: string[]): Promise<Map<string, number[]>> {
  const unique = [...new Set(texts)];
  const missing = unique.filter((t) => !cache[keyOf(t)]);
  const queue = [...missing];
  async function worker(): Promise<void> {
    for (let text = queue.shift(); text !== undefined; text = queue.shift()) {
      cache[keyOf(text)] = await port.embed(text);
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  if (missing.length > 0) {
    mkdirSync(dirname(CACHE), { recursive: true });
    writeFileSync(CACHE, JSON.stringify(cache));
  }
  console.error(`embedded ${missing.length} new text(s) on Bedrock, ${unique.length - missing.length} from cache`);
  return new Map(unique.map((t) => [t, cache[keyOf(t)]!]));
}

const corpusText = (c: Fixture["corpus"][number]) => corpusEmbeddingText(c.name, c.description);
// detect-rename-candidates embeds a candidate part exactly as the corpus is embedded.
const probeText = (p: Fixture["archetypeProbes"][number]) => corpusEmbeddingText(p.name, p.description);
const partById = new Map(fixture.parts.map((p) => [p.id, p]));
const personById = new Map(fixture.persons.map((p) => [p.id, p]));
const partText = (id: string) => partEmbedText(partById.get(id)!);
const personText = (id: string) => personEmbedText(personById.get(id)!);

const vectors = await embedAll([
  ...fixture.corpus.map(corpusText),
  ...fixture.archetypeProbes.map(probeText),
  ...fixture.parts.map((p) => partText(p.id)),
  ...fixture.persons.map((p) => personText(p.id)),
]);
const vec = (text: string): number[] => vectors.get(text)!;

// Titan with normalize:true returns unit vectors, so cosine is the dot product. Checked, not assumed.
const dot = (a: number[], b: number[]): number => a.reduce((sum, x, i) => sum + x * b[i]!, 0);
for (const v of vectors.values()) {
  if (v.length !== EMBED_DIMENSIONS) throw new Error(`a vector has ${v.length} dimensions, not ${EMBED_DIMENSIONS}`);
  const norm = Math.sqrt(dot(v, v));
  if (Math.abs(norm - 1) > 1e-3) throw new Error(`a vector has norm ${norm}, not 1: normalize is off`);
}

// ---------------------------------------------------------------------------------------------
// Statistics.

const round = (x: number, places = 3): number => Number(x.toFixed(places));
const pct = (values: number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (rank - lo);
};
const summary = (values: number[]) =>
  values.length === 0
    ? { n: 0 }
    : {
        n: values.length,
        min: round(Math.min(...values)),
        p05: round(pct(values, 5)),
        p25: round(pct(values, 25)),
        p50: round(pct(values, 50)),
        mean: round(values.reduce((s, x) => s + x, 0) / values.length),
        p75: round(pct(values, 75)),
        p95: round(pct(values, 95)),
        max: round(Math.max(...values)),
      };
const ceil2 = (x: number): number => Math.ceil(x * 100 - 1e-9) / 100;

// ---------------------------------------------------------------------------------------------
// Archetype floor.
//
// nearestArchetype returns the single nearest corpus row, and a hint is written when its
// similarity reaches the floor. A hint is right when that nearest archetype is one the probe was
// labelled with; any other hint, including every hint for a probe labelled with none, is wrong.
//
// Two probe shapes. detect-rename-candidates grounds only parts that pass isRenameCandidate: a
// "Part N" placeholder, a bare role word, a stock word ("voice", "thing"). Those are the
// "rename-candidate" probes, the stage's real input: a generic name with a description of the
// archetype's behaviour (positive), or a generic name with no, a content-free or an off-topic
// description (negative). The distinct-name probes ("The Judge", "Zorblat") never reach the stage;
// they stay as a second population for the score scale.

type Shape = "rename-candidate" | "distinct-name";
const shapeOf = (p: Fixture["archetypeProbes"][number]): Shape => p.shape ?? "distinct-name";
for (const p of fixture.archetypeProbes) {
  const candidate = isRenameCandidate({ id: p.id, name: p.name, canonical_name: canonicalize(p.name), role_category: "UNKNOWN", description: p.description });
  if (candidate !== (shapeOf(p) === "rename-candidate")) {
    throw new Error(`${p.id}: shape ${shapeOf(p)} but isRenameCandidate is ${candidate}`);
  }
}

interface ArchetypeScore {
  id: string;
  shape: Shape;
  positive: boolean;
  nearest: string;
  similarity: number;
  correct: boolean;
  /** Similarity to the best labelled archetype (positives only). */
  labelled: number | null;
}

const corpusVectors = fixture.corpus.map((c) => ({ name: c.name, v: vec(corpusText(c)) }));
const archetypeScores: ArchetypeScore[] = fixture.archetypeProbes.map((p) => {
  const v = vec(probeText(p));
  const sims = corpusVectors.map((c) => ({ name: c.name, sim: dot(v, c.v) })).sort((a, b) => b.sim - a.sim);
  const top = sims[0]!;
  const labelled = sims.filter((s) => p.expect.includes(s.name));
  return {
    id: p.id,
    shape: shapeOf(p),
    positive: p.expect.length > 0,
    nearest: top.name,
    similarity: top.sim,
    correct: p.expect.includes(top.name),
    labelled: labelled.length > 0 ? labelled[0]!.sim : null,
  };
});

function archetypeAt(floor: number, scores: ArchetypeScore[] = archetypeScores) {
  const hinted = scores.filter((s) => s.similarity >= floor);
  const right = hinted.filter((s) => s.correct).length;
  const positives = scores.filter((s) => s.positive).length;
  return {
    floor: round(floor, 2),
    hints: hinted.length,
    correctHints: right,
    wrongHints: hinted.length - right,
    // Hints written for a probe that resembles no archetype: the failure the floor exists for.
    negativeHints: hinted.filter((s) => !s.positive).length,
    precision: hinted.length === 0 ? 1 : round(right / hinted.length),
    recall: round(right / positives),
  };
}
const ofShape = (shape: Shape) => archetypeScores.filter((s) => s.shape === shape);
const atEachShape = (floor: number) => ({
  all: archetypeAt(floor),
  renameCandidate: archetypeAt(floor, ofShape("rename-candidate")),
  distinctName: archetypeAt(floor, ofShape("distinct-name")),
});
const archetypeDistributions = (scores: ArchetypeScore[]) => ({
  // Positive probes whose nearest archetype is a labelled one: the hints worth writing.
  positiveNearestCorrect: summary(scores.filter((s) => s.positive && s.correct).map((s) => s.similarity)),
  // Positive probes whose nearest archetype is NOT a labelled one: a hint here would be wrong.
  positiveNearestWrong: summary(scores.filter((s) => s.positive && !s.correct).map((s) => s.similarity)),
  // Probes resembling no archetype: their nearest neighbour is noise by construction.
  negativeNearest: summary(scores.filter((s) => !s.positive).map((s) => s.similarity)),
  // Every positive probe's similarity to its labelled archetype, nearest or not.
  positiveToLabelled: summary(scores.filter((s) => s.positive).map((s) => s.labelled!)),
});

// The 1536 floor's rule, from archetype-match.ts: "a nearest neighbour ALWAYS exists: without it
// every part gets its least-bad match, and a part resembling nothing would be described to the
// model as resembling something". The floor sits above that band. Reapplied as evals/recall-
// threshold applied its own: the highest nearest-similarity of a probe that resembles NO archetype
// (the negatives of both shapes), plus MARGIN, rounded up to 0.01. On Titan that band is set by the
// rename-candidate negatives: a bare role word or "Protector. A part that appeared in today's
// entry." finds an archetype sharing its role word.
//
// Not "above every wrong nearest": a positive probe whose nearest is a neighbouring archetype (a
// bare "the worry part" landing on Frightened Part) is a near miss, not noise. The near misses that
// clear the chosen floor are recorded as its measured cost instead.
const negatives = archetypeScores.filter((s) => !s.positive);
const negativeCeiling = Math.max(...negatives.map((s) => s.similarity));
const negativeCeilingProbe = negatives.find((s) => s.similarity === negativeCeiling)!;
const archetypeFloor = ceil2(negativeCeiling + MARGIN);
const wrongNearestCeiling = Math.max(...archetypeScores.filter((s) => !s.correct).map((s) => s.similarity));
const strictPrecisionFloor = ceil2(wrongNearestCeiling + MARGIN);
const negativeCeilingOf = (shape: Shape) =>
  round(Math.max(...negatives.filter((s) => s.shape === shape).map((s) => s.similarity)));

const archetype = {
  probes: {
    renameCandidate: {
      positive: ofShape("rename-candidate").filter((s) => s.positive).length,
      negative: ofShape("rename-candidate").filter((s) => !s.positive).length,
    },
    distinctName: {
      positive: ofShape("distinct-name").filter((s) => s.positive).length,
      negative: ofShape("distinct-name").filter((s) => !s.positive).length,
    },
  },
  distributions: {
    renameCandidate: archetypeDistributions(ofShape("rename-candidate")),
    distinctName: archetypeDistributions(ofShape("distinct-name")),
  },
  negativeCeiling: {
    renameCandidate: negativeCeilingOf("rename-candidate"),
    distinctName: negativeCeilingOf("distinct-name"),
    probe: negativeCeilingProbe.id,
  },
  rule: `floor = ceil(max nearest similarity of a probe resembling no archetype ${round(negativeCeiling)} (${negativeCeilingProbe.id}) + ${MARGIN}, 0.01)`,
  floor: archetypeFloor,
  atFloor: atEachShape(archetypeFloor),
  // Near misses (a positive probe whose nearest archetype is not a labelled one) that clear the floor.
  nearMissesAtFloor: archetypeScores
    .filter((s) => s.positive && !s.correct && s.similarity >= archetypeFloor)
    .map((s) => ({ id: s.id, nearest: s.nearest, similarity: round(s.similarity) })),
  // The floor that would write no wrong hint at all on this set, for the trade-off record.
  strictPrecisionFloor: atEachShape(strictPrecisionFloor),
  atPortedFloor: atEachShape(PORTED_ARCHETYPE_FLOOR),
  sweep: Array.from({ length: 41 }, (_, i) => atEachShape((15 + i) / 100)),
};

// ---------------------------------------------------------------------------------------------
// Duplicate blend and gates.
//
// Each pair's blended score is what the stage computes: blendScore(heuristicScore(a, b), embA,
// embB, weights). The heuristic needs the canonical name the stores keep (util.ts canonicalize).
//
// Two measurements. Pairwise: each labelled pair's blend against the gate. End to end: the whole
// synthetic roster (every part, every person) through the stage's own selectCandidatePairs, which
// gates, ranks and keeps the top MAX_PAIRS_TO_ANALYZE (20) for the LLM; what matters is how many
// labelled duplicates are among those 20. A gate below the blend of a shared role alone passes
// every same-role pair, so on a real roster the ranking does the filtering, and the ranking is set
// by the blend's weights.

type Weights = { heuristic: number; embedding: number };
const weightsOf = (embedding: number): Weights => ({ heuristic: round(1 - embedding, 2), embedding });
const PORTED_WEIGHTS = weightsOf(0.5);

interface PairScore {
  id: string;
  label: Label;
  heuristic: number;
  cosine: number;
}

function partRow(id: string) {
  const p = partById.get(id)!;
  return {
    id,
    name: p.name,
    canonical_name: canonicalize(p.name),
    role_category: p.role,
    description: p.description,
    frequency: 1,
    embedding: null,
    embedding_hash: null,
  } satisfies Parameters<typeof dupParts.heuristicScore>[0];
}
function personRow(id: string) {
  const p = personById.get(id)!;
  return {
    id,
    name: p.name,
    canonical_name: canonicalize(p.name),
    relationship: p.relationship,
    frequency: 1,
    embedding: null,
    embedding_hash: null,
  } satisfies Parameters<typeof dupPersons.heuristicScore>[0];
}

const partPairScores: PairScore[] = fixture.partPairs.map((pair) => ({
  id: pair.id,
  label: pair.label,
  heuristic: dupParts.heuristicScore(partRow(pair.a), partRow(pair.b)),
  cosine: dot(vec(partText(pair.a)), vec(partText(pair.b))),
}));
const personPairScores: PairScore[] = fixture.personPairs.map((pair) => ({
  id: pair.id,
  label: pair.label,
  heuristic: dupPersons.heuristicScore(personRow(pair.a), personRow(pair.b)),
  cosine: dot(vec(personText(pair.a)), vec(personText(pair.b))),
}));
// The blend as the stage computes it, through blendScore, from a measured cosine.
const unit = (c: number): number[] => [c, Math.sqrt(Math.max(0, 1 - c * c))];
const blendOf = (s: PairScore, w: Weights): number => dupParts.blendScore(s.heuristic, [1, 0], unit(s.cosine), w);

// Whole-roster selection through the stage's selectCandidatePairs.
const pairKey = (a: string, b: string) => [a, b].sort().join("|");
const roster = {
  parts: {
    rows: fixture.parts.map((p) => partRow(p.id)),
    vectors: fixture.parts.map((p) => vec(partText(p.id))),
    duplicates: new Set(fixture.partPairs.filter((p) => p.label === "duplicate").map((p) => pairKey(p.a, p.b))),
    // The embedding gate on its own: GOO-940's role and crisis rule is switched off, as in the test.
    select: (gate: number, w: Weights) =>
      dupParts.selectCandidatePairs(roster.parts.rows, roster.parts.vectors, gate, w, undefined, () => true),
  },
  persons: {
    rows: fixture.persons.map((p) => personRow(p.id)),
    vectors: fixture.persons.map((p) => vec(personText(p.id))),
    duplicates: new Set(fixture.personPairs.filter((p) => p.label === "duplicate").map((p) => pairKey(p.a, p.b))),
    select: (gate: number, w: Weights) => dupPersons.selectCandidatePairs(roster.persons.rows, roster.persons.vectors, gate, w),
  },
};
function rosterAt(kind: keyof typeof roster, gate: number, w: Weights) {
  const r = roster[kind];
  const top = r.select(gate, w);
  const kept = top.filter((p) => r.duplicates.has(pairKey(p.a.id, p.b.id))).length;
  return {
    gate: round(gate, 2),
    weights: w,
    rosterSize: r.rows.length,
    sentToLlm: top.length,
    duplicatesInTop: kept,
    duplicates: r.duplicates.size,
    recallAtTop: round(kept / r.duplicates.size),
  };
}

// The 1024 weights. Rule: the smallest cosine weight in WEIGHT_SWEEP at which the two rosters
// together keep the most labelled duplicates in their top 20, with no gate (the ranking alone).
// The sweep stops at 0.8 so the name + role heuristic keeps a fifth of the score; README.md has why.
const weightSweep = WEIGHT_SWEEP.map((embedding) => {
  const w = weightsOf(embedding);
  const parts = rosterAt("parts", Number.NEGATIVE_INFINITY, w).duplicatesInTop;
  const persons = rosterAt("persons", Number.NEGATIVE_INFINITY, w).duplicatesInTop;
  return { embedding, parts, persons, total: parts + persons };
});
const bestTotal = Math.max(...weightSweep.map((s) => s.total));
const chosenWeights = weightsOf(weightSweep.find((s) => s.total === bestTotal)!.embedding);

function gateAt(scores: PairScore[], gate: number, w: Weights) {
  const passed = (keep: (s: PairScore) => boolean) => {
    const of = scores.filter(keep);
    return of.length === 0 ? null : round(of.filter((s) => blendOf(s, w) >= gate).length / of.length);
  };
  const sent = scores.filter((s) => blendOf(s, w) >= gate);
  const dupsSent = sent.filter((s) => s.label === "duplicate").length;
  return {
    gate: round(gate, 2),
    weights: w,
    duplicatePassed: passed((s) => s.label === "duplicate"),
    relatedPassed: passed((s) => s.label === "related"),
    // Unrelated pairs sharing nothing the heuristic sees (no role/relationship, no name word).
    unrelatedHeuristicZeroPassed: passed((s) => s.label === "unrelated" && s.heuristic === 0),
    // Unrelated pairs sharing a role or relationship (or a name word): two different MANAGER
    // parts, two different friends. No gate on Titan separates these from the duplicates.
    unrelatedSharedHeuristicPassed: passed((s) => s.label === "unrelated" && s.heuristic > 0),
    // Of the labelled pairs that pass, the share that are duplicates (the LLM then judges them).
    precision: sent.length === 0 ? 1 : round(dupsSent / sent.length),
    recall: passed((s) => s.label === "duplicate"),
  };
}

// The gate. The 1536 gate's rule, read from the formula: a pair sharing no name word and no role
// must reach cosine 0.6 (near-paraphrase on text-embedding-3-small), while a same-role pair needs
// only cosine 0.3. On Titan no gate reproduces that: a same-role unrelated pair blends as high as a
// duplicate (the tables in README.md). So the 1024 gate follows a different, narrower rule: keep
// every labelled duplicate and drop the pairs that share nothing, by the widest margin, i.e. the
// midpoint of (max blend of an unrelated pair with heuristic 0, min duplicate blend), rounded to
// 0.01. If those overlap, recall wins: the min duplicate blend, rounded down. Pairs that share a
// role or relationship are left to the top-20 ranking and the LLM; the roster rows record that.
function deriveGate(scores: PairScore[], w: Weights) {
  const unrelatedCeiling = Math.max(...scores.filter((s) => s.label === "unrelated" && s.heuristic === 0).map((s) => blendOf(s, w)));
  const duplicateFloor = Math.min(...scores.filter((s) => s.label === "duplicate").map((s) => blendOf(s, w)));
  const separated = duplicateFloor > unrelatedCeiling;
  const gate = separated
    ? Math.round(((unrelatedCeiling + duplicateFloor) / 2) * 100) / 100
    : Math.floor(duplicateFloor * 100 + 1e-9) / 100;
  return {
    rule: separated
      ? `gate = round(midpoint(max heuristic-0 unrelated blended ${round(unrelatedCeiling)}, min duplicate blended ${round(duplicateFloor)}), 0.01)`
      : `populations overlap: gate = floor(min duplicate blended ${round(duplicateFloor)}, 0.01)`,
    separated,
    unrelatedCeiling: round(unrelatedCeiling),
    duplicateFloor: round(duplicateFloor),
    gate,
  };
}

function gateReport(kind: keyof typeof roster, scores: PairScore[], portedTitanGate: number) {
  const derived = deriveGate(scores, chosenWeights);
  const byLabel = (keep: (s: PairScore) => boolean, value: (s: PairScore) => number) => summary(scores.filter(keep).map(value));
  const classes = {
    duplicate: (s: PairScore) => s.label === "duplicate",
    related: (s: PairScore) => s.label === "related",
    unrelatedHeuristicZero: (s: PairScore) => s.label === "unrelated" && s.heuristic === 0,
    unrelatedSharedHeuristic: (s: PairScore) => s.label === "unrelated" && s.heuristic > 0,
  };
  const table = (value: (s: PairScore) => number) =>
    Object.fromEntries(Object.entries(classes).map(([k, keep]) => [k, byLabel(keep, value)]));
  return {
    pairs: Object.fromEntries(Object.entries(classes).map(([k, keep]) => [k, scores.filter(keep).length])),
    distributions: {
      cosine: table((s) => s.cosine),
      heuristic: table((s) => s.heuristic),
      blendedAtChosenWeights: table((s) => blendOf(s, chosenWeights)),
      blendedAtPortedWeights: table((s) => blendOf(s, PORTED_WEIGHTS)),
    },
    weights: chosenWeights,
    ...derived,
    atGate: gateAt(scores, derived.gate, chosenWeights),
    atPortedGate: gateAt(scores, PORTED_DUPLICATE_GATE, PORTED_WEIGHTS),
    roster: {
      atGate: rosterAt(kind, derived.gate, chosenWeights),
      // The first 1024 proposal: the 1536 weights with a gate lowered to the pairwise midpoint.
      atPortedWeightsLowGate: rosterAt(kind, portedTitanGate, PORTED_WEIGHTS),
      atPortedGate: rosterAt(kind, PORTED_DUPLICATE_GATE, PORTED_WEIGHTS),
    },
    sweep: Array.from({ length: 31 }, (_, i) => gateAt(scores, (10 + i) / 100, chosenWeights)),
  };
}

/** Coordinates in the span of `vs`, by Gram-Schmidt: every pairwise dot product is preserved. */
function projectToSpan(vs: number[][]): number[][] {
  const basis: number[][] = [];
  for (const v of vs) {
    const r = [...v];
    for (const q of basis) {
      const c = dot(r, q);
      for (let i = 0; i < r.length; i++) r[i]! -= c * q[i]!;
    }
    const n = Math.sqrt(dot(r, r));
    if (n > 1e-9) basis.push(r.map((x) => x / n));
  }
  return vs.map((v) => basis.map((q) => dot(v, q)));
}

const report = {
  model: BEDROCK_EMBED_MODEL,
  dimensions: EMBED_DIMENSIONS,
  normalize: true,
  margin: MARGIN,
  archetype,
  blend: {
    rule: "smallest cosine weight in the sweep at which the part and person rosters together keep the most labelled duplicates in their top 20 (no gate)",
    sweep: weightSweep,
    chosen: chosenWeights,
  },
  partDuplicates: gateReport("parts", partPairScores, 0.13),
  personDuplicates: gateReport("persons", personPairScores, 0.14),
  // Per-item scores, so titan-similarity-thresholds.test.ts can replay every decision offline
  // against the constants in the source. Heuristics are NOT stored: the test recomputes them from
  // fixture.json with the stages' own functions, so a heuristic change is caught too.
  replay: {
    archetype: archetypeScores.map((s) => ({ id: s.id, nearest: s.nearest, similarity: round(s.similarity, 4) })),
    partPairs: partPairScores.map((s) => ({ id: s.id, cosine: round(s.cosine, 4) })),
    personPairs: personPairScores.map((s) => ({ id: s.id, cosine: round(s.cosine, 4) })),
  },
};

console.log(JSON.stringify({ ...report, replay: undefined }, null, 2));

if (WRITE) {
  writeFileSync(RESULTS, `${JSON.stringify(report, null, 2)}\n`);
  // The corpus and a few probes for archetype-floor.integration.test.ts, which runs the real
  // nearestArchetype SQL (halfvec rounding and all) on embedding_1024. The rosters, projected onto
  // their own span (32 and 35 coordinates instead of 1024, every cosine kept), for the unit test's
  // whole-roster replay through selectCandidatePairs.
  const r5 = (v: number[]) => v.map((x) => Number(x.toFixed(5)));
  const projected = (ids: string[], vs: number[][]) => projectToSpan(vs).map((v, i) => ({ id: ids[i]!, vector: r5(v) }));
  const regression = {
    _note: "Titan V2 (1024, normalize) vectors of SYNTHETIC fixture.json text and the public archetype corpus, written by run.ts --write. No text is stored here. partRoster and personRoster are the fixture's parts and persons projected onto their own span: fewer coordinates, the same pairwise cosines.",
    model: BEDROCK_EMBED_MODEL,
    dimensions: EMBED_DIMENSIONS,
    corpus: fixture.corpus.map((c) => ({ name: c.name, vector: r5(vec(corpusText(c))) })),
    probes: fixture.archetypeProbes
      .filter((p) => REGRESSION_PROBES.includes(p.id))
      .map((p) => ({ id: p.id, expect: p.expect, vector: r5(vec(probeText(p))) })),
    partRoster: projected(fixture.parts.map((p) => p.id), roster.parts.vectors),
    personRoster: projected(fixture.persons.map((p) => p.id), roster.persons.vectors),
  };
  writeFileSync(REGRESSION, `${JSON.stringify(regression)}\n`);
  console.error(`wrote ${RESULTS} and ${REGRESSION}`);
}
