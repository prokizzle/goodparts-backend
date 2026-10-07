// GOO-955: offline re-score of results.json under cheaper gates (repeat agreement,
// undirected symmetric types, both orientations). No model calls.
//   node evals/system-view-relationships/tightening.mjs evals/system-view-relationships
import { readFileSync } from "node:fs";
const D = process.argv[2];
const fx = JSON.parse(readFileSync(`${D}/fixture.json`, "utf8")).cases;
const { runs } = JSON.parse(readFileSync(`${D}/results.json`, "utf8"));
const c = (s) => s.toLowerCase().replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, " ").trim();
const TYPES = ["protective", "triggering", "polarized", "blended", "supportive"];
const SYM = new Set(["polarized", "blended"]);
const dkey = (a, b, t) => `${c(a)}|${c(b)}|${t}`;
const ukey = (a, b, t) => `${[c(a), c(b)].sort().join("|")}|${t}`;
const pair = (a, b) => [c(a), c(b)].sort().join("|");
const byCase = Object.fromEntries(fx.map((x) => [x.id, x]));

function score({ floor, sym = false, minRepeats = 1, bothDirs = false }) {
  const out = {};
  for (const type of TYPES) {
    let tp = 0, pred = 0, exp = 0;
    for (const tc of fx) {
      if (tc.expectedSourceEntries < floor && floor > 1) { continue; }
      const K = sym && SYM.has(type) ? ukey : dkey;
      const supported = new Set(tc.expected.map((e) => pair(e[0], e[1])));
      const expKeys = new Set(tc.expected.filter((e) => e[2] === type).map((e) => K(...e)));
      const myRuns = runs.filter((r) => r.caseId === tc.id);
      // count in how many repeats each key appears
      const counts = new Map(); const dirs = new Map();
      for (const r of myRuns) {
        const seen = new Set();
        for (const e of r.predicted.filter((e) => e[2] === type && (floor === 1 || supported.has(pair(e[0], e[1]))))) {
          const k = K(...e); seen.add(k);
          const ds = dirs.get(k) ?? new Set(); ds.add(dkey(...e)); dirs.set(k, ds);
        }
        for (const k of seen) counts.set(k, (counts.get(k) ?? 0) + 1);
      }
      // per-repeat scoring, keeping only keys that pass the agreement filters
      for (const r of myRuns) {
        const keys = new Set(r.predicted.filter((e) => e[2] === type && (floor === 1 || supported.has(pair(e[0], e[1])))).map((e) => K(...e)));
        for (const k of keys) {
          if ((counts.get(k) ?? 0) < minRepeats) continue;
          if (bothDirs && (dirs.get(k)?.size ?? 0) < 2) continue;
          pred++; if (expKeys.has(k)) tp++;
        }
        exp += expKeys.size;
      }
    }
    const p = pred ? tp / pred : null;
    out[type] = `${tp}/${pred} ${p === null ? "n/a" : (p * 100).toFixed(0) + "%"} R${exp ? ((tp / exp) * 100).toFixed(0) : "-"}%${p !== null && p >= 0.9 && pred >= 10 ? " CLEAR" : ""}`;
  }
  return out;
}
const variants = [
  ["floor2 baseline", { floor: 2 }],
  ["floor3", { floor: 3 }],
  ["floor2 + repeat-agree>=2/3", { floor: 2, minRepeats: 2 }],
  ["floor2 + repeat-agree 3/3", { floor: 2, minRepeats: 3 }],
  ["floor3 + repeat-agree>=2/3", { floor: 3, minRepeats: 2 }],
  ["floor2 undirected sym", { floor: 2, sym: true }],
  ["floor2 undirected + both dirs seen", { floor: 2, sym: true, bothDirs: true }],
  ["floor1 + repeat-agree 3/3", { floor: 1, minRepeats: 3 }],
  ["floor1 undirected sym", { floor: 1, sym: true }],
  ["floor2 undirected + repeat>=2/3", { floor: 2, sym: true, minRepeats: 2 }],
  ["floor2 undirected + repeat 3/3", { floor: 2, sym: true, minRepeats: 3 }],
  ["floor3 undirected", { floor: 3, sym: true }],
];
console.log("\nvariant | protective | polarized | supportive | blended | triggering");
for (const [name, v] of variants) { const s = score(v); console.log(`${name} | ${s.protective} | ${s.polarized} | ${s.supportive} | ${s.blended} | ${s.triggering}`); }
