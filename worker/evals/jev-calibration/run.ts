/**
 * Jev same-person calibration tables, offline (GOO-972).
 *
 *   cd backend/worker
 *   node evals/jev-calibration/run.ts                                  # shipped simulated answers
 *   node evals/jev-calibration/run.ts --answers path/to/recorded.json  # a recorded run
 *
 * No vendor call, no key, no database. There is no live mode: GOO-973 adds the typed client
 * behind a default-off flag, and a live run also needs a key and a DPA (GOO-957). Its recorded
 * answers, in this harness's JevAnswer shape, go in with --answers.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { report, type ExtraCase, type JevAnswer, type TitanFixture } from "./calibrate.ts";

const HERE = dirname(fileURLToPath(import.meta.url));

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function answersPath(argv: readonly string[]): string {
  const at = argv.indexOf("--answers");
  if (at === -1) return join(HERE, "simulated-responses.json");
  const path = argv[at + 1];
  if (!path) throw new Error("--answers needs a path");
  return resolve(path);
}

const argv = process.argv.slice(2);
if (argv.includes("--live")) {
  console.error("No live mode here: GOO-973 adds the client, and a live run needs a key and a DPA first.");
  process.exit(2);
}

process.stdout.write(
  report({
    titan: readJson<TitanFixture>(join(HERE, "../titan-similarity-thresholds/fixture.json")),
    extra: readJson<{ cases: ExtraCase[] }>(join(HERE, "cases.json")).cases,
    answers: readJson<{ _note?: string; answers: JevAnswer[] }>(answersPath(argv)),
  }),
);
