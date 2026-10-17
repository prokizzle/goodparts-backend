import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

/**
 * GOO-1005: the synthesize stage stores only insights that pass the evidence gate, keeps the
 * existing set when none pass, serialises its write per user, and sees the LATEST entry's own
 * summary in post-enrichment. postgres.js is doubled at the tag and routed by query text.
 *
 * Every id, date and summary here is synthetic.
 */
vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", () => ({
  chat: vi.fn(),
  extractJsonObject: JSON.parse,
  toVectorLiteral: (v: number[]) => `[${v.join(",")}]`,
}));

import { sql } from "../db.ts";
import { chat } from "../llm.ts";
import { synthesizeMemoryStage } from "../stages/synthesize-memory.ts";
import type { StageContext } from "../stages/types.ts";
import { TAKES_ONLY } from "./sql-predicates.ts";

const sqlMock = sql as unknown as Mock & { begin: Mock };

const USER = "user-synthetic";
const LATEST = "e-latest";

const ctx = (): StageContext => ({ entryId: LATEST, userId: USER, transcript: "a calm take", cleanedTranscript: null });

/** Newest takes after LATEST, one per day going back from Sep 20. */
const NEWEST: ReadonlyArray<{ id: string; summary: string; themes: string[]; created_at: string }> = Array.from({ length: 6 }, (_, i) => ({
  id: `e-new-${i + 1}`,
  summary: `Synthetic recent summary ${i + 1}`,
  themes: ["work"],
  created_at: `2026-09-${String(19 - i * 2).padStart(2, "0")}T08:00:00Z`,
}));

/** The UTC day public.entries holds for each citable take. Imports are absent: not citable. */
const DAYS: Record<string, string> = {
  [LATEST]: "2026-09-20",
  "e-new-1": "2026-09-19",
  "e-new-2": "2026-09-17",
  "e-new-3": "2026-09-15",
  "e-new-4": "2026-09-13",
  "e-new-5": "2026-09-11",
  "e-new-6": "2026-09-09",
};

interface Recorded {
  text: string;
  values: unknown[];
}

/** The database clock when the stats were read: the bump's guard against an out-of-order commit. */
const READ_AT = "2026-09-20T09:00:00.123456Z";

let newest: ReadonlyArray<(typeof NEWEST)[number]>;
let outer: Recorded[];
let inner: Recorded[];
let stats: {
  take_count: number;
  distinct_days: number;
  first_day: string | null;
  last_day: string | null;
  active_insights: number;
  synthesized_at: Date | null;
  synthesized_take_count: number | null;
  last_expired_at: Date | null;
  read_at: string | null;
};
let current: { summary: string; key_insights: string[]; recurring_themes: string[]; trigger_patterns: string[] } | null;
let latestRow: { summary: string | null; themes: string[] | null; written_at: string | null };
/** Whether the run's entry is still this user's when the write transaction starts (GOO-835 fence). */
let entryOwned: boolean;
/** GOO-1006 review: false when stampSynthesisRun's guard kept a newer run's stored pair. */
let stampLands: boolean;
/** GOO-1007: the matched row was expired by another path (a part rename) before the refresh ran. */
let refreshLost: boolean;
/** The user's insights as public.insights holds them, with the entry ids insight_entries cites. */
interface StoredInsight {
  id: string;
  title: string;
  entryIds: string[];
  expired?: boolean;
  priority?: number;
  createdAt?: Date;
  carriedForwardAt?: Date | null;
}
let stored: StoredInsight[];
/** The database clock inside the write transaction (GOO-1007 staleness reads it). */
let dbNow: Date;
/** Shorthand: stored insights that pass the full gate at N=64 (4 entries, 4 days, 9-day span). */
const PASSING_EVIDENCE = [LATEST, "e-new-1", "e-new-3", "e-new-5"];
/**
 * Also passes the full gate (4 entries, 4 days, 11-day span), and overlaps PASSING_EVIDENCE (what
 * the replies below cite as [1, 2, 4, 6]) in one id of seven, so a default active insight is never
 * carried forward by a reply unless a test says so.
 */
const KEPT_EVIDENCE = [LATEST, "e-new-2", "e-new-4", "e-new-6"];
const setActive = (titles: string[]) => {
  stored = titles.map((title, i) => ({ id: `ins-old-${i + 1}`, title, entryIds: KEPT_EVIDENCE }));
};
const activeRows = () => stored.filter((s) => !s.expired);

const ACTIVE_READ = /from public\.insights where user_id = \? and \(expires_at is null or expires_at > now\(\)\)/;
/** GOO-1005 keep-on-fail: the active insights with their cited entry ids, read under the lock. */
const EVIDENCE_READ = /from public\.insights i left join public\.insight_entries ie/;
const EXPIRE =
  /update public\.insights set expires_at = greatest\(coalesce\(\?::text::timestamptz, now\(\)\), created_at\)/;
/** GOO-1007: the carry-forward's staleness and cap expiry, dated now(), never the stats read. */
const CARRY_EXPIRE = /update public\.insights set expires_at = now\(\) where user_id = \?/;
const anyExpire = (text: string) => EXPIRE.test(text) || CARRY_EXPIRE.test(text);

const flat = (strings: TemplateStringsArray) => strings.join("?").replace(/\s+/g, " ");

function citedDays(values: unknown[]): unknown[] {
  const ids = values.find((v) => Array.isArray(v)) as string[];
  return ids.filter((id) => DAYS[id]).map((id) => ({ id, day: DAYS[id] }));
}

function routeOuter(text: string, values: unknown[]): unknown[] {
  if (ACTIVE_READ.test(text)) return activeRows().map(({ title }) => ({ title }));
  if (text.includes("from public.memory")) return current ? [current] : [];
  if (text.includes("as written_at")) return [latestRow];
  if (text.includes("as take_count")) return [stats];
  if (text.includes("id <>") && text.includes("order by created_at desc")) return [...newest];
  if (text.includes("as day") && text.includes("any(")) return citedDays(values);
  return [];
}

function routeInner(text: string, values: unknown[]): unknown[] {
  if (ACTIVE_READ.test(text)) return activeRows().map(({ title }) => ({ title }));
  if (EVIDENCE_READ.test(text)) {
    // The query's own filter decides what is active; an unfiltered read would see expired rows too.
    const rows = /\(i\.expires_at is null or i\.expires_at > now\(\)\)/.test(text) ? activeRows() : stored;
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      entry_ids: row.entryIds,
      priority: row.priority ?? 3,
      created_at: row.createdAt ?? new Date("2026-09-01T00:00:00Z"),
      carried_forward_at: row.carriedForwardAt ?? null,
      read_at: dbNow,
    }));
  }
  if (text.includes("as day") && text.includes("any(")) return citedDays(values);
  if (text.includes("select 1 from public.entries")) return entryOwned ? [{ "?column?": 1 }] : [];
  if (isStamp(text)) return stampLands ? [{ "?column?": 1 }] : [];
  if (text.includes("insert into public.insights")) return [{ id: `ins-${inner.length}` }];
  if (/update public\.insights set type = \?/.test(text)) return refreshLost ? [] : [{ id: "refreshed" }];
  return [];
}

function insightReply(insights: { title: string; sourceEntries: number[] }[]): string {
  return JSON.stringify({
    summary: "You keep returning to rest.",
    insights: insights.map((i) => ({ type: "pattern", body: "A synthetic card body.", priority: 2, ...i })),
  });
}

const innerTexts = () => inner.map((r) => r.text);
/** GOO-1006: the cadence stamp, the one memory write that names only the cadence columns. */
const isStamp = (text: string) => text.includes("insert into public.memory (user_id, synthesized_at, synthesized_take_count)");
const memoryInsert = () => inner.find((r) => r.text.includes("insert into public.memory") && !isStamp(r.text))!;

beforeEach(() => {
  vi.clearAllMocks();
  newest = NEWEST;
  outer = [];
  inner = [];
  // GOO-1006: an eligible account never synthesized on the cadence, so every run is due.
  stats = {
    take_count: 64,
    distinct_days: 40,
    first_day: "2026-07-06",
    last_day: "2026-09-20",
    active_insights: 1,
    synthesized_at: null,
    synthesized_take_count: null,
    last_expired_at: null,
    read_at: READ_AT,
  };
  entryOwned = true;
  stampLands = true;
  refreshLost = false;
  dbNow = new Date("2026-09-20T09:00:00Z");
  current = { summary: "Before", key_insights: ["Old pattern"], recurring_themes: [], trigger_patterns: [] };
  latestRow = { summary: "Synthetic latest summary", themes: ["rest", "sleep"], written_at: "2026-09-20T08:00:00Z" };
  setActive(["Old pattern"]);
  sqlMock.mockImplementation((strings: TemplateStringsArray | string, ...values: unknown[]) => {
    // postgres.js' identifier helper (retrieval.ts names its vector columns with it).
    if (typeof strings === "string") return { identifier: strings };
    return recordOuter(strings, values);
  });
  const recordOuter = async (strings: TemplateStringsArray, values: unknown[]) => {
    const text = flat(strings);
    outer.push({ text, values });
    return routeOuter(text, values);
  };
  sqlMock.begin = vi.fn(async (transaction: (tx: Mock) => Promise<void>) => {
    const tx = vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = flat(strings);
      inner.push({ text, values });
      return routeInner(text, values);
    });
    return transaction(tx as unknown as Mock);
  });
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("LATEST in post-enrichment (no ctx.analysis)", () => {
  it("loads the entry's own summary and themes from public.entries", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());

    const user = vi.mocked(chat).mock.calls[0]![0].user;
    const latestBlock = user.slice(user.indexOf("LATEST ENTRY:"));
    expect(latestBlock).toContain("Summary: Synthetic latest summary");
    expect(latestBlock).not.toContain("(no summary)");
    expect(latestBlock).toContain("- Themes: rest, sleep");
  });

  it("reads LATEST owner-scoped", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());
    const read = outer.find((r) => r.text.includes("as written_at"))!;
    expect(read.text).toContain("user_id =");
    expect(read.values).toContain(USER);
  });
});

describe("HISTORY and the stated bar", () => {
  it("states the take count, first and last dates and the computed minEntries", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());
    const user = vi.mocked(chat).mock.calls[0]![0].user;
    expect(user).toContain("HISTORY:");
    expect(user).toContain("64 journal entries, written 2026-07-06 to 2026-09-20");
    expect(user).toContain("cite at least 4 entries");
  });

  it("says the earlier-day entries are a bounded sample, not every day", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());
    const user = vi.mocked(chat).mock.calls[0]![0].user;
    expect(user).toContain(
      "- RECENT ENTRIES holds the newest entries, then one entry from each of up to 10 earlier days in the last 90 days.",
    );
    expect(user).not.toContain("each earlier day they wrote on");
  });

  it("counts takes only, enriched only, under this user", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());
    const count = outer.find((r) => r.text.includes("as take_count"))!;
    expect(count.text).toMatch(TAKES_ONLY);
    expect(count.text).toContain("status = 'enriched'");
    expect(count.values).toContain(USER);
  });
});

describe("the evidence gate", () => {
  // Prompt numbering: [1] LATEST, [2..7] NEWEST. N=64 -> minEntries 4.
  it("stores an insight that passes and drops one that fails", async () => {
    vi.mocked(chat).mockResolvedValue(
      insightReply([
        { title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] },
        { title: "One entry only", sourceEntries: [2] },
      ]),
    );
    await synthesizeMemoryStage.run(ctx());

    const inserted = inner.filter((r) => r.text.includes("insert into public.insights"));
    expect(inserted).toHaveLength(1);
    expect(inserted[0]!.values).toContain("Rest keeps returning");
    // GOO-1007: never delete-and-replace. The unmatched active insight stays.
    expect(innerTexts().some((t) => t.includes("delete from public.insights"))).toBe(false);
    expect(memoryInsert().values).toContainEqual(["Rest keeps returning", "Old pattern"]);

    const evidence = inner.find((r) => r.text.includes("insert into public.insight_entries"))!;
    expect(evidence.values).toContainEqual([LATEST, "e-new-1", "e-new-3", "e-new-5"]);
  });

  it("keeps the stored summary in SQL when the reply has none, never writing the opened prior one", async () => {
    // GOO-1120: `current.summary` ("Before") is what loadStoredMemory opened. A plaintext write
    // may not copy it (decision 031), so the empty reply summary goes over as '' and the
    // conflict clause keeps public.memory.summary as stored.
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "",
        insights: [{ type: "pattern", title: "Rest keeps returning", body: "A synthetic card body.", priority: 2, sourceEntries: [1, 2, 4, 6] }],
      }),
    );
    await synthesizeMemoryStage.run(ctx());

    const write = memoryInsert();
    expect(write.values).not.toContain("Before");
    expect(write.values).toContain("");
    expect(write.text).toContain("when excluded.summary <> '' then excluded.summary");
    expect(write.text).toContain("else public.memory.summary");
  });

  it("reads the cited days from enriched takes under this user", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] }]));
    await synthesizeMemoryStage.run(ctx());
    const days = outer.find((r) => r.text.includes("as day") && r.text.includes("any("))!;
    expect(days.text).toMatch(TAKES_ONLY);
    expect(days.text).toContain("status = 'enriched'");
    expect(days.text).toMatch(/at time zone 'UTC'/);
    expect(days.values).toContain(USER);
  });

  it("keeps the existing set and deletes nothing when no insight passes", async () => {
    vi.mocked(chat).mockResolvedValue(
      insightReply([
        { title: "Same afternoon", sourceEntries: [1, 2] },
        { title: "Uncited", sourceEntries: [] },
      ]),
    );
    await synthesizeMemoryStage.run(ctx());

    expect(innerTexts().some((t) => t.includes("delete from public.insights"))).toBe(false);
    expect(innerTexts().some((t) => t.includes("insert into public.insights"))).toBe(false);
    // The memory row still updates, and its key_insights stay the kept set's titles.
    expect(memoryInsert().values).toContainEqual(["Old pattern"]);
  });
});

describe("key_insights names passing insights only", () => {
  // Migration A expired every pre-gate insight but left memory.key_insights naming them.
  const failing = () => insightReply([{ title: "Same afternoon", sourceEntries: [1, 2] }]);

  it("on keep-on-fail writes the still-active insights' titles, not the stored key_insights", async () => {
    current = { summary: "Before", key_insights: ["Expired pre-gate title"], recurring_themes: [], trigger_patterns: [] };
    setActive(["Still active pattern"]);
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    expect(memoryInsert().values).toContainEqual(["Still active pattern"]);
    expect(memoryInsert().values).not.toContainEqual(["Expired pre-gate title"]);
  });

  it("on keep-on-fail writes [] when the user has no active insight", async () => {
    current = { summary: "Before", key_insights: ["Expired pre-gate title"], recurring_themes: [], trigger_patterns: [] };
    setActive([]);
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    expect(memoryInsert().values).toContainEqual([]);
    expect(memoryInsert().values).not.toContainEqual(["Expired pre-gate title"]);
  });

  it("reads the active insights inside the transaction, after the lock, owner-scoped", async () => {
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    const texts = innerTexts();
    const lock = texts.findIndex((t) => t.includes("pg_advisory_xact_lock(hashtext("));
    const read = texts.findIndex((t) => EVIDENCE_READ.test(t));
    expect(read).toBeGreaterThan(lock);
    expect(read).toBeLessThan(texts.findIndex((t) => t.includes("insert into public.memory") && !isStamp(t)));
    expect(inner[read]!.values).toContain(USER);
  });

  it("takes the account lock before the insights lock and every insight read, so a part rename cannot interleave", async () => {
    // GOO-1007: rename_part, merge_parts, undo_merge, claim and delete_app_data all take
    // lock_account_for_write(uid) before their parts triggers reach expire_insights_naming. Holding
    // it from the fence to commit is what serializes the writer with them; no row lock is taken.
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    const texts = innerTexts();
    const account = texts.findIndex((t) => t.includes("lock_account_for_write("));
    const lock = texts.findIndex((t) => t.includes("pg_advisory_xact_lock(hashtext("));
    expect(account).toBe(0);
    expect(inner[account]!.values).toEqual([USER]);
    expect(lock).toBeGreaterThan(account);
    expect(texts.findIndex((t) => EVIDENCE_READ.test(t))).toBeGreaterThan(lock);
    expect(texts.some((t) => /for update/i.test(t))).toBe(false);
  });

  it("hands the model the active insights' titles as keyInsights, not the stored key_insights", async () => {
    current = { summary: "Before", key_insights: ["Expired pre-gate title"], recurring_themes: [], trigger_patterns: [] };
    setActive(["Still active pattern"]);
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    const user = vi.mocked(chat).mock.calls[0]![0].user;
    expect(user).toContain('"keyInsights":["Still active pattern"]');
    expect(user).not.toContain("Expired pre-gate title");
  });

  it("hands the model no keyInsights when none are active", async () => {
    current = { summary: "Before", key_insights: ["Expired pre-gate title"], recurring_themes: [], trigger_patterns: [] };
    setActive([]);
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    const user = vi.mocked(chat).mock.calls[0]![0].user;
    expect(user).toContain('"keyInsights":[]');
    expect(user).not.toContain("Expired pre-gate title");
  });

  it("does not count an entry the database does not hold as an enriched take (an import)", async () => {
    // [1,2,4] pass on their own only with a 4th entry; the import-like id is not in DAYS.
    newest = NEWEST.map((row, i) => (i === 5 ? { ...row, id: "e-import" } : row));
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "Padded with an import", sourceEntries: [1, 2, 4, 7] }]));
    await synthesizeMemoryStage.run(ctx());
    expect(innerTexts().some((t) => t.includes("insert into public.insights"))).toBe(false);
  });

  it("stores at most four insights", async () => {
    const passing = [1, 2, 4, 6];
    vi.mocked(chat).mockResolvedValue(
      insightReply(Array.from({ length: 5 }, (_, i) => ({ title: `Pattern ${i + 1}`, sourceEntries: passing }))),
    );
    await synthesizeMemoryStage.run(ctx());
    expect(inner.filter((r) => r.text.includes("insert into public.insights"))).toHaveLength(4);
  });

  it("logs drop reasons content-free: counts and indices, never titles or text", async () => {
    vi.mocked(chat).mockResolvedValue(
      insightReply([
        { title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] },
        { title: "Secret title", sourceEntries: [2] },
      ]),
    );
    await synthesizeMemoryStage.run(ctx());

    const lines = vi.mocked(console.info).mock.calls.map((c) => String(c[0]));
    const line = lines.find((l) => l.includes("insight_gate"));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line!);
    expect(parsed).toMatchObject({
      event: "insight_gate",
      takeCount: 64,
      minEntries: 4,
      proposed: 2,
      kept: 1,
      reasonCounts: { too_few_entries: 1, too_few_days: 1, span_too_short: 1, burst_dominated: 1 },
    });
    // index is the insight's 1-based position in the model's reply.
    expect(parsed.dropped).toEqual([
      { index: 2, reasons: ["too_few_entries", "too_few_days", "span_too_short", "burst_dominated"] },
    ]);
    expect(line).not.toContain("Secret title");
    expect(line).not.toContain("Rest keeps returning");
    expect(line).not.toContain("synthetic card body");
    expect(line).not.toContain(USER);
  });
});

describe("keep-on-fail re-validates the active set against the full gate", () => {
  // An old worker's insight written between the migration and the redeploy passes the looser SQL
  // backstop (3 entries, 2 days) but not the gate. Keep-on-fail must not keep it forever.
  const failing = () => insightReply([{ title: "Same afternoon", sourceEntries: [1, 2] }]);
  const BACKSTOP_ONLY = ["e-new-1", "e-new-2", "e-new-3"]; // 3 entries, 3 days, 4-day span: fails span

  const expireCalls = () => inner.filter((r) => EXPIRE.test(r.text));

  it("expires an active below-gate insight and leaves it out of key_insights", async () => {
    stored = [
      { id: "ins-good", title: "Spread pattern", entryIds: PASSING_EVIDENCE },
      { id: "ins-weak", title: "Old-worker pattern", entryIds: BACKSTOP_ONLY },
    ];
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    const expire = expireCalls();
    expect(expire).toHaveLength(1);
    expect(expire[0]!.values).toContainEqual(["ins-weak"]);
    expect(expire[0]!.values).toContain(USER);
    // GOO-1006 review: dated at the run's stats read, the instant its cadence stamp records, so
    // this run's own expiry is not "after the last run" for the insights_expired override.
    expect(expire[0]!.values[0]).toEqual(READ_AT);
    expect(memoryInsert().values).toContainEqual(["Spread pattern"]);
    expect(innerTexts().some((t) => t.includes("delete from public.insights"))).toBe(false);
  });

  it("dates the expiry now(), not at its own earlier read, when a newer run's stamp was kept", async () => {
    stored = [
      { id: "ins-good", title: "Spread pattern", entryIds: PASSING_EVIDENCE },
      { id: "ins-weak", title: "Old-worker pattern", entryIds: BACKSTOP_ONLY },
    ];
    stampLands = false;
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    const expire = expireCalls();
    expect(expire).toHaveLength(1);
    expect(expire[0]!.values[0]).toBeNull();
    expect(expire[0]!.values).toContainEqual(["ins-weak"]);
  });

  it("expires an insight with no cited evidence at all", async () => {
    stored = [{ id: "ins-bare", title: "Uncited", entryIds: [] }];
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    expect(expireCalls()[0]!.values).toContainEqual(["ins-bare"]);
    expect(memoryInsert().values).toContainEqual([]);
  });

  it("does not count a cited id that is not this user's enriched take", async () => {
    // e-import is absent from DAYS: the database does not hold it as an enriched take.
    stored = [{ id: "ins-padded", title: "Padded", entryIds: [LATEST, "e-new-1", "e-new-3", "e-import"] }];
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    expect(expireCalls()[0]!.values).toContainEqual(["ins-padded"]);
    const days = inner.find((r) => r.text.includes("as day") && r.text.includes("any("))!;
    expect(days.text).toMatch(TAKES_ONLY);
    expect(days.text).toContain("status = 'enriched'");
    expect(days.values).toContain(USER);
  });

  it("keeps and lists an active insight that passes, expiring nothing", async () => {
    stored = [{ id: "ins-good", title: "Spread pattern", entryIds: PASSING_EVIDENCE }];
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    expect(expireCalls()).toHaveLength(0);
    expect(memoryInsert().values).toContainEqual(["Spread pattern"]);
  });

  it("uses this run's N for the bar", async () => {
    // At N=101 minEntries is 6, so four well-spread entries no longer pass.
    stats = { ...stats, take_count: 101, first_day: "2026-05-01", last_day: "2026-09-20" };
    stored = [{ id: "ins-four", title: "Four entries", entryIds: PASSING_EVIDENCE }];
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    expect(expireCalls()[0]!.values).toContainEqual(["ins-four"]);
    expect(memoryInsert().values).toContainEqual([]);
  });

  it("leaves already-expired insights untouched", async () => {
    stored = [
      { id: "ins-gone", title: "Expired earlier", entryIds: BACKSTOP_ONLY, expired: true },
      { id: "ins-good", title: "Spread pattern", entryIds: PASSING_EVIDENCE },
    ];
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    expect(expireCalls()).toHaveLength(0);
    expect(memoryInsert().values).toContainEqual(["Spread pattern"]);
  });

  it("expires by id under this user, only rows still active, and never deletes", async () => {
    stored = [{ id: "ins-weak", title: "Old-worker pattern", entryIds: BACKSTOP_ONLY }];
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    const expire = expireCalls()[0]!;
    expect(expire.text).toContain("user_id = ?");
    expect(expire.text).toContain("id = any(");
    expect(expire.text).toContain("(expires_at is null or expires_at > now())");
    expect(innerTexts().some((t) => t.includes("delete from public.insights"))).toBe(false);
  });

  it("re-validates after the lock and before the memory write, inside the transaction", async () => {
    stored = [{ id: "ins-weak", title: "Old-worker pattern", entryIds: BACKSTOP_ONLY }];
    vi.mocked(chat).mockResolvedValue(failing());
    await synthesizeMemoryStage.run(ctx());

    const texts = innerTexts();
    const lock = texts.findIndex((t) => t.includes("pg_advisory_xact_lock(hashtext("));
    const read = texts.findIndex((t) => EVIDENCE_READ.test(t));
    const days = texts.findIndex((t) => t.includes("as day") && t.includes("any("));
    const expire = texts.findIndex((t) => EXPIRE.test(t));
    const write = texts.findIndex((t) => t.includes("insert into public.memory") && !isStamp(t));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(read).toBeGreaterThan(lock);
    expect(days).toBeGreaterThan(read);
    expect(expire).toBeGreaterThan(days);
    expect(write).toBeGreaterThan(expire);
    expect(inner[read]!.values).toContain(USER);
    expect(inner[read]!.text).toContain("i.user_id = ?");
    // Nothing on the outer connection expires insights.
    expect(outer.some((r) => EXPIRE.test(r.text))).toBe(false);
  });

  it("re-validates when an insight passed too: unmatched rows are no longer deleted (GOO-1007)", async () => {
    stored = [{ id: "ins-weak", title: "Old-worker pattern", entryIds: BACKSTOP_ONLY }];
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] }]));
    await synthesizeMemoryStage.run(ctx());

    expect(innerTexts().some((t) => EVIDENCE_READ.test(t))).toBe(true);
    expect(expireCalls()[0]!.values).toContainEqual(["ins-weak"]);
    expect(memoryInsert().values).toContainEqual(["Rest keeps returning"]);
  });
});

describe("insight_gate telemetry", () => {
  const gateLine = () => {
    const line = vi
      .mocked(console.info)
      .mock.calls.map((c) => String(c[0]))
      .find((l) => l.includes("insight_gate"));
    return line === undefined ? undefined : JSON.parse(line);
  };
  const reply = (insights: unknown[], summary = "You keep returning to rest.") =>
    JSON.stringify({ summary, insights });
  const card = (title: string, sourceEntries: number[]) => ({ type: "pattern", title, body: "A synthetic card body.", sourceEntries });

  it("numbers proposals by their position in the raw reply and counts filtered ones as malformed", async () => {
    vi.mocked(chat).mockResolvedValue(
      reply([null, card("", [1]), card("Rest keeps returning", [1, 2, 4, 6]), card("One entry", [2])]),
    );
    await synthesizeMemoryStage.run(ctx());

    const line = gateLine();
    expect(line).toMatchObject({ proposed: 4, kept: 1 });
    expect(line.reasonCounts).toEqual({
      malformed: 2,
      too_few_entries: 1,
      too_few_days: 1,
      span_too_short: 1,
      burst_dominated: 1,
    });
    expect(line.dropped).toEqual([
      { index: 1, reasons: ["malformed"] },
      { index: 2, reasons: ["malformed"] },
      { index: 4, reasons: ["too_few_entries", "too_few_days", "span_too_short", "burst_dominated"] },
    ]);
  });

  it("logs when every proposal was filtered out", async () => {
    vi.mocked(chat).mockResolvedValue(reply(["a string", { title: "No body" }]));
    await synthesizeMemoryStage.run(ctx());

    expect(gateLine()).toEqual({
      event: "insight_gate",
      takeCount: 64,
      minEntries: 4,
      proposed: 2,
      kept: 0,
      reasonCounts: { malformed: 2 },
      dropped: [
        { index: 1, reasons: ["malformed"] },
        { index: 2, reasons: ["malformed"] },
      ],
    });
  });

  it("logs when every proposal was filtered out and the reply had no summary", async () => {
    vi.mocked(chat).mockResolvedValue(reply([{ title: "No body" }], ""));
    await synthesizeMemoryStage.run(ctx());

    expect(gateLine()).toMatchObject({ proposed: 1, kept: 0, reasonCounts: { malformed: 1 } });
  });

  it("logs zeros when the reply proposed nothing", async () => {
    vi.mocked(chat).mockResolvedValue(reply([]));
    await synthesizeMemoryStage.run(ctx());

    expect(gateLine()).toEqual({
      event: "insight_gate",
      takeCount: 64,
      minEntries: 4,
      proposed: 0,
      kept: 0,
      reasonCounts: {},
      dropped: [],
    });
  });

  it("logs zeros when the reply was not JSON", async () => {
    vi.mocked(chat).mockResolvedValue("not json at all");
    await synthesizeMemoryStage.run(ctx());

    expect(gateLine()).toMatchObject({ proposed: 0, kept: 0, reasonCounts: {}, dropped: [] });
  });

  it("stays content-free with malformed proposals", async () => {
    vi.mocked(chat).mockResolvedValue(reply([{ title: "Secret malformed title" }, card("Secret kept title", [1, 2, 4, 6])]));
    await synthesizeMemoryStage.run(ctx());

    const raw = JSON.stringify(gateLine());
    expect(raw).not.toContain("Secret");
    expect(raw).not.toContain("synthetic card body");
    expect(raw).not.toContain(USER);
    expect(raw).not.toContain("e-new");
  });
});

describe("the write", () => {
  it("takes a per-user advisory lock inside the transaction before writing insights", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] }]));
    await synthesizeMemoryStage.run(ctx());

    const texts = innerTexts();
    const lock = texts.findIndex((t) => t.includes("pg_advisory_xact_lock(hashtext("));
    const write = texts.findIndex((t) => t.includes("insert into public.insights"));
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(lock).toBeLessThan(write);
    expect(inner[lock]!.values).toContain(USER);
  });

  it("takes the lock even when nothing passes", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "One entry", sourceEntries: [1] }]));
    await synthesizeMemoryStage.run(ctx());
    expect(innerTexts().some((t) => t.includes("pg_advisory_xact_lock(hashtext("))).toBe(true);
  });
});

describe("a reply with nothing usable still re-validates the active set", () => {
  // The early return for a malformed reply, or one with no summary and no passing insight, used to
  // skip keep-on-fail's re-validation, so an old worker's backstop-only insight survived it.
  const BACKSTOP_ONLY = ["e-new-1", "e-new-2", "e-new-3"];
  const MEMORY_UPDATE = /update public\.memory set key_insights = \?/;
  const memoryUpdates = () => inner.filter((r) => MEMORY_UPDATE.test(r.text));
  const noSummary = () =>
    JSON.stringify({ summary: "", insights: [{ type: "pattern", title: "Same afternoon", body: "A synthetic card body.", sourceEntries: [1, 2] }] });

  beforeEach(() => {
    stored = [
      { id: "ins-good", title: "Spread pattern", entryIds: PASSING_EVIDENCE },
      { id: "ins-weak", title: "Old-worker pattern", entryIds: BACKSTOP_ONLY },
    ];
  });

  for (const [name, reply] of [
    ["a malformed reply", () => "not json at all"],
    ["a reply with no summary and no passing insight", noSummary],
  ] as const) {
    describe(name, () => {
      it("expires a below-gate active insight and writes the survivors to key_insights", async () => {
        vi.mocked(chat).mockResolvedValue(reply());
        await synthesizeMemoryStage.run(ctx());

        const expire = inner.filter((r) => EXPIRE.test(r.text));
        expect(expire).toHaveLength(1);
        expect(expire[0]!.values).toContainEqual(["ins-weak"]);
        const update = memoryUpdates();
        expect(update).toHaveLength(1);
        expect(update[0]!.values).toEqual([["Spread pattern"], USER]);
        expect(update[0]!.text).toContain("where user_id = ?");
      });

      it("never overwrites the summary or any other reflection field", async () => {
        vi.mocked(chat).mockResolvedValue(reply());
        await synthesizeMemoryStage.run(ctx());

        // GOO-1006: the cadence stamp is the other memory write; it touches only its own columns.
        const memoryWrites = inner.filter((r) => /public\.memory/.test(r.text) && !isStamp(r.text));
        expect(memoryWrites).toHaveLength(1);
        expect(memoryWrites[0]!.text).not.toMatch(/insert|summary|active_parts|recurring_themes|trigger_patterns|growth_areas/);
      });

      it("inserts no reflection when the user has no memory row (key_insights is an update; only the stamp inserts)", async () => {
        current = null;
        vi.mocked(chat).mockResolvedValue(reply());
        await synthesizeMemoryStage.run(ctx());

        expect(innerTexts().some((t) => t.includes("insert into public.memory") && !isStamp(t))).toBe(false);
        expect(innerTexts().some((t) => t.includes("insert into public.insights"))).toBe(false);
        expect(innerTexts().some((t) => t.includes("delete from public.insights"))).toBe(false);
      });

      it("takes the per-user lock first, then re-validates, then writes key_insights", async () => {
        vi.mocked(chat).mockResolvedValue(reply());
        await synthesizeMemoryStage.run(ctx());

        const texts = innerTexts();
        const owned = texts.findIndex((t) => t.includes("select 1 from public.entries"));
        const lock = texts.findIndex((t) => t.includes("pg_advisory_xact_lock(hashtext("));
        const read = texts.findIndex((t) => EVIDENCE_READ.test(t));
        const expire = texts.findIndex((t) => EXPIRE.test(t));
        const write = texts.findIndex((t) => MEMORY_UPDATE.test(t));
        expect(owned).toBeGreaterThanOrEqual(0);
        expect(lock).toBeGreaterThan(owned);
        expect(read).toBeGreaterThan(lock);
        expect(expire).toBeGreaterThan(read);
        expect(write).toBeGreaterThan(expire);
        expect(inner[lock]!.values).toContain(USER);
        expect(outer.some((r) => EXPIRE.test(r.text) || MEMORY_UPDATE.test(r.text))).toBe(false);
      });
    });
  }

  it("still writes nothing for a crisis entry", async () => {
    vi.mocked(chat).mockResolvedValue("not json at all");
    await synthesizeMemoryStage.run({ ...ctx(), transcript: "I want to die" });
    expect(sqlMock.begin).not.toHaveBeenCalled();
  });

  it("leaves the passing path a full upsert that re-validates and carries forward, never deleting (GOO-1007)", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] }]));
    await synthesizeMemoryStage.run(ctx());

    expect(memoryUpdates()).toHaveLength(0);
    expect(memoryInsert().values).toContain("You keep returning to rest.");
    // "Spread pattern" cites exactly the reply's evidence (Jaccard 1): refreshed in place under the
    // new title. The backstop-only row fails the re-check and is expired, not deleted.
    expect(memoryInsert().values).toContainEqual(["Rest keeps returning"]);
    expect(innerTexts().some((t) => EVIDENCE_READ.test(t))).toBe(true);
    expect(inner.find((r) => /update public\.insights set type/.test(r.text))!.values).toContain("ins-good");
    expect(inner.filter((r) => EXPIRE.test(r.text))[0]!.values).toContainEqual(["ins-weak"]);
    expect(innerTexts().some((t) => t.includes("insert into public.insights"))).toBe(false);
    expect(innerTexts().some((t) => t.includes("delete from public.insights"))).toBe(false);
  });
});

describe("echo retrieval bound", () => {
  it("asks for takes written at least 7 days before LATEST, the bound itself included", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run({ ...ctx(), embedding: [0.1, 0.2] });

    // GOO-1030: the echo read ranks in memory, outside a transaction; it selects the vectors.
    const query = outer.find((r) => r.text.includes("from public.entries") && r.text.includes("halfvec_send"))!;
    expect(query).toBeDefined();
    const bound = new Date("2026-09-13T08:00:00Z").getTime();
    expect(query.values.filter((v) => v instanceof Date && v.getTime() === bound).length).toBeGreaterThanOrEqual(2);
    const parts = query.text.split("?");
    const at = parts.findIndex((part, i) => i > 0 && part.startsWith("::boolean and (case"));
    expect(query.values[at - 1]).toBe(true);
  });
});

describe("inline citations at the write (GOO-1010)", () => {
  it("resolves a date citation against the insight's own verified evidence only", async () => {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "You keep returning to rest.",
        insights: [
          {
            type: "pattern",
            title: "Rest keeps returning",
            // e-new-1 (2026-09-19) is cited; e-new-2 (2026-09-17) was listed but not cited.
            body: "You rested (2026-09-19). You paused (2026-09-17).",
            detail: "It came back (entry 4; 2026-09-11).",
            priority: 2,
            sourceEntries: [1, 2, 4, 6],
          },
        ],
      }),
    );
    await synthesizeMemoryStage.run(ctx());

    const insert = inner.find((r) => r.text.includes("insert into public.insights"))!;
    expect(insert.values).toContain("You rested ([entry:e-new-1]). You paused.");
    expect(insert.values).toContain("It came back ([entry:e-new-3]; [entry:e-new-5]).");
  });
});

// GOO-1006: the cadence. One stats read first; no model call unless the account is eligible and due.
describe("the cadence gate before chat()", () => {
  const HOUR = 3_600_000;
  const cadenceLines = () =>
    vi
      .mocked(console.info)
      .mock.calls.map((c) => String(c[0]))
      .filter((l) => l.includes("insight_cadence"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  it("reads the stats first, in one query scoped to the user, before any other read", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());

    const first = outer[0]!;
    expect(first.text).toContain("as take_count");
    expect(first.text).toContain("as distinct_days");
    expect(first.text).toContain("as active_insights");
    expect(first.text).toContain("synthesized_at");
    expect(first.text).toContain("synthesized_take_count");
    expect(first.text).toMatch(TAKES_ONLY);
    expect(first.text).toContain("status = 'enriched'");
    // Every part of it (takes, insights, memory) is bound to this user.
    expect(first.values.length).toBeGreaterThanOrEqual(3);
    expect(first.values.every((v) => v === USER)).toBe(true);
    expect(outer.filter((r) => r.text.includes("as take_count"))).toHaveLength(1);
  });

  it("skips an ineligible account before chat(): no model call, no write, one query", async () => {
    stats = { ...stats, take_count: 5, distinct_days: 5 };
    await synthesizeMemoryStage.run(ctx());

    expect(chat).not.toHaveBeenCalled();
    expect(sqlMock.begin).not.toHaveBeenCalled();
    expect(outer).toHaveLength(1);
    expect(cadenceLines()).toEqual([
      expect.objectContaining({ stage: "synthesize_memory", outcome: "skipped_ineligible", reason: "cold_start", takeCount: 5 }),
    ]);
    // A skip returns before the gate, so there is no insight_gate line.
    expect(vi.mocked(console.info).mock.calls.some((c) => String(c[0]).includes("insight_gate"))).toBe(false);
  });

  it("skips an eligible account that is not due before chat(), and logs why", async () => {
    stats = { ...stats, synthesized_at: new Date(Date.now() - HOUR), synthesized_take_count: 63 };
    await synthesizeMemoryStage.run(ctx());

    expect(chat).not.toHaveBeenCalled();
    expect(sqlMock.begin).not.toHaveBeenCalled();
    expect(outer).toHaveLength(1);
    expect(cadenceLines()).toEqual([expect.objectContaining({ outcome: "skipped_cadence", reason: "too_soon", newTakes: 1 })]);
  });

  it("calls chat() once when due on the new-takes threshold, and logs due", async () => {
    stats = { ...stats, synthesized_at: new Date(Date.now() - 30 * HOUR), synthesized_take_count: 60 };
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());

    expect(chat).toHaveBeenCalledOnce();
    expect(cadenceLines()).toEqual([
      expect.objectContaining({ stage: "synthesize_memory", outcome: "ran", reason: "new_takes", newTakes: 4, threshold: 4 }),
    ]);
  });

  it("logs outcome ran once, right before chat()", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());

    const info = vi.mocked(console.info);
    const at = info.mock.calls.findIndex((c) => String(c[0]).includes("insight_cadence"));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(info.mock.invocationCallOrder[at]!).toBeLessThan(vi.mocked(chat).mock.invocationCallOrder[0]!);
    expect(cadenceLines()).toEqual([expect.objectContaining({ outcome: "ran", reason: "first_run" })]);
  });

  it("logs no ran line when building the prompt throws before chat()", async () => {
    sqlMock.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = flat(strings);
      outer.push({ text, values });
      if (text.includes("from public.parts where user_id")) throw new Error("parts roster unavailable");
      return routeOuter(text, values);
    });
    await expect(synthesizeMemoryStage.run(ctx())).rejects.toThrow("parts roster unavailable");
    expect(chat).not.toHaveBeenCalled();
    expect(cadenceLines()).toEqual([]);
  });

  it("runs at once when insights expired since the last run and none are active", async () => {
    const last = Date.now() - HOUR;
    stats = {
      ...stats,
      active_insights: 0,
      synthesized_at: new Date(last),
      synthesized_take_count: 63,
      last_expired_at: new Date(last + HOUR / 2),
    };
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());

    expect(chat).toHaveBeenCalledOnce();
    expect(cadenceLines()[0]).toMatchObject({ outcome: "ran", reason: "insights_expired" });
  });

  it("accepts the timestamps as ISO strings too", async () => {
    stats = {
      ...stats,
      synthesized_at: new Date(Date.now() - HOUR).toISOString() as unknown as Date,
      synthesized_take_count: 63,
    };
    await synthesizeMemoryStage.run(ctx());
    expect(chat).not.toHaveBeenCalled();
    expect(cadenceLines()[0]).toMatchObject({ reason: "too_soon" });
  });

  it.each([
    ["a skip", 5],
    ["a run", 64],
  ])("keeps the cadence log line content-free on %s: the account only as a sha256 prefix", async (_label, takes) => {
    stats = { ...stats, take_count: takes };
    vi.mocked(chat).mockResolvedValue(insightReply([]));
    await synthesizeMemoryStage.run(ctx());
    const line = vi
      .mocked(console.info)
      .mock.calls.map((c) => String(c[0]))
      .find((l) => l.includes("insight_cadence"))!;
    expect(line).not.toContain(USER);
    expect(line).not.toContain(LATEST);
    expect(JSON.parse(line).userHash).toBe(createHash("sha256").update(USER).digest("hex").slice(0, 12));
  });
});

describe("the cadence stamp: synthesized_at and synthesized_take_count", () => {
  const bump = () => inner.find((r) => r.text.includes("insert into public.memory") && isStamp(r.text));

  // writeInsightTransaction stamps right after its lock, before re-validation and the reply's own
  // writes, so every non-crisis reply that reaches the write records it exactly once.
  it.each([
    ["a passing insight", () => insightReply([{ title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] }])],
    ["0 passing insights", () => insightReply([{ title: "One entry", sourceEntries: [1] }])],
    ["an empty reply", () => JSON.stringify({ summary: "", insights: [] })],
    ["a malformed reply", () => "not json at all"],
  ])("is the first write after the lock, once, for %s", async (_label, reply) => {
    vi.mocked(chat).mockResolvedValue(reply());
    await synthesizeMemoryStage.run(ctx());

    const texts = innerTexts();
    const owned = texts.findIndex((t) => t.includes("select 1 from public.entries"));
    const lock = texts.findIndex((t) => t.includes("pg_advisory_xact_lock(hashtext("));
    const stamps = texts.flatMap((t, i) => (isStamp(t) ? [i] : []));
    expect(sqlMock.begin).toHaveBeenCalledOnce();
    expect(owned).toBeGreaterThanOrEqual(0);
    expect(lock).toBeGreaterThan(owned);
    expect(stamps).toEqual([lock + 1]);
    expect(inner[lock + 1]!.values).toEqual(expect.arrayContaining([USER, 64, READ_AT]));
    expect(outer.some((r) => isStamp(r.text))).toBe(false);
  });

  it("is not written for a crisis entry, though the run reached the model", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] }]));
    await synthesizeMemoryStage.run({ ...ctx(), transcript: "I want to die" });
    expect(chat).toHaveBeenCalledOnce();
    expect(sqlMock.begin).not.toHaveBeenCalled();
    expect([...outer, ...inner].some((r) => isStamp(r.text))).toBe(false);
  });

  it("is written with the insights, in the same transaction, after the lock", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] }]));
    await synthesizeMemoryStage.run(ctx());

    const write = bump()!;
    expect(write.text).toContain("synthesized_at");
    // The run's read instant (now() only when it is unknown); on conflict the pair is replaced
    // only when no run that read later committed (see the out-of-order test below).
    expect(write.text).toContain("values (?, coalesce(?::text::timestamptz, now()), ?)");
    expect(write.values.slice(0, 3)).toEqual([USER, READ_AT, 64]);
    // N as read at the top of the run, not a recount at write time.
    expect(write.values).toContain(64);
    const texts = innerTexts();
    const lock = texts.findIndex((t) => t.includes("pg_advisory_xact_lock(hashtext("));
    expect(lock).toBeLessThan(texts.indexOf(write.text));
    expect(texts.findIndex((t) => t.includes("insert into public.insights"))).toBeGreaterThan(texts.indexOf(write.text));
  });

  it.each([
    ["with a stored reflection", () => insightReply([{ title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] }])],
    ["alone, with nothing to store", () => JSON.stringify({ summary: "", insights: [] })],
  ])("keeps a newer run's stamp whole when it committed first (%s)", async (_label, reply) => {
    vi.mocked(chat).mockResolvedValue(reply());
    await synthesizeMemoryStage.run(ctx());

    const write = bump()!;
    // A run that committed after this one read its stats keeps its pair: both columns are replaced
    // together, and only when the stored synthesized_at is not later than this run's read time.
    expect(write.text).toMatch(
      /set synthesized_at = excluded\.synthesized_at, synthesized_take_count = excluded\.synthesized_take_count where /,
    );
    expect(write.text).toContain("public.memory.synthesized_at <= ?::text::timestamptz");
    expect(write.text).not.toMatch(/greatest\(/);
    expect(write.values).toContainEqual(READ_AT);
  });

  it("is written even when no insight passes the gate", async () => {
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "One entry", sourceEntries: [1] }]));
    await synthesizeMemoryStage.run(ctx());

    expect(bump()!.text).toContain("synthesized_take_count");
    expect(bump()!.values).toContain(64);
    expect(innerTexts().some((t) => t.includes("insert into public.insights"))).toBe(false);
  });

  it("is written, with only the cadence columns, when the reply has no summary and nothing passes", async () => {
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "", insights: [{ title: "x", sourceEntries: [1] }] }));
    await synthesizeMemoryStage.run(ctx());

    const write = bump()!;
    expect(write.text).toContain("synthesized_take_count");
    expect(write.values).toContain(64);
    // The stored reflection is left alone: only the cadence columns change.
    expect(write.text).not.toContain("summary = excluded.summary");
    expect(write.text).not.toContain("key_insights");
    expect(innerTexts().some((t) => t.includes("pg_advisory_xact_lock(hashtext("))).toBe(true);
    expect(innerTexts().some((t) => t.includes("select 1 from public.entries"))).toBe(true);
    // Keep-on-fail re-validation still runs on a reply with nothing to store (GOO-1005).
    expect(innerTexts().some((t) => EVIDENCE_READ.test(t))).toBe(true);
    // The GOO-1005 gate line is still logged on this non-crisis run.
    const gateLines = vi.mocked(console.info).mock.calls.map((c) => String(c[0])).filter((l) => l.includes("insight_gate"));
    expect(gateLines).toHaveLength(1);
  });

  it("is written, with only the cadence columns, when the reply is malformed", async () => {
    vi.mocked(chat).mockResolvedValue("not json at all");
    await synthesizeMemoryStage.run(ctx());

    const write = bump()!;
    expect(write.text).toContain("synthesized_take_count");
    expect(write.text).not.toContain("key_insights");
  });

  it("is not written when the entry was deleted during the model call", async () => {
    entryOwned = false;
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "Rest keeps returning", sourceEntries: [1, 2, 4, 6] }]));
    await synthesizeMemoryStage.run(ctx());
    expect(bump()).toBeUndefined();
  });

  it("is not written when the entry was deleted, even with an empty reply", async () => {
    entryOwned = false;
    vi.mocked(chat).mockResolvedValue(JSON.stringify({ summary: "", insights: [] }));
    await synthesizeMemoryStage.run(ctx());
    expect(bump()).toBeUndefined();
  });
});

// GOO-1007: stable identity. A passing insight that matches an active one refreshes it in place.
describe("carry-forward write", () => {
  const REFRESH = /update public\.insights set type = \?/;
  const passingReply = (title = "Rest keeps returning") => insightReply([{ title, sourceEntries: [1, 2, 4, 6] }]);
  const refreshes = () => inner.filter((r) => REFRESH.test(r.text));
  const inserts = () => inner.filter((r) => r.text.includes("insert into public.insights"));
  const expireCalls = () => inner.filter((r) => anyExpire(r.text));
  const DAY = 86_400_000;

  it("refreshes a title-matched row in place, keeping id, created_at and is_read", async () => {
    stored = [{ id: "ins-kept", title: "Rest keeps returning.", entryIds: KEPT_EVIDENCE }];
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    expect(inserts()).toHaveLength(0);
    expect(innerTexts().some((t) => t.includes("delete from public.insights"))).toBe(false);
    const [refresh] = refreshes();
    expect(refresh!.values).toEqual(expect.arrayContaining(["ins-kept", USER, "Rest keeps returning", "pattern", 2]));
    // Every model-written column, styled by type, and the carry-forward stamp; never the identity.
    for (const column of ["title", "body", "detail_body", "icon", "accent_color", "priority"]) {
      expect(refresh!.text).toContain(`${column} = ?`);
    }
    expect(refresh!.values).toEqual(expect.arrayContaining(["🔄", "#c4956a"]));
    expect(refresh!.text).toContain("carried_forward_at = now()");
    // The SET clause never writes the identity; the WHERE clause only reads expires_at.
    expect(refresh!.text.split(" where ")[0]).not.toMatch(/is_read|created_at|expires_at|\bid =/);
    expect(refresh!.text).toContain("where id = ? and user_id = ?");
    expect(memoryInsert().values).toContainEqual(["Rest keeps returning"]);
  });

  it("resolves a refreshed row's citations against the new insight's own evidence (GOO-1010)", async () => {
    // The stored row cites e-new-2 (2026-09-17); the reply cites e-new-1, e-new-3 and e-new-5 but
    // not e-new-2. A date citation resolves only against the passing insight's verified evidence,
    // so the old row's evidence never lends a date to the refreshed prose.
    stored = [{ id: "ins-kept", title: "Rest keeps returning", entryIds: KEPT_EVIDENCE }];
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        summary: "You keep returning to rest.",
        insights: [
          {
            type: "pattern",
            title: "Rest keeps returning",
            body: "You rested (2026-09-19). You paused (2026-09-17).",
            detail: "It came back (entry 4; 2026-09-11).",
            priority: 2,
            sourceEntries: [1, 2, 4, 6],
          },
        ],
      }),
    );
    await synthesizeMemoryStage.run(ctx());

    expect(inserts()).toHaveLength(0);
    const [refresh] = refreshes();
    expect(refresh!.values).toContain("You rested ([entry:e-new-1]). You paused.");
    expect(refresh!.values).toContain("It came back ([entry:e-new-3]; [entry:e-new-5]).");
  });

  it("refreshes only a row that is still active, and inserts the insight when the row was expired meanwhile", async () => {
    stored = [{ id: "ins-kept", title: "Rest keeps returning", entryIds: KEPT_EVIDENCE }];
    refreshLost = true;
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    const [refresh] = refreshes();
    expect(refresh!.text).toContain("and (expires_at is null or expires_at > now())");
    expect(refresh!.text).toContain("returning id");
    // The expired row's evidence and parts are left alone; the insight is stored as a new row.
    const touchesKept = inner.filter((r) => /insight_(entries|parts)/.test(r.text) && r.values.includes("ins-kept"));
    expect(touchesKept).toHaveLength(0);
    const [insert] = inserts();
    expect(insert!.values).toEqual(expect.arrayContaining([USER, "Rest keeps returning"]));
    expect(memoryInsert().values).toContainEqual(["Rest keeps returning"]);
  });

  it("refreshes a row whose evidence overlaps at least half, under the new title", async () => {
    // Shares LATEST, e-new-1 and e-new-3 with the reply: 3 of 5 distinct ids (0.6). Its own evidence
    // (4 days, an 11-day span) passes the full re-check, so it is still active to be matched.
    stored = [{ id: "ins-kept", title: "An older wording", entryIds: [LATEST, "e-new-1", "e-new-3", "e-new-6"] }];
    vi.mocked(chat).mockResolvedValue(passingReply("A newer wording"));
    await synthesizeMemoryStage.run(ctx());

    expect(inserts()).toHaveLength(0);
    expect(refreshes()[0]!.values).toEqual(expect.arrayContaining(["ins-kept", "A newer wording"]));
  });

  it("replaces a refreshed row's evidence by inserting the new rows before deleting the old", async () => {
    stored = [{ id: "ins-kept", title: "Rest keeps returning", entryIds: KEPT_EVIDENCE }];
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    const texts = innerTexts();
    const add = texts.findIndex((t) => t.includes("insert into public.insight_entries"));
    const drop = texts.findIndex((t) => t.includes("delete from public.insight_entries"));
    expect(add).toBeGreaterThan(texts.findIndex((t) => REFRESH.test(t)));
    expect(drop).toBeGreaterThan(add);
    expect(inner[add]!.text).toContain("on conflict (insight_id, entry_id) do nothing");
    expect(inner[add]!.values).toEqual(expect.arrayContaining(["ins-kept", USER]));
    expect(inner[add]!.values).toContainEqual(PASSING_EVIDENCE);
    expect(inner[drop]!.text).toContain("insight_id = ?");
    expect(inner[drop]!.text).toContain("entry_id <> all(?::uuid[])");
    expect(inner[drop]!.values).toContain("ins-kept");
    expect(inner[drop]!.values).toContainEqual(PASSING_EVIDENCE);
  });

  it("replaces a refreshed row's parts", async () => {
    stored = [{ id: "ins-kept", title: "Rest keeps returning", entryIds: KEPT_EVIDENCE }];
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    const drop = inner.find((r) => r.text.includes("delete from public.insight_parts"))!;
    expect(drop.text).toContain("insight_id = ?");
    expect(drop.values).toContain("ins-kept");
  });

  it("inserts an unmatched passing insight with the carry-forward stamp and keeps the unmatched active row", async () => {
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    expect(refreshes()).toHaveLength(0);
    const [insert] = inserts();
    expect(insert!.text).toContain("carried_forward_at");
    expect(insert!.text).toMatch(/false, now\(\)/);
    expect(expireCalls()).toHaveLength(0);
    expect(memoryInsert().values).toContainEqual(["Rest keeps returning", "Old pattern"]);
  });

  it("matches only active insights that survive the full-gate re-check", async () => {
    // Same title, but its evidence fails the gate: it is expired, and the reply is inserted fresh.
    stored = [{ id: "ins-weak", title: "Rest keeps returning", entryIds: ["e-new-1", "e-new-2", "e-new-3"] }];
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    expect(refreshes()).toHaveLength(0);
    expect(inserts()).toHaveLength(1);
    expect(expireCalls()[0]!.values).toContainEqual(["ins-weak"]);
  });

  it("expires a stale unmatched row and leaves it out of key_insights", async () => {
    dbNow = new Date("2026-12-01T09:00:00Z"); // KEPT's newest evidence (Sep 20) is 72 days old
    stored = [{ id: "ins-stale", title: "Long ago", entryIds: KEPT_EVIDENCE, createdAt: new Date("2026-09-25T00:00:00Z") }];
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    const [expire] = expireCalls();
    // Dated now(), not the stats read: the plan leaves this run's insight active, so the expiry
    // cannot empty the set and fire the insights_expired override.
    expect(CARRY_EXPIRE.test(expire!.text)).toBe(true);
    expect(expire!.values).toContainEqual(["ins-stale"]);
    expect(expire!.values).toContain(USER);
    expect(expire!.text).toContain("(expires_at is null or expires_at > now())");
    expect(memoryInsert().values).toContainEqual(["Rest keeps returning"]);
  });

  it("keeps an unmatched row carried forward within 60 days", async () => {
    dbNow = new Date("2026-12-01T09:00:00Z");
    stored = [
      {
        id: "ins-recent",
        title: "Still recent",
        entryIds: KEPT_EVIDENCE,
        createdAt: new Date("2026-06-01T00:00:00Z"),
        carriedForwardAt: new Date(dbNow.getTime() - 59 * DAY),
      },
    ];
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    expect(expireCalls()).toHaveLength(0);
    expect(memoryInsert().values).toContainEqual(["Rest keeps returning", "Still recent"]);
  });

  it("caps the active set at five, expiring the least recently carried forward", async () => {
    stored = [1, 2, 3, 4, 5].map((i) => ({
      id: `ins-${i}`,
      title: `Kept ${i}`,
      entryIds: KEPT_EVIDENCE,
      carriedForwardAt: new Date(dbNow.getTime() - i * DAY),
    }));
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    expect(expireCalls()).toHaveLength(1);
    expect(expireCalls()[0]!.values).toContainEqual(["ins-5"]);
    expect(memoryInsert().values).toContainEqual(["Rest keeps returning", "Kept 1", "Kept 2", "Kept 3", "Kept 4"]);
  });

  it("writes the insights after the memory row, and expires after the writes", async () => {
    stored = [1, 2, 3, 4, 5].map((i) => ({ id: `ins-${i}`, title: `Kept ${i}`, entryIds: KEPT_EVIDENCE }));
    vi.mocked(chat).mockResolvedValue(passingReply());
    await synthesizeMemoryStage.run(ctx());

    const texts = innerTexts();
    const memory = texts.findIndex((t) => t.includes("insert into public.memory"));
    const insert = texts.findIndex((t) => t.includes("insert into public.insights"));
    const expire = texts.length - 1 - [...texts].reverse().findIndex((t) => CARRY_EXPIRE.test(t));
    expect(insert).toBeGreaterThan(memory);
    expect(expire).toBeGreaterThan(insert);
  });

  it("keep-on-fail applies neither staleness nor the cap: the re-checked set stays", async () => {
    dbNow = new Date("2026-12-01T09:00:00Z");
    stored = [{ id: "ins-stale", title: "Long ago", entryIds: KEPT_EVIDENCE, createdAt: new Date("2026-09-25T00:00:00Z") }];
    vi.mocked(chat).mockResolvedValue(insightReply([{ title: "One entry", sourceEntries: [1] }]));
    await synthesizeMemoryStage.run(ctx());

    expect(expireCalls()).toHaveLength(0);
    expect(refreshes()).toHaveLength(0);
    expect(memoryInsert().values).toContainEqual(["Long ago"]);
  });
});
