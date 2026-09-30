// Per-provider pass rate, tokens and cost from a promptfoo results file (GOO-871).
//
//   npx promptfoo@latest eval -c <config> -o results.json
//   node providers/cost-report.mjs results.json
//
// promptfoo's own Bedrock cost column is wrong for several candidates (on 2026-09-30 it priced
// Mistral Large 3 about 8x too high and DeepSeek V3.2 and Ministral 3 at zero). So a
// provider whose label carries "$<input>/$<output>" (USD per 1M tokens, as every entry in
// bedrock-candidates.yaml does) is priced from its label; any other provider, such as the
// gateway baseline, keeps promptfoo's figure, marked "(promptfoo)".
import { readFileSync } from "node:fs";

const PRICE_IN_LABEL = /\$(\d+(?:\.\d+)?)\/\$(\d+(?:\.\d+)?)/;
const PER_MILLION = 1_000_000;
const ERROR_FAILURE = 2;

function readResults(path) {
  if (!path) throw new Error("usage: node providers/cost-report.mjs <promptfoo results.json>");
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  const rows = parsed?.results?.results;
  if (!Array.isArray(rows)) throw new Error(`${path} is not a promptfoo results file (-o *.json)`);
  return rows;
}

function summarise(rows) {
  const byProvider = new Map();
  for (const row of rows) {
    const name = row.provider?.label || row.provider?.id || "unknown";
    const prev = byProvider.get(name) ?? { runs: 0, passed: 0, errors: 0, input: 0, output: 0, promptfooCost: 0 };
    const usage = row.response?.tokenUsage ?? {};
    byProvider.set(name, {
      runs: prev.runs + 1,
      passed: prev.passed + (row.success ? 1 : 0),
      // promptfoo ResultFailureReason: 1 = an assertion failed, 2 = the call itself errored.
      errors: prev.errors + (row.failureReason === ERROR_FAILURE ? 1 : 0),
      input: prev.input + (usage.prompt ?? 0),
      output: prev.output + (usage.completion ?? 0),
      promptfooCost: prev.promptfooCost + (row.cost ?? 0),
    });
  }
  return byProvider;
}

function costOf(name, totals) {
  const price = name.match(PRICE_IN_LABEL);
  if (!price) return `${totals.promptfooCost.toFixed(5)} (promptfoo)`;
  const usd = (totals.input * Number(price[1]) + totals.output * Number(price[2])) / PER_MILLION;
  return usd.toFixed(5);
}

const summary = summarise(readResults(process.argv[2]));
const header = ["provider", "pass", "errors", "input tok", "output tok", "usd"];
const lines = [...summary.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([name, t]) => [name, `${t.passed}/${t.runs}`, t.errors, t.input, t.output, costOf(name, t)]);
for (const line of [header, ...lines]) console.log(line.join("\t"));
