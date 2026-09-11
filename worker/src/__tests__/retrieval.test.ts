import { describe, it, expect } from "vitest";
import { retrieveSimilarEntries } from "../retrieval.ts";

// These cover the guards that run BEFORE any database call, so they need no connection.
// The SQL itself (uuid[] exclusion, distance ordering, the transaction GUC) has no
// automated cover in this repo — worker queries are only exercised by hand, unlike the
// database-side functions the pgTAP suite tests. It was a hand-run probe against the
// local stack that caught the empty-exclusion bug this file's second case now pins the
// shape of; a real integration layer for worker SQL would be worth having.
describe("retrieveSimilarEntries guards", () => {
  it("returns nothing when there is no query vector, without querying", async () => {
    // The caller passes ctx.embedding, which is absent when the embed stage failed or the
    // transcript was empty. That must degrade to "no similarity", never to an error.
    await expect(retrieveSimilarEntries("user", [], ["id"], 5)).resolves.toEqual([]);
  });

  it("returns nothing for a non-positive limit, without querying", async () => {
    await expect(retrieveSimilarEntries("user", [0.1, 0.2], [], 0)).resolves.toEqual([]);
    await expect(retrieveSimilarEntries("user", [0.1, 0.2], [], -1)).resolves.toEqual([]);
  });
});
