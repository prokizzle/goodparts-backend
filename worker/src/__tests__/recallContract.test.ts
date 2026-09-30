import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
vi.mock("../db.ts", () => ({ sql: { begin: vi.fn() } }));
import { RECALL_MIN_EVIDENCE_ROWS, RECALL_PROVENANCE } from "../recallEvidence.ts";

/**
 * The worker's evidence reader and the recall-answer edge function share one contract (GOO-788):
 * backend/supabase/manifests/recall-contract.json, which scripts/generate-app-contracts.mjs copies
 * to the app and the function. The reader keeps its own constants (it is the vector reference and
 * has no caller), so this holds them equal to the manifest rather than letting them drift.
 */
const manifest = JSON.parse(
  readFileSync(new URL("../../../supabase/manifests/recall-contract.json", import.meta.url), "utf8"),
) as { provenance: string[]; minEntryEvidence: number };

describe("recall contract", () => {
  it("admits exactly the manifest's provenance", () => {
    expect([...RECALL_PROVENANCE]).toEqual(manifest.provenance);
  });

  it("needs the manifest's minimum of related entries", () => {
    expect(RECALL_MIN_EVIDENCE_ROWS).toBe(manifest.minEntryEvidence);
  });
});
