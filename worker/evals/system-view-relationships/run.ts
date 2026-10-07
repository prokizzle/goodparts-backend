/**
 * GOO-951: measure relationship-edge precision on the production mapper prompt/model.
 *
 *   cd backend/worker
 *   AWS_PROFILE=bedrock node evals/system-view-relationships/run.ts
 *   AWS_PROFILE=bedrock node evals/system-view-relationships/run.ts --write
 *
 * Inputs are synthetic labels and part names only. The model receives exactly the part-name
 * list the production mapping stage sends; expected edges are held out as evaluation labels.
 */
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const WRITE = process.argv.includes("--write");
const SUMMARIZE = process.argv.includes("--summarize");
const REPEATS = 3;
const PRECISION_BAR = 0.9;
const MIN_PREDICTIONS = 10;
const TYPES = ["protective", "triggering", "polarized", "blended", "supportive"] as const;
type EdgeType = (typeof TYPES)[number];
type Edge = [string, string, EdgeType];
// Predictions also keep the model's strength so a confidence threshold can be tested offline.
type PredictedEdge = [string, string, EdgeType, number];
// "Two parts in opposition" has no direction: score polarized as an unordered pair (GOO-955).
const UNDIRECTED_TYPES: ReadonlySet<EdgeType> = new Set(["polarized"]);
interface EvalCase { id: string; parts: string[]; expected: Edge[]; expectedSourceEntries: number }
const fixture = JSON.parse(readFileSync(join(HERE, "fixture.json"), "utf8")) as { cases: EvalCase[] };

// The stage module requires the same harmless config value as the other offline eval scripts;
// this runner does not create a database client or make a database connection.
process.env.LLM_PROVIDER = "bedrock";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
const { config } = await import("../../src/config.ts");
const { createHttpLlmPort } = await import("../../src/llm/http-port.ts");
const { bedrockAdapterConfig } = await import("../../src/llm/bedrock.ts");
const { MAPPING_SYSTEM_PROMPT, parseRelationships } = await import("../../src/stages/map-relationships.ts");
const { canonicalize } = await import("../../src/util.ts");
const model = config.models.analyze;
const port = createHttpLlmPort(bedrockAdapterConfig);
const key = (source: string, target: string, type: EdgeType) => {
  const ends = [canonicalize(source), canonicalize(target)];
  if (UNDIRECTED_TYPES.has(type)) ends.sort();
  return `${ends[0]}|${ends[1]}|${type}`;
};
const pairKey = (source: string, target: string) => [canonicalize(source), canonicalize(target)].sort().join("|");

interface RunRecord { caseId: string; repeat: number; predicted: Edge[] | PredictedEdge[] }
const runs: RunRecord[] = SUMMARIZE
  ? (JSON.parse(readFileSync(join(HERE, "results.json"), "utf8")) as { runs: RunRecord[] }).runs
  : [];
if (!SUMMARIZE) {
 for (let repeat = 0; repeat < REPEATS; repeat++) {
  for (const testCase of fixture.cases) {
    const raw = await port.chat({
      model,
      system: MAPPING_SYSTEM_PROMPT,
      user: `IFS parts the user has surfaced across their journaling: ${testCase.parts.join(", ")}`,
      temperature: 0.2,
      maxTokens: 1024,
      json: true,
    });
    const names = new Map(testCase.parts.map((part) => [canonicalize(part), part]));
    const parsed = parseRelationships(raw).relationships;
    const predicted = parsed.flatMap((edge): PredictedEdge[] => {
      const source = names.get(canonicalize(edge.sourceName));
      const target = names.get(canonicalize(edge.targetName));
      return source && target && TYPES.includes(edge.type as EdgeType)
        ? [[source, target, edge.type as EdgeType, edge.strength]]
        : [];
    });
    runs.push({ caseId: testCase.id, repeat, predicted });
    if (WRITE) {
      writeFileSync(join(HERE, "results.partial.json"), `${JSON.stringify({ model, runs }, null, 2)}\n`);
    }
    console.log(`repeat ${repeat + 1}/${REPEATS}: ${testCase.id} returned ${predicted.length} edges`);
  }
}
}

const metricEntries = TYPES.map((type) => {
  let truePositives = 0;
  let predictions = 0;
  let expected = 0;
  for (const run of runs) {
    const testCase = fixture.cases.find((item) => item.id === run.caseId)!;
    const expectedKeys = new Set(testCase.expected.filter((edge) => edge[2] === type).map((edge) => key(edge[0], edge[1], edge[2])));
    const predictedKeys = new Set(run.predicted.filter((edge) => edge[2] === type).map((edge) => key(edge[0], edge[1], edge[2])));
    predictions += predictedKeys.size;
    truePositives += [...predictedKeys].filter((edgeKey) => expectedKeys.has(edgeKey)).length;
    expected += expectedKeys.size;
  }
  const precision = predictions === 0 ? null : Math.round((truePositives / predictions) * 1000) / 1000;
  const recall = expected === 0 ? null : Math.round((truePositives / expected) * 1000) / 1000;
  const clearsBar = precision !== null && predictions >= MIN_PREDICTIONS && precision >= PRECISION_BAR;
  return [type, { truePositives, predictions, expected, precision, recall, clearsBar }] as const;
});
const metrics = Object.fromEntries(metricEntries);
const sourceEntryFloorMetrics = [1, 2, 3].map((minimumSourceEntries) => {
  const byType = Object.fromEntries(TYPES.map((type) => {
    let truePositives = 0;
    let predictions = 0;
    let expected = 0;
    for (const run of runs) {
      const testCase = fixture.cases.find((item) => item.id === run.caseId)!;
      const expectedKeys = new Set(testCase.expected
        .filter((edge) => edge[2] === type && testCase.expectedSourceEntries >= minimumSourceEntries)
        .map((edge) => key(edge[0], edge[1], edge[2])));
      const supportedExpectedPairs = new Set(testCase.expected
        .filter(() => testCase.expectedSourceEntries >= minimumSourceEntries)
        .map((edge) => pairKey(edge[0], edge[1])));
      const predictedKeys = new Set(run.predicted
        .filter((edge) => edge[2] === type && (
          minimumSourceEntries === 1 || supportedExpectedPairs.has(pairKey(edge[0], edge[1]))
        ))
        .map((edge) => key(edge[0], edge[1], edge[2])));
      predictions += predictedKeys.size;
      truePositives += [...predictedKeys].filter((edgeKey) => expectedKeys.has(edgeKey)).length;
      expected += expectedKeys.size;
    }
    const precision = predictions === 0 ? null : Math.round((truePositives / predictions) * 1000) / 1000;
    const recall = expected === 0 ? null : Math.round((truePositives / expected) * 1000) / 1000;
    const clearsBar = precision !== null && predictions >= MIN_PREDICTIONS && precision >= PRECISION_BAR;
    return [type, { truePositives, predictions, expected, precision, recall, clearsBar }] as const;
  }));
  return { minimumSourceEntries, byType };
});

const summary = {
  date: new Date().toISOString().slice(0, 10),
  model,
  repeats: REPEATS,
  cases: fixture.cases.length,
  bar: { precisionAtLeast: PRECISION_BAR, minimumPredictions: MIN_PREDICTIONS },
  metrics,
  sourceEntryFloorMetrics,
  runs,
};
console.log(`\nmodel ${model}, ${REPEATS} repeats; precision bar >= ${PRECISION_BAR} with at least ${MIN_PREDICTIONS} predictions`);
for (const [type, metric] of metricEntries) {
  const precision = metric.precision === null ? "n/a" : `${(metric.precision * 100).toFixed(1)}%`;
  console.log(`${type.padEnd(12)} ${metric.truePositives}/${metric.predictions} precision ${precision}; recall ${metric.recall === null ? "n/a" : `${(metric.recall * 100).toFixed(1)}%`}; ${metric.clearsBar ? "SHOW BAR CLEARED" : "HIDE"}`);
}
console.log("\nPrecision when only expected edges with repeated synthetic source entries are eligible:");
for (const floor of sourceEntryFloorMetrics) {
  const parts = TYPES.map((type) => {
    const metric = floor.byType[type]!;
    return `${type} ${metric.truePositives}/${metric.predictions} (${metric.precision === null ? "n/a" : `${(metric.precision * 100).toFixed(1)}%`})${metric.clearsBar ? " SHOW" : " HIDE"}`;
  });
  console.log(`source entries >= ${floor.minimumSourceEntries}: ${parts.join("; ")}`);
}

if (WRITE) {
  writeFileSync(join(HERE, "results.json"), `${JSON.stringify(summary, null, 2)}\n`);
  try { unlinkSync(join(HERE, "results.partial.json")); } catch { /* no partial file */ }
  console.log("\nwrote results.json");
}
