import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { sql } from "../db.ts";
import { loadReviewEvidence } from "../reclassify-parts.ts";

/**
 * Decision 031 step 9b (GOO-1120): the reclassification pass shows the model the part's opened
 * text and quotes, never only the plaintext columns.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
const withKeys = { enabled: true, keysFor: async () => keys };
let queries: string[];

function install(part: Record<string, unknown> | null, quotes: Record<string, unknown>[]): void {
  queries = [];
  (sql as unknown as Mock).mockImplementation((strings: TemplateStringsArray) => {
    const text = strings.join("?");
    queries.push(text);
    if (text.includes("from public.parts p")) return Promise.resolve(part === null ? [] : [part]);
    if (text.includes("from public.entry_parts ep")) return Promise.resolve(quotes);
    return Promise.resolve([]);
  });
}

beforeEach(() => vi.clearAllMocks());

describe("loadReviewEvidence", () => {
  it("opens the part's name, description and summary, and its quotes", async () => {
    install(
      {
        id: "p1",
        user_id: USER_A,
        name: "stale",
        name_enc: sealText(keys, { table: "parts", column: "name" }, "The Critic"),
        role_category: "MANAGER",
        description: null,
        description_enc: sealText(keys, { table: "parts", column: "description" }, "sealed note"),
        summary: "plain profile",
        summary_enc: null,
      },
      [
        { quote: "stale", quote_enc: sealText(keys, { table: "entry_parts", column: "quote" }, "sealed quote") },
        { quote: "plain quote", quote_enc: null },
      ],
    );
    const evidence = await loadReviewEvidence("p1", withKeys);
    expect(evidence).toEqual({
      part: {
        id: "p1",
        user_id: USER_A,
        name: "The Critic",
        role_category: "MANAGER",
        description: "sealed note",
        summary: "plain profile",
      },
      quotes: ["sealed quote", "plain quote"],
    });
    const partQuery = queries.find((q) => q.includes("from public.parts p"));
    expect(partQuery).toMatch(/p\.name_enc/);
    expect(partQuery).toMatch(/p\.description_enc/);
    expect(partQuery).toMatch(/p\.summary_enc/);
    const quoteQuery = queries.find((q) => q.includes("from public.entry_parts ep"));
    expect(quoteQuery).toMatch(/ep\.quote_enc/);
    expect(quoteQuery).toMatch(/ep\.quote is not null or ep\.quote_enc is not null/);
  });

  it("drops a quote that is sealed, does not open and has no plaintext", async () => {
    const other = KeySet.fromDek(new Uint8Array(32).fill(7), USER_A, 1);
    install(
      { id: "p1", user_id: USER_A, name: "Critic", role_category: "MANAGER", description: null, summary: null },
      [{ quote: null, quote_enc: sealText(other, { table: "entry_parts", column: "quote" }, "x") }, { quote: "kept" }],
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await loadReviewEvidence("p1", withKeys))?.quotes).toEqual(["kept"]);
  });

  it("is null when the part is no longer reviewable", async () => {
    install(null, []);
    expect(await loadReviewEvidence("p1")).toBeNull();
  });
});
