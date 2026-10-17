import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sql } from "../../db.ts";
import { checkNoticeReceipts, sendDueNoticePushes } from "../../notice-push-sender.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The security notice push's SQL against the security_notice_pushes migration (GOO-920).
 *
 * The unit tests answer queries by text, so they cannot show that the claim honours the table's
 * key, that the send's counts satisfy its checks, or that postgres.js writes an empty ticket list.
 * Expo is stubbed: every message gets an ok ticket with a fresh id, and every receipt is ok.
 */

const TOKENS = ["ExponentPushToken[goo920-a]", "ExponentPushToken[goo920-b]"];

let fx: Fixture;
let noticeId: number;
const sentBodies: unknown[][] = [];

function stubExpo(): void {
  let next = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (url.endsWith("/getReceipts")) {
      const data = Object.fromEntries((body.ids as string[]).map((id) => [id, { status: "ok" }]));
      return { ok: true, status: 200, json: async () => ({ data }) };
    }
    sentBodies.push(body);
    const data = (body as unknown[]).map(() => ({ status: "ok", id: `goo920-ticket-${next++}` }));
    return { ok: true, status: 200, json: async () => ({ data }) };
  }));
}

async function pushRow() {
  const [row] = await sql<{
    attempts: number; sent_at: Date | null; tokens: number | null; accepted: number | null;
    ticket_ids: string[] | null; delivered: number | null; receipts_unknown: number | null;
  }[]>`
    select attempts, sent_at, tokens, accepted, ticket_ids, delivered, receipts_unknown
      from public.security_notice_pushes where notice_id = ${noticeId}
  `;
  return row;
}

describeDb("security notice push", () => {
  beforeAll(async () => {
    fx = await seedUser();
    for (const token of TOKENS) {
      await sql`insert into public.push_tokens (token, user_id, platform) values (${token}, ${fx.userId}, 'ios')`;
    }
    // One live notice per app: retire any a previous run left, then publish this run's.
    await sql`
      select public.operator_retire_security_notice(id, 'goo920-test') from public.security_notices
       where app = 'goodparts' and published_at is not null and retired_at is null
    `;
    const [created] = await sql<{ id: string }[]>`
      select public.operator_create_security_notice('Synthetic notice', 'Synthetic body.', 'goo920-test') as id
    `;
    noticeId = Number(created!.id);
    await sql`select public.operator_publish_security_notice(${noticeId}, 'goo920-test')`;
  });

  beforeEach(() => {
    sentBodies.length = 0;
    stubExpo();
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    // Gone, not just retired: security_notices_test.sql expects an empty table on a shared stack.
    await sql`delete from public.security_notice_pushes where notice_id = ${noticeId}`;
    await sql`delete from public.security_notices where id = ${noticeId}`;
    await teardown(fx);
  });

  it("pushes a newly live notice to every token once, and records the counts", async () => {
    await sendDueNoticePushes();

    const sent = sentBodies.flat() as { to: string }[];
    expect(sent.map((m) => m.to)).toEqual(expect.arrayContaining(TOKENS));
    const row = await pushRow();
    expect(row?.sent_at).not.toBeNull();
    expect(row?.tokens).toBe(sent.length);
    expect(row?.accepted).toBe(sent.length);
    expect(row?.ticket_ids).toHaveLength(sent.length);

    sentBodies.length = 0;
    await sendDueNoticePushes();
    expect(sentBodies).toHaveLength(0);
  });

  it("reads the receipts once the send is 15 minutes old, then drops the ids", async () => {
    await checkNoticeReceipts();
    expect((await pushRow())?.delivered).toBeNull(); // too soon

    await sql`update public.security_notice_pushes set sent_at = now() - interval '20 minutes' where notice_id = ${noticeId}`;
    await checkNoticeReceipts();

    const row = await pushRow();
    expect(row?.delivered).toBe(row?.accepted);
    expect(row?.receipts_unknown).toBe(0);
    expect(row?.ticket_ids).toBeNull();
  });

  it("keeps the receipt ids through a failed read, and finalises them near and past the window", async () => {
    const unread = (age: string) => sql`
      update public.security_notice_pushes
         set receipts_checked_at = null, delivered = null, undelivered = null, receipts_unknown = null,
             ticket_ids = array['goo920-r1', 'goo920-r2'], sent_at = now() - ${age}::interval
       where notice_id = ${noticeId}
    `;
    const refuse = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    vi.stubGlobal("fetch", refuse);

    await unread("20 minutes");
    await checkNoticeReceipts();
    let row = await pushRow();
    expect(row?.ticket_ids).toEqual(["goo920-r1", "goo920-r2"]); // kept for the next pass
    expect(row?.receipts_unknown).toBeNull();

    await unread("23 hours 30 minutes");
    await checkNoticeReceipts();
    row = await pushRow();
    expect(row?.ticket_ids).toBeNull();
    expect(row?.receipts_unknown).toBe(2);

    refuse.mockClear();
    await unread("2 days");
    await checkNoticeReceipts();
    row = await pushRow();
    expect(refuse).not.toHaveBeenCalled(); // past Expo's day: nothing left to ask
    expect(row?.ticket_ids).toBeNull();
    expect(row?.receipts_unknown).toBe(2);
  });

  it("retries a claim no send finished, after ten minutes", async () => {
    await sql`
      update public.security_notice_pushes
         set sent_at = null, tokens = null, accepted = null, failed = null, unregistered = null,
             receipts_checked_at = null, delivered = null, undelivered = null, receipts_unknown = null,
             claimed_at = now() - interval '11 minutes'
       where notice_id = ${noticeId}
    `;
    await sendDueNoticePushes();
    const row = await pushRow();
    expect(row?.attempts).toBe(2);
    expect(row?.sent_at).not.toBeNull();
  });

  it("records a send to no tokens with an empty ticket list", async () => {
    await sql`
      update public.security_notice_pushes
         set sent_at = null, tokens = null, accepted = null, failed = null, unregistered = null,
             ticket_ids = null, claimed_at = now() - interval '11 minutes'
       where notice_id = ${noticeId}
    `;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as unknown[];
      const data = body.map(() => ({ status: "error", details: { error: "MessageRateExceeded" } }));
      return { ok: true, status: 200, json: async () => ({ data }) };
    }));
    await sendDueNoticePushes();
    const row = await pushRow();
    expect(row?.accepted).toBe(0);
    expect(row?.ticket_ids).toEqual([]);
  });
});
