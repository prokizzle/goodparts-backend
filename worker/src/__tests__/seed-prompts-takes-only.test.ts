import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GOO-620: "has journaled" means a TAKE. The onboarding seed must not be suppressed by imported
 * past writing, nor by the parts an import's analysis creates: runLoop drains entry_pipeline
 * before seed_prompts, so an import's parts almost always exist by the time the seed runs.
 *
 * postgres.js is doubled at the tag, as in stranded-completion-sql.test.ts, so the test can ask
 * which predicates processSeed actually emits, before the model call and inside the transaction.
 * The double answers like an import-only account: an entries query finds a row unless it is
 * narrowed to takes (sql-predicates.ts), so a dropped filter shows up as a missing seed. The
 * semantic check is seed-prompts-imports.integration.test.ts, against the real schema.
 */
const h = vi.hoisted(() => {
  const recorded: string[] = [];
  let respond: (text: string) => unknown[] = () => [];
  function tag(strings: TemplateStringsArray): Promise<unknown[]> {
    const text = strings.join("?");
    recorded.push(text);
    return Promise.resolve(respond(text));
  }
  (tag as unknown as { begin: unknown }).begin = async (cb: (tx: typeof tag) => Promise<unknown>) => cb(tag);
  return {
    recorded,
    sql: tag,
    setResponder(fn: (text: string) => unknown[]) {
      respond = fn;
    },
    reset() {
      recorded.length = 0;
      respond = () => [];
    },
  };
});

vi.mock("../db.ts", () => ({ sql: h.sql }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));

import { chat } from "../llm.ts";
import { processSeed, SEED_PROMPT_COUNT } from "../stages/seed-prompts.ts";
import { TAKES_ONLY } from "./sql-predicates.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const PROMPTS = ["What is on your mind?", "What felt heavy today?", "Where did you rest?", "Who did you miss?"];

const inserts = (): string[] => h.recorded.filter((t) => t.includes("insert into public.prompts"));
const entryChecks = (): string[] => h.recorded.filter((t) => t.includes("from public.entries"));

beforeEach(() => {
  h.reset();
  vi.mocked(chat).mockReset().mockResolvedValue(JSON.stringify({ prompts: PROMPTS }));
});

describe("processSeed counts takes only", () => {
  it("checks for a take, never for parts, both before the model call and inside the transaction", async () => {
    await processSeed(USER, null, null);

    expect(entryChecks()).toHaveLength(2);
    for (const text of entryChecks()) expect(text).toMatch(TAKES_ONLY);
    expect(h.recorded.some((t) => t.includes("from public.parts"))).toBe(false);
    expect(inserts()).toHaveLength(SEED_PROMPT_COUNT);
  });

  it("an account whose only writing is imported is still seeded, even with parts", async () => {
    // An import-only account: its imported entries and their parts exist, so any entries query
    // not narrowed to takes finds a row, and so would a parts check had one survived. Only the
    // take-scoped query sees nothing.
    h.setResponder((text) => {
      if (text.includes("from public.parts")) return [{ "?column?": 1 }];
      if (text.includes("from public.entries") && !TAKES_ONLY.test(text)) return [{ "?column?": 1 }];
      return [];
    });

    await processSeed(USER, "The Inner Critic", "Stress");

    expect(chat).toHaveBeenCalledOnce();
    expect(inserts()).toHaveLength(SEED_PROMPT_COUNT);
  });

  it("a take still suppresses seeding, before any model spend", async () => {
    h.setResponder((text) => (text.includes("from public.entries") ? [{ "?column?": 1 }] : []));

    await processSeed(USER, null, null);

    expect(chat).not.toHaveBeenCalled();
    expect(inserts()).toHaveLength(0);
  });

  it("a take that lands during the model call suppresses the insert", async () => {
    // The pre-check passes; the in-transaction re-check (after the profile lock) sees the take.
    let entryReads = 0;
    h.setResponder((text) => {
      if (!text.includes("from public.entries")) return [];
      entryReads += 1;
      return entryReads === 1 ? [] : [{ "?column?": 1 }];
    });

    await processSeed(USER, null, null);

    expect(chat).toHaveBeenCalledOnce();
    expect(inserts()).toHaveLength(0);
  });
});
