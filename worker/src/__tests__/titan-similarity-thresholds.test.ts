import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ARCHETYPE_SIMILARITY_FLOOR,
  ARCHETYPE_SIMILARITY_FLOOR_BY_WIDTH,
  ARCHETYPE_TITAN_SIMILARITY_FLOOR,
  passesFloor,
} from "../archetype-match.ts";
import { corpusEmbeddingText } from "../corpus-embeddings.ts";
import { BEDROCK_WIDTH } from "../embedding-width.ts";
import {
  BLEND_WEIGHTS,
  BLEND_WEIGHTS_BY_WIDTH,
  HEURISTIC_ONLY_GATE,
  PART_DUPLICATE_GATE,
  PART_DUPLICATE_GATE_BY_WIDTH,
  blendScore,
  heuristicScore as partHeuristic,
  passesCandidateGate,
  selectCandidatePairs as selectPartPairs,
  type DupPart,
} from "../stages/detect-duplicates.ts";
import {
  PERSON_DUPLICATE_GATE,
  PERSON_DUPLICATE_GATE_BY_WIDTH,
  heuristicScore as personHeuristic,
  selectCandidatePairs as selectPersonPairs,
  type DupPerson,
} from "../stages/detect-person-duplicates.ts";
import { isRenameCandidate } from "../stages/detect-rename-candidates.ts";
import { canonicalize } from "../util.ts";

/**
 * The replay measures the embedding gate and blend weights (GOO-880) on their own. The parts
 * stage's role and crisis rule (GOO-940) sits in the same function and would drop the fixture's
 * one cross-role duplicate (Runner / Escape Hatch) before the gate is reached, so it is switched
 * off here; part-merge-eligibility.test.ts covers it.
 */
const ALL_ELIGIBLE = () => true;

/**
 * The per-width similarity cut-offs (GOO-880), and an offline replay of the labelled synthetic set
 * evals/titan-similarity-thresholds measured them on.
 *
 * results.json carries every probe's nearest archetype and similarity and every pair's cosine,
 * measured on live Titan V2 (1024, normalize). The replay recomputes each decision from those
 * scores with the source's own constants and functions (passesFloor, heuristicScore, blendScore,
 * selectCandidatePairs), so moving a threshold, a blend weight or a heuristic in a way that breaks
 * the labelled set fails here, without Bedrock. regression-vectors.json carries the two synthetic
 * rosters (projected onto their own span, every cosine kept), so the whole-roster selection, top 20
 * and all, replays through the stage's selectCandidatePairs too. Moving a number on purpose means re-running the
 * eval, not editing the expectation.
 */

const EVAL = join(import.meta.dirname, "../../evals/titan-similarity-thresholds");
type Label = "duplicate" | "related" | "unrelated";
interface Fixture {
  corpus: { name: string; roleCategory: string; description: string }[];
  archetypeProbes: { id: string; name: string; description: string | null; expect: string[]; shape?: "rename-candidate" }[];
  parts: { id: string; name: string; role: string; description: string | null }[];
  partPairs: { id: string; a: string; b: string; label: Label }[];
  persons: { id: string; name: string; relationship: string | null }[];
  personPairs: { id: string; a: string; b: string; label: Label }[];
}
interface GateResult {
  gate: number;
  weights: { heuristic: number; embedding: number };
  atGate: { recall: number; unrelatedHeuristicZeroPassed: number; unrelatedSharedHeuristicPassed: number };
  roster: Record<"atGate" | "atPortedWeightsLowGate" | "atPortedGate", { duplicatesInTop: number; duplicates: number }>;
}
interface ShapeResult {
  precision: number;
  recall: number;
  negativeHints: number;
}
interface Results {
  dimensions: number;
  archetype: {
    floor: number;
    atFloor: Record<"all" | "renameCandidate" | "distinctName", ShapeResult>;
  };
  blend: { chosen: { heuristic: number; embedding: number } };
  partDuplicates: GateResult;
  personDuplicates: GateResult;
  replay: {
    archetype: { id: string; nearest: string; similarity: number }[];
    partPairs: { id: string; cosine: number }[];
    personPairs: { id: string; cosine: number }[];
  };
}

interface Regression {
  partRoster: { id: string; vector: number[] }[];
  personRoster: { id: string; vector: number[] }[];
}

const fixture = JSON.parse(readFileSync(join(EVAL, "fixture.json"), "utf8")) as Fixture;
const results = JSON.parse(readFileSync(join(EVAL, "results.json"), "utf8")) as Results;
const regression = JSON.parse(readFileSync(join(EVAL, "regression-vectors.json"), "utf8")) as Regression;
const TITAN_WEIGHTS = BLEND_WEIGHTS_BY_WIDTH[BEDROCK_WIDTH];
/**
 * The text-embedding-3-small (1536) values the retired gateway route ran on (GOO-887). The source
 * no longer carries them; they stay here as the "ported unchanged" baseline the replays below
 * hold the measured Titan values against.
 */
const LEGACY_1536 = Object.freeze({
  archetypeFloor: 0.55,
  partGate: 0.3,
  personGate: 0.3,
  weights: Object.freeze({ heuristic: 0.5, embedding: 0.5 }),
});
const GATEWAY_WEIGHTS = LEGACY_1536.weights;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("per-width thresholds (GOO-880)", () => {
  it("carries the measured Titan values only: the 1536 row went with the gateway (GOO-887)", () => {
    expect(ARCHETYPE_SIMILARITY_FLOOR_BY_WIDTH).toEqual({ [BEDROCK_WIDTH]: 0.38 });
    expect(PART_DUPLICATE_GATE_BY_WIDTH).toEqual({ [BEDROCK_WIDTH]: 0.19 });
    expect(PERSON_DUPLICATE_GATE_BY_WIDTH).toEqual({ [BEDROCK_WIDTH]: 0.22 });
    expect(BLEND_WEIGHTS_BY_WIDTH).toEqual({
      [BEDROCK_WIDTH]: { heuristic: 0.25, embedding: 0.75 },
    });
    // The heuristic-only path has no embedding to scale, so it is one value on both routes.
    expect(HEURISTIC_ONLY_GATE).toBe(0.3);
  });

  it("agrees with what the eval measured", () => {
    expect(results.dimensions).toBe(BEDROCK_WIDTH);
    expect(results.archetype.floor).toBe(ARCHETYPE_TITAN_SIMILARITY_FLOOR);
    expect(results.partDuplicates.gate).toBe(PART_DUPLICATE_GATE_BY_WIDTH[BEDROCK_WIDTH]);
    expect(results.personDuplicates.gate).toBe(PERSON_DUPLICATE_GATE_BY_WIDTH[BEDROCK_WIDTH]);
    expect(results.blend.chosen).toEqual(TITAN_WEIGHTS);
    expect(results.partDuplicates.weights).toEqual(TITAN_WEIGHTS);
    expect(results.personDuplicates.weights).toEqual(TITAN_WEIGHTS);
  });

  it("selects the Titan values at boot (1024, the only width)", () => {
    expect(ARCHETYPE_SIMILARITY_FLOOR).toBe(0.38);
    expect(PART_DUPLICATE_GATE).toBe(0.19);
    expect(PERSON_DUPLICATE_GATE).toBe(0.22);
    expect(BLEND_WEIGHTS).toEqual({ heuristic: 0.25, embedding: 0.75 });
    // Two parts sharing nothing at cosine 0.4 blend to 0.3 (0.75 x 0.4), past 0.19; at the
    // retired 1536 weights they blended to 0.2, short of that route's 0.3.
    expect(passesFloor(0.4)).toBe(true);
    expect(passesFloor(0.37)).toBe(false);
    const a = { id: "a", name: "A", canonical_name: "a", role_category: "MANAGER", description: null, frequency: 1, embedding: null, embedding_hash: null };
    const b = { ...a, id: "b", name: "B", canonical_name: "b", role_category: "EXILE" };
    expect(selectPartPairs([a, b], [unit(1), unit(0.4)], undefined, undefined, undefined, ALL_ELIGIBLE)).toHaveLength(1);
    expect(selectPartPairs([a, b], [unit(1), unit(0.4)], LEGACY_1536.partGate, LEGACY_1536.weights, undefined, ALL_ELIGIBLE)).toHaveLength(0);
  });
});

describe("passesFloor at each width", () => {
  it("admits 0.4 on Titan, which the retired text-embedding-3-small floor rejected", () => {
    expect(passesFloor(0.4, ARCHETYPE_SIMILARITY_FLOOR_BY_WIDTH[BEDROCK_WIDTH])).toBe(true);
    expect(passesFloor(0.4, LEGACY_1536.archetypeFloor)).toBe(false);
    expect(passesFloor(0.4)).toBe(true);
  });

  it("is inclusive at each width's floor and still refuses a broken similarity", () => {
    for (const floor of Object.values(ARCHETYPE_SIMILARITY_FLOOR_BY_WIDTH)) {
      expect(passesFloor(floor, floor)).toBe(true);
      expect(passesFloor(floor - 0.001, floor)).toBe(false);
      expect(passesFloor(Number.NaN, floor)).toBe(false);
      expect(passesFloor(Number.POSITIVE_INFINITY, floor)).toBe(false);
    }
  });
});

describe("passesCandidateGate", () => {
  it("gates a blend on the width's value and a heuristic-only score on 0.3", () => {
    const titan = PART_DUPLICATE_GATE_BY_WIDTH[BEDROCK_WIDTH];
    expect(passesCandidateGate(0.2, true, titan)).toBe(true);
    // The same 0.2 with no embeddings is the name + role heuristic alone: not Titan's to lower.
    expect(passesCandidateGate(0.2, false, titan)).toBe(false);
    expect(passesCandidateGate(0.3, false, titan)).toBe(true);
    expect(passesCandidateGate(0.2, true, LEGACY_1536.partGate)).toBe(false);
  });

  it("does not let a shared role alone pass the Titan gate", () => {
    // 0.25 x 0.3 = 0.075 from the role, so a same-role pair needs cosine 0.15 of its own; at the
    // 1536 weights the role alone gave 0.15 and the first Titan proposal (0.13) passed it outright.
    const a = dupPart("p-worrier");
    const b = dupPart("p-rules"); // both MANAGER, no shared name word
    const gate = PART_DUPLICATE_GATE_BY_WIDTH[BEDROCK_WIDTH];
    expect(selectPartPairs([a, b], [unit(1), unit(0)], gate, TITAN_WEIGHTS)).toHaveLength(0);
    expect(selectPartPairs([a, b], [unit(1), unit(0.17)], gate, TITAN_WEIGHTS)).toHaveLength(1);
  });

  it("leaves the no-embedding path identical at both widths", () => {
    const a = dupPart("p-worrier");
    const b = dupPart("p-anxiety"); // same role, no shared name word: heuristic 0.3
    for (const gate of Object.values(PART_DUPLICATE_GATE_BY_WIDTH)) {
      expect(selectPartPairs([a, b], [null, null], gate)).toHaveLength(1);
    }
    const c = dupPart("p-snack"); // different role: heuristic 0
    for (const gate of Object.values(PART_DUPLICATE_GATE_BY_WIDTH)) {
      expect(selectPartPairs([a, c], [null, null], gate)).toHaveLength(0);
    }
  });
});

describe("the fixture's corpus", () => {
  it("is the seeded archetype corpus, verbatim", () => {
    const migration = readFileSync(
      join(import.meta.dirname, "../../../supabase/migrations/20260806000004_seed_parts_corpus.sql"),
      "utf8",
    );
    expect(fixture.corpus).toHaveLength(22);
    for (const row of fixture.corpus) {
      const sqlText = (s: string) => `'${s.replaceAll("'", "''")}'`;
      expect(migration).toContain(`${sqlText(row.name)}, `);
      expect(migration).toContain(sqlText(row.description));
      expect(migration).toContain(`'${row.roleCategory}'`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Offline replay on Titan's measured scores.

describe("the archetype probes", () => {
  it("are rename candidates exactly where the fixture says so", () => {
    // detect-rename-candidates grounds only parts passing isRenameCandidate, so the probes the
    // floor is set on must be ones the stage would really embed.
    for (const p of fixture.archetypeProbes) {
      const candidate = isRenameCandidate({ id: p.id, name: p.name, canonical_name: canonicalize(p.name), role_category: "UNKNOWN", description: p.description });
      expect([p.id, candidate]).toEqual([p.id, p.shape === "rename-candidate"]);
    }
    const shaped = fixture.archetypeProbes.filter((p) => p.shape === "rename-candidate");
    expect(shaped.filter((p) => p.expect.length > 0).length).toBeGreaterThanOrEqual(fixture.corpus.length);
    expect(shaped.filter((p) => p.expect.length === 0).length).toBeGreaterThanOrEqual(15);
  });
});

describe("replay: the archetype floor on Titan's scores", () => {
  const probeOf = new Map(fixture.archetypeProbes.map((p) => [p.id, p]));
  const decide = (floor: number, shape?: "rename-candidate") => {
    const scores = results.replay.archetype.filter((s) => shape === undefined || probeOf.get(s.id)!.shape === shape);
    const hinted = scores.filter((s) => passesFloor(s.similarity, floor));
    const right = hinted.filter((s) => probeOf.get(s.id)!.expect.includes(s.nearest));
    const positives = scores.filter((s) => probeOf.get(s.id)!.expect.length > 0).length;
    return {
      hinted,
      right: right.length,
      recall: right.length / positives,
      precision: hinted.length === 0 ? 1 : right.length / hinted.length,
    };
  };
  const titanFloor = ARCHETYPE_SIMILARITY_FLOOR_BY_WIDTH[BEDROCK_WIDTH];

  it("replays every probe", () => {
    expect(results.replay.archetype.map((s) => s.id)).toEqual(fixture.archetypeProbes.map((p) => p.id));
  });

  it("writes no hint for a part that resembles no archetype, rename-shaped or not", () => {
    // The floor's reason to exist (archetype-match.ts): a nearest neighbour always exists.
    const { hinted } = decide(titanFloor);
    expect(hinted.filter((s) => probeOf.get(s.id)!.expect.length === 0)).toEqual([]);
    expect(results.archetype.atFloor.all.negativeHints).toBe(0);
  });

  it("keeps the measured right hints on the stage's real input, with no wrong one", () => {
    const { recall, precision } = decide(titanFloor, "rename-candidate");
    expect(precision).toBe(1);
    expect(recall).toBeGreaterThanOrEqual(results.archetype.atFloor.renameCandidate.recall - 1e-3);
    expect(recall).toBeGreaterThan(0.3);
  });

  it("keeps the measured share of right hints overall", () => {
    const { recall, precision } = decide(titanFloor);
    expect(recall).toBeGreaterThanOrEqual(results.archetype.atFloor.all.recall - 1e-3);
    expect(precision).toBeGreaterThanOrEqual(results.archetype.atFloor.all.precision - 1e-3);
  });

  it("would describe a contentless generic part as resembling an archetype at the first proposal, 0.33", () => {
    // rn-11, "Protector. A part that appeared in today's entry.", lands on Guarded Part at 0.349.
    const negatives = decide(0.33).hinted.filter((s) => probeOf.get(s.id)!.expect.length === 0);
    expect(negatives.map((s) => s.id)).toEqual(["rn-11"]);
  });

  it("would withhold nearly every hint if the 1536 floor were ported unchanged", () => {
    // The reason the floor is per width: Titan's right matches mostly sit below 0.55.
    expect(decide(LEGACY_1536.archetypeFloor).recall).toBeLessThan(0.15);
    expect(decide(LEGACY_1536.archetypeFloor, "rename-candidate").right).toBe(0);
  });

  it("is reproduced through the same text composition the stage embeds", () => {
    // detect-rename-candidates embeds a part as corpusEmbeddingText(name, description); the eval
    // did the same for probes. A change there changes every score above.
    expect(corpusEmbeddingText("The Judge", "A harsh voice.")).toBe("The Judge. A harsh voice.");
    expect(corpusEmbeddingText("the worry part", null)).toBe("the worry part");
  });
});

/** A 2-D unit vector at cosine `c` from [1, 0]: lets the real blendScore see a measured cosine. */
function unit(c: number): number[] {
  return [c, Math.sqrt(Math.max(0, 1 - c * c))];
}

function dupPart(id: string): DupPart {
  const p = fixture.parts.find((x) => x.id === id)!;
  return {
    id,
    name: p.name,
    canonical_name: canonicalize(p.name),
    role_category: p.role,
    description: p.description,
    frequency: 1,
    embedding: null,
    embedding_hash: null,
  };
}

function dupPerson(id: string): DupPerson {
  const p = fixture.persons.find((x) => x.id === id)!;
  return {
    id,
    name: p.name,
    canonical_name: canonicalize(p.name),
    relationship: p.relationship,
    frequency: 1,
    embedding: null,
    embedding_hash: null,
  };
}

describe.each([
  {
    stage: "parts",
    pairs: fixture.partPairs,
    cosines: results.replay.partPairs,
    byWidth: PART_DUPLICATE_GATE_BY_WIDTH,
    legacyGate: LEGACY_1536.partGate,
    measured: results.partDuplicates,
    heuristic: (a: string, b: string) => partHeuristic(dupPart(a), dupPart(b)),
    sent: (a: string, b: string, cos: number, gate: number, w: typeof TITAN_WEIGHTS) =>
      selectPartPairs([dupPart(a), dupPart(b)], [unit(1), unit(cos)], gate, w, undefined, ALL_ELIGIBLE).length === 1,
  },
  {
    stage: "persons",
    pairs: fixture.personPairs,
    cosines: results.replay.personPairs,
    byWidth: PERSON_DUPLICATE_GATE_BY_WIDTH,
    legacyGate: LEGACY_1536.personGate,
    measured: results.personDuplicates,
    heuristic: (a: string, b: string) => personHeuristic(dupPerson(a), dupPerson(b)),
    // Keep the per-pair replay on the blend gate; the whole-roster replay below exercises the
    // additional GOO-956 name-evidence filter through the production selector.
    sent: (a: string, b: string, cos: number, gate: number, w: typeof TITAN_WEIGHTS) =>
      blendScore(personHeuristic(dupPerson(a), dupPerson(b)), unit(1), unit(cos), w) >= gate,
  },
])("replay: the $stage duplicate gate on Titan's cosines", ({ pairs, cosines, byWidth, legacyGate, measured, heuristic, sent }) => {
  const cosineOf = new Map(cosines.map((c) => [c.id, c.cosine]));
  const passed = (keep: (p: (typeof pairs)[number]) => boolean, gate: number, w: typeof TITAN_WEIGHTS) =>
    pairs.filter((p) => keep(p) && sent(p.a, p.b, cosineOf.get(p.id)!, gate, w));
  const titan = byWidth[BEDROCK_WIDTH];
  const sharesNothing = (p: (typeof pairs)[number]) => p.label === "unrelated" && heuristic(p.a, p.b) === 0;
  const sharesRole = (p: (typeof pairs)[number]) => p.label === "unrelated" && heuristic(p.a, p.b) > 0;

  it("replays every pair", () => {
    expect(cosines.map((c) => c.id)).toEqual(pairs.map((p) => p.id));
  });

  it("sends every labelled duplicate to the LLM", () => {
    const duplicates = pairs.filter((p) => p.label === "duplicate");
    expect(passed((p) => p.label === "duplicate", titan, TITAN_WEIGHTS)).toEqual(duplicates);
    expect(measured.atGate.recall).toBe(1);
  });

  it("sends no unrelated pair that shares nothing", () => {
    expect(passed(sharesNothing, titan, TITAN_WEIGHTS)).toEqual([]);
    expect(measured.atGate.unrelatedHeuristicZeroPassed).toBe(0);
  });

  it("passes the measured share of unrelated pairs that share a role or relationship", () => {
    // No Titan gate separates these from the duplicates; the top-20 ranking and the LLM do. Pinned
    // so the fixture keeps them and a re-tune sees the share move.
    const shared = pairs.filter(sharesRole);
    expect(shared.length).toBeGreaterThanOrEqual(8);
    expect(passed(sharesRole, titan, TITAN_WEIGHTS).length / shared.length).toBeCloseTo(
      measured.atGate.unrelatedSharedHeuristicPassed,
      2,
    );
  });

  it("would drop duplicates before the LLM if the 1536 gate and weights were ported unchanged", () => {
    const duplicates = pairs.filter((p) => p.label === "duplicate").length;
    expect(passed((p) => p.label === "duplicate", legacyGate, GATEWAY_WEIGHTS).length).toBeLessThan(duplicates);
  });
});

describe.each([
  {
    stage: "parts",
    roster: regression.partRoster,
    pairs: fixture.partPairs,
    cosines: results.replay.partPairs,
    measured: results.partDuplicates,
    titanGate: PART_DUPLICATE_GATE_BY_WIDTH[BEDROCK_WIDTH],
    select: (gate: number, w: typeof TITAN_WEIGHTS) =>
      selectPartPairs(regression.partRoster.map((r) => dupPart(r.id)), regression.partRoster.map((r) => r.vector), gate, w, undefined, ALL_ELIGIBLE),
  },
  {
    stage: "persons",
    roster: regression.personRoster,
    pairs: fixture.personPairs,
    cosines: results.replay.personPairs,
    measured: results.personDuplicates,
    titanGate: PERSON_DUPLICATE_GATE_BY_WIDTH[BEDROCK_WIDTH],
    select: (gate: number, w: typeof TITAN_WEIGHTS) =>
      selectPersonPairs(regression.personRoster.map((r) => dupPerson(r.id)), regression.personRoster.map((r) => r.vector), gate, w),
  },
])("replay: the whole synthetic $stage roster through selectCandidatePairs", ({ roster, pairs, cosines, measured, titanGate, select }) => {
  const key = (a: string, b: string) => [a, b].sort().join("|");
  const duplicates = new Set(pairs.filter((p) => p.label === "duplicate").map((p) => key(p.a, p.b)));
  const keptAt = (gate: number, w: typeof TITAN_WEIGHTS) =>
    select(gate, w).filter((p) => duplicates.has(key(p.a.id, p.b.id))).length;

  it("carries the measured cosines (the projection keeps every pair's)", () => {
    const vectorOf = new Map(roster.map((r) => [r.id, r.vector]));
    for (const c of cosines) {
      const pair = pairs.find((p) => p.id === c.id)!;
      const [a, b] = [vectorOf.get(pair.a)!, vectorOf.get(pair.b)!];
      const cos = a.reduce((s, x, i) => s + x * b[i]!, 0) / Math.hypot(...a) / Math.hypot(...b);
      expect(cos).toBeCloseTo(c.cosine, 3);
    }
  });

  it("puts the measured number of duplicates in the LLM's top 20 at Titan's gate and weights", () => {
    expect(select(titanGate, TITAN_WEIGHTS)).toHaveLength(20);
    expect(keptAt(titanGate, TITAN_WEIGHTS)).toBeGreaterThanOrEqual(measured.roster.atGate.duplicatesInTop);
  });

  it("keeps more duplicates there than the 1536 weights do, whatever their gate", () => {
    // The reason the blend is per width: at 0.5 / 0.5 a shared role outranks Titan's semantic signal.
    expect(keptAt(titanGate, TITAN_WEIGHTS)).toBeGreaterThan(keptAt(LEGACY_1536.partGate, GATEWAY_WEIGHTS));
    expect(keptAt(titanGate, TITAN_WEIGHTS)).toBeGreaterThan(measured.roster.atPortedWeightsLowGate.duplicatesInTop);
  });
});

it("the part heuristic the replay uses is the stage's own", () => {
  // Pinned so a reader can see the replay does not restate the formula: same role, no shared word.
  expect(partHeuristic(dupPart("p-worrier"), dupPart("p-anxiety"))).toBeCloseTo(0.3, 10);
});
