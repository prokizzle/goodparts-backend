/**
 * GOO-861: every path that can reach a model records which job made the call. Stages run
 * under the pipeline's llmContext with their queue as origin; jobs started outside a queue
 * (admin endpoints, the re-embed script) wrap themselves in runAsJob. Source-level, like
 * gateway-privacy-contract.test.ts: a new admin route or call site without a context fails here.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

describe("llm_calls origin coverage", () => {
  it("runs every admin job that can call a model under runAsJob", () => {
    const index = read("index.ts");
    for (const [route, job] of [
      ["/admin/backfill-part-summaries", "backfillPartSummaries"],
      ["/admin/backfill-corpus-embeddings", "backfillCorpusEmbeddings"],
      ["/admin/reclassify-part-categories", "reclassifyParts"],
    ]) {
      expect(index, route).toContain(`runAsJob("admin:${route.slice("/admin/".length)}", () => ${job}(`);
    }
  });
  it("gives queue work its queue as origin", () => {
    const pipeline = read("pipeline.ts");
    expect(pipeline).toMatch(/stage: stage\.name, entryId: ctx\.entryId, userId: ctx\.userId, origin: "entry_pipeline"/);
    expect(pipeline).toMatch(/stage: stage\.name, entryId: ctx\.entryId, userId: ctx\.userId, origin: "post_enrichment"/);
    expect(read("worker.ts")).toContain(`{ stage: "seeding_prompts", userId: m.userId, origin: "seed_prompts" }`);
  });
  it("marks the re-embed script as its own job", () => {
    expect(read("reembed.ts")).toContain(`runAsJob("script:reembed-1024"`);
  });
});
