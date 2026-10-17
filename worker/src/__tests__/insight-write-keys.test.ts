import { beforeEach, describe, expect, it, vi } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

/**
 * GOO-1120 review: writeInsightTransaction reads the active insights' sealed titles under the
 * account lock (stageWriteFence) and the insights lock. Their keys are loaded before the
 * transaction begins, so no DynamoDB or KMS wait ever holds those locks.
 */

const h = vi.hoisted(() => ({ inTx: false, log: [] as string[], sealedTitle: null as Uint8Array | null }));

const DAYS = ["2026-09-01", "2026-09-05", "2026-09-10", "2026-09-15", "2026-09-20", "2026-09-25"];
const IDS = DAYS.map((_, i) => `e${i}`);

vi.mock("../db.ts", () => {
  const sql = vi.fn((strings: TemplateStringsArray): unknown => {
    // `sql(identifier)` is a fragment, not a query: hand it back to the template it goes into.
    if (!Array.isArray(strings)) return strings;
    const text = strings.join("?");
    h.log.push(h.inTx ? "tx-query" : "pool-query");
    if (text.includes("distinct key_version")) return Promise.resolve([{ key_version: 1 }]);
    return Promise.resolve([]);
  });
  return {
    sql: Object.assign(sql, {
      begin: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        h.inTx = true;
        h.log.push("begin");
        try {
          return await fn(tx);
        } finally {
          h.inTx = false;
          h.log.push("commit");
        }
      }),
    }),
  };
  async function tx(strings: TemplateStringsArray) {
    const text = strings.join("?");
    if (text.includes("from public.insights i")) {
      return [{
        id: "i1", title: "stale", title_enc: h.sealedTitle,
        priority: 3, created_at: "2026-09-26T00:00:00Z", carried_forward_at: null,
        read_at: "2026-09-26T00:00:00Z", entry_ids: IDS,
      }];
    }
    if (text.includes("insight_entries") || text.includes("from public.entries")) {
      return IDS.map((id, i) => ({ id, day: DAYS[i] }));
    }
    return [];
  }
});
vi.mock("../stages/entry-alive-fence.ts", () => ({ stageWriteFence: vi.fn(async () => true) }));
// The key copies are released after the transaction, thrown or not (GOO-1120 review).
vi.mock("../sealing/preload.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../sealing/preload.ts")>();
  return {
    ...real,
    preloadedOpenerDeps: vi.fn(async (...args: Parameters<typeof real.preloadedOpenerDeps>) => {
      const deps = await real.preloadedOpenerDeps(...args);
      return { ...deps, release: () => { h.log.push(h.inTx ? "release-in-tx" : "release"); deps.release(); } };
    }),
  };
});
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { gateThresholds } from "../stages/insight-gate.ts";
import { writeInsightTransaction } from "../stages/insight-write.ts";

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);

beforeEach(() => {
  h.inTx = false;
  h.log = [];
  h.sealedTitle = sealText(keys, { table: "insights", column: "title" }, "Evenings run long");
});

describe("writeInsightTransaction", () => {
  it("loads the title keys before the transaction, and none inside it", async () => {
    const keyLoads: boolean[] = [];
    const keysFor = vi.fn(async () => {
      keyLoads.push(h.inTx);
      h.log.push("key-load");
      return keys;
    });
    let titles: string[] = [];

    await writeInsightTransaction(
      { entryId: "entry-1", userId: USER_A },
      null,
      [],
      gateThresholds(IDS.length),
      async (_tx, keyInsights) => {
        titles = keyInsights;
      },
      { enabled: true, keysFor },
    );

    expect(keyLoads).toEqual([false]);
    expect(h.log.indexOf("key-load")).toBeLessThan(h.log.indexOf("begin"));
    // The title is opened for the plan, but key_insights is a plaintext column: it names the
    // stored plaintext title, never the opened one (decision 031, GOO-1120).
    expect(titles).toEqual(["stale"]);
    expect(h.log.slice(-2)).toEqual(["commit", "release"]);
  });

  it("releases the key copies when the transaction throws", async () => {
    const keysFor = vi.fn(async () => keys);
    await expect(
      writeInsightTransaction(
        { entryId: "entry-1", userId: USER_A },
        null,
        [],
        gateThresholds(IDS.length),
        async () => {
          throw new Error("write failed");
        },
        { enabled: true, keysFor },
      ),
    ).rejects.toThrow("write failed");
    expect(h.log.slice(-2)).toEqual(["commit", "release"]);
  });
});
