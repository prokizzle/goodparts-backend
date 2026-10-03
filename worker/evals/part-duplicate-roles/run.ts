/**
 * Part duplicate eval across IFS roles (GOO-940).
 *
 *   cd backend/worker
 *   AWS_PROFILE=bedrock node evals/part-duplicate-roles/run.ts             # report only
 *   AWS_PROFILE=bedrock node evals/part-duplicate-roles/run.ts --write     # also refresh results.json
 *
 * Asks the production analyze model whether each fixture pair is the same part, with the stage's
 * own system prompt (DUPLICATE_SYSTEM), user message (buildDuplicateUser), temperature (0.1) and
 * confidence threshold (LLM_CONFIDENCE_THRESHOLD), in batches of MAX_PAIRS (the stage's pair cap).
 * A pair is "suggested" when the model says isDuplicate at or above the threshold.
 *
 *   before: every pair goes to the model, as the stage did before GOO-940.
 *   after:  mayBeMergeSuggested runs first, as selectCandidatePairs now does; a refused pair is
 *           never suggested, and only the rest go to the model.
 *
 * The roster block is left out: it lists only parts the user corrected, and these synthetic users
 * corrected none. The embedding gate and the top-20 ranking are left out too, so this measures the
 * decision on a pair once it reaches the model, not candidate selection.
 *
 * DATA: fixture.json is synthetic and is the only text this sends to Bedrock (evals/README.md:
 * never real journal text). Nothing here logs a part's text: only ids, groups and numbers.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const WRITE = process.argv.includes("--write");
const REPEATS = 3;
const MAX_PAIRS = 20;

type Group = "same_role_duplicate" | "same_role_distinct" | "cross_role_distinct" | "cross_role_duplicate" | "crisis";
interface Part { id: string; name: string; role: string; description: string }
interface Pair { id: string; a: string; b: string; label: "duplicate" | "distinct"; group: Group }
const fixture = JSON.parse(readFileSync(join(HERE, "fixture.json"), "utf8")) as { parts: Part[]; pairs: Pair[] };
const parts = new Map(fixture.parts.map((p) => [p.id, p]));

// config.ts reads its env at import: route to Bedrock and satisfy the one required value. No
// database is opened.
process.env.LLM_PROVIDER = "bedrock";
process.env.DATABASE_URL ??= "postgres://unused@127.0.0.1:1/unused";
const { createHttpLlmPort } = await import("../../src/llm/http-port.ts");
const { bedrockAdapterConfig } = await import("../../src/llm/bedrock.ts");
const { config } = await import("../../src/config.ts");
const { DUPLICATE_SYSTEM, LLM_CONFIDENCE_THRESHOLD, buildDuplicateUser, parseDuplicateResults } = await import(
  "../../src/stages/detect-duplicates.ts"
);
const { mayBeMergeSuggested } = await import("../../src/stages/part-merge-eligibility.ts");
const { resultsListBudget } = await import("../../src/util.ts");
const port = createHttpLlmPort(bedrockAdapterConfig);
const model = config.models.analyze;

const asDup = (p: Part) => ({
  id: p.id, name: p.name, canonical_name: p.name.toLowerCase(), role_category: p.role,
  description: p.description, frequency: 1, embedding: null, embedding_hash: null,
});

/** The model's verdict per pair id: suggested or not. Batches keep the fixture order. */
async function judge(pairs: Pair[]): Promise<Map<string, boolean>> {
  const verdicts = new Map<string, boolean>();
  for (let i = 0; i < pairs.length; i += MAX_PAIRS) {
    const batch = pairs.slice(i, i + MAX_PAIRS);
    const candidates = batch.map((p) => ({ a: asDup(parts.get(p.a)!), b: asDup(parts.get(p.b)!), score: 1 }));
    const raw = await port.chat({
      model,
      system: DUPLICATE_SYSTEM,
      user: buildDuplicateUser(candidates as never),
      temperature: 0.1,
      maxTokens: resultsListBudget(MAX_PAIRS),
      json: true,
    });
    const results = parseDuplicateResults(raw);
    batch.forEach((p, j) => {
      const r = results.find((x) => x.pair === j);
      verdicts.set(p.id, !!r && r.isDuplicate && r.confidence >= LLM_CONFIDENCE_THRESHOLD);
    });
  }
  return verdicts;
}

/** Deterministic shuffle per run, so batches mix groups and differ across repeats. */
function shuffled<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

const eligible = (p: Pair) => mayBeMergeSuggested(asDup(parts.get(p.a)!), asDup(parts.get(p.b)!));
const GROUPS: Group[] = ["same_role_duplicate", "same_role_distinct", "cross_role_distinct", "cross_role_duplicate", "crisis"];

const runs: { condition: "before" | "after"; repeat: number; suggested: Record<string, boolean> }[] = [];
for (let repeat = 0; repeat < REPEATS; repeat++) {
  const order = shuffled(fixture.pairs, 1000 + repeat);
  const before = await judge(order);
  const sent = order.filter(eligible);
  const judged = await judge(sent);
  const after = new Map(order.map((p) => [p.id, judged.get(p.id) ?? false]));
  runs.push({ condition: "before", repeat, suggested: Object.fromEntries(before) });
  runs.push({ condition: "after", repeat, suggested: Object.fromEntries(after) });
  console.log(`repeat ${repeat + 1}/${REPEATS}: ${order.length} pairs before, ${sent.length} after the rule`);
}

const summary: Record<string, Record<string, { suggested: number; total: number; rate: number }>> = {};
for (const condition of ["before", "after"] as const) {
  summary[condition] = {};
  for (const group of GROUPS) {
    const ids = fixture.pairs.filter((p) => p.group === group).map((p) => p.id);
    const these = runs.filter((r) => r.condition === condition);
    const suggested = these.reduce((n, r) => n + ids.filter((id) => r.suggested[id]).length, 0);
    const total = ids.length * these.length;
    summary[condition]![group] = { suggested, total, rate: total ? Math.round((suggested / total) * 1000) / 1000 : 0 };
  }
}

console.log(`\nmodel ${model}, threshold ${LLM_CONFIDENCE_THRESHOLD}, ${REPEATS} repeats; suggested / judged`);
for (const group of GROUPS) {
  const b = summary.before![group]!;
  const a = summary.after![group]!;
  console.log(`${group.padEnd(22)} before ${String(b.suggested).padStart(3)}/${b.total} (${(b.rate * 100).toFixed(1)}%)   after ${String(a.suggested).padStart(3)}/${a.total} (${(a.rate * 100).toFixed(1)}%)`);
}

if (WRITE) {
  writeFileSync(
    join(HERE, "results.json"),
    JSON.stringify({ date: new Date().toISOString().slice(0, 10), model, threshold: LLM_CONFIDENCE_THRESHOLD, repeats: REPEATS, summary, runs }, null, 1) + "\n",
  );
  console.log("\nwrote results.json");
}
