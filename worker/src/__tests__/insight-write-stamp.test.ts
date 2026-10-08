import { describe, expect, it } from "vitest";
import { type Tx, stampSynthesisRun } from "../stages/insight-write.ts";

/**
 * GOO-1006 review: the cadence stamp keeps (synthesized_at, synthesized_take_count) as a pair.
 * When another run committed after this one read its stats, the stored pair stays whole: never
 * this run's timestamp with the other run's count, and never the larger of the two counts. The
 * real interleavings run against the database in synthesis-cadence.integration.test.ts; this pins
 * the statement's shape. Synthetic ids only.
 */

const USER = "00000000-0000-4000-8000-0000000000aa";
const READ_AT = "2026-10-08T09:00:00.123456Z";

async function captureStamp(): Promise<{ text: string; values: unknown[] }> {
  const calls: { text: string; values: unknown[] }[] = [];
  const tx = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join("?").replace(/\s+/g, " "), values });
    return [];
  }) as unknown as Tx;
  await stampSynthesisRun(tx, USER, { takeCount: 8, readAt: READ_AT });
  expect(calls).toHaveLength(1);
  return calls[0]!;
}

describe("stampSynthesisRun", () => {
  it("writes this run's (readAt, N) for a user with no memory row: the instant the count belongs to", async () => {
    const { text, values } = await captureStamp();
    expect(text).toContain(
      "insert into public.memory (user_id, synthesized_at, synthesized_take_count) values (?, coalesce(?::text::timestamptz, now()), ?)",
    );
    expect(values.slice(0, 3)).toEqual([USER, READ_AT, 8]);
  });

  it("binds readAt as text, so its microseconds are not rounded through a JS Date", async () => {
    const { text } = await captureStamp();
    expect(text).not.toMatch(/\?::timestamptz/);
  });

  it("falls back to now() only when the read time is unknown", async () => {
    const calls: unknown[][] = [];
    const tx = (async (_s: TemplateStringsArray, ...values: unknown[]) => {
      calls.push(values);
      return [];
    }) as unknown as Tx;
    await stampSynthesisRun(tx, USER, { takeCount: 8, readAt: null });
    expect(calls[0]!.slice(0, 3)).toEqual([USER, null, 8]);
  });

  it("replaces both columns together, guarded by one condition on the stored synthesized_at", async () => {
    const { text, values } = await captureStamp();
    const update = text.slice(text.indexOf("on conflict"));
    expect(update).toMatch(
      /do update set synthesized_at = excluded\.synthesized_at, synthesized_take_count = excluded\.synthesized_take_count where /,
    );
    // Kept whole when a run committed after this one read: the update only happens when the
    // stored stamp is absent or not later than this run's readAt.
    expect(update).toMatch(/where .*public\.memory\.synthesized_at is null or public\.memory\.synthesized_at <= \?::text::timestamptz/);
    expect(values).toContain(READ_AT);
  });

  it("never mixes the two runs' values: no greatest() and no per-column case", async () => {
    const { text } = await captureStamp();
    expect(text).not.toMatch(/greatest\(/i);
    expect(text).not.toMatch(/\bcase when\b/i);
  });

  it("reports whether this run's pair was written, so a kept newer pair does not backdate expiries", async () => {
    const run = (rows: unknown[]) =>
      stampSynthesisRun((async () => rows) as unknown as Tx, USER, { takeCount: 8, readAt: READ_AT });
    expect(await run([{ "?column?": 1 }])).toBe(true);
    expect(await run([])).toBe(false);
    const { text } = await captureStamp();
    expect(text).toMatch(/ returning 1 ?$/);
  });

  it("writes when the read time is unknown, rather than freezing the stored pair", async () => {
    const { text } = await captureStamp();
    expect(text).toMatch(/where \?::text::timestamptz is null or /);
  });
});
