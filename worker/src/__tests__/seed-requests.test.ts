import { beforeEach, describe, expect, it, vi } from "vitest";

const { queries, state, tag } = vi.hoisted(() => {
  const queries: { text: string; values: unknown[]; inTx: boolean }[] = [];
  const state = { rows: [] as unknown[] };
  const tag = (inTx: boolean) =>
    vi.fn((strings: TemplateStringsArray | string, ...values: unknown[]): unknown => {
      // postgres.js' identifier helper, tx("name"), comes back as a marker.
      if (typeof strings === "string") return { ident: strings };
      queries.push({ text: strings.join("?"), values, inTx });
      return Promise.resolve(state.rows);
    });
  return { queries, state, tag };
});
vi.mock("../db.ts", () => ({
  sql: Object.assign(tag(false), { begin: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(tag(true))) }),
}));

import { sql } from "../db.ts";
import { SEED_ARCHETYPE_LABELS, SEED_FOCUS_KEYS } from "../seed-prompt-hints.ts";
import { hintsFromKeys, readSeedRequest, retireSeedRequest } from "../seed-requests.ts";

/**
 * GOO-1137: a seed_prompts request's hints are keys in private.seed_prompt_requests, never text.
 * The worker turns them back into the labels the model has always been shown, and deletes the row
 * in the transaction that retires the message.
 */

const USER = "00000000-0000-4000-8000-0000000000a1";

beforeEach(() => {
  queries.length = 0;
  state.rows = [];
});

describe("hintsFromKeys", () => {
  it("gives every manifest archetype key its label, and a focus key itself", () => {
    // The generated copy of seed-prompt-hints.json (generate-app-contracts --check holds it to it).
    for (const [key, label] of Object.entries(SEED_ARCHETYPE_LABELS)) {
      expect(hintsFromKeys(key, null)).toEqual({ firstPart: label, focus: null });
    }
    for (const focus of SEED_FOCUS_KEYS) {
      expect(hintsFromKeys(null, focus)).toEqual({ firstPart: null, focus });
    }
  });

  it("reads anything else as no hint: a label, another list's key, a non-string", () => {
    expect(hintsFromKeys("Inner Critic", "Stress")).toEqual({ firstPart: null, focus: null });
    expect(hintsFromKeys("stress", "inner-critic")).toEqual({ firstPart: null, focus: null });
    expect(hintsFromKeys(7, ["self"])).toEqual({ firstPart: null, focus: null });
    expect(hintsFromKeys("constructor", "toString")).toEqual({ firstPart: null, focus: null });
  });
});

describe("readSeedRequest", () => {
  it("reads the user's row and maps its keys", async () => {
    state.rows = [{ archetype_key: "withdrawer", focus_key: "self" }];
    await expect(readSeedRequest(USER)).resolves.toEqual({ firstPart: "The Withdrawer", focus: "self" });
    expect(queries).toHaveLength(1);
    expect(queries[0]!.text).toMatch(/from private\.seed_prompt_requests/);
    expect(queries[0]!.values).toEqual([USER]);
  });

  it("reads no row as no hints: the seed still runs, on universal prompts", async () => {
    await expect(readSeedRequest(USER)).resolves.toEqual({ firstPart: null, focus: null });
  });
});

describe("retireSeedRequest", () => {
  const steps = () =>
    queries.map((q) => [q.inTx, q.text.match(/delete from private\.seed_prompt_requests|pgmq\.delete/)?.[0]]);

  it("retires the message, then deletes the row, in one transaction", async () => {
    state.rows = [{ retired: true }];
    await expect(retireSeedRequest("seed_prompts", 41, USER)).resolves.toBe(true);
    expect(sql.begin).toHaveBeenCalledTimes(1);
    expect(steps()).toEqual([
      [true, "pgmq.delete"],
      [true, "delete from private.seed_prompt_requests"],
    ]);
    expect(queries[0]!.values).toEqual(["seed_prompts", 41]);
    // Only when no other message for the user is still queued (a claim can leave two).
    expect(queries[1]!.values).toEqual([USER, { ident: "q_seed_prompts" }, USER]);
    expect(queries[1]!.text).toMatch(/not exists \(\s*select 1 from pgmq\.\?/);
  });

  it("keeps the row when the message was already gone: a replacement may need its hints", async () => {
    state.rows = [{ retired: false }];
    await expect(retireSeedRequest("seed_prompts", 41, USER)).resolves.toBe(false);
    expect(steps()).toEqual([[true, "pgmq.delete"]]);
  });
});
