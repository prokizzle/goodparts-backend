import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The two ways a `deletion_register` row can end up with no entry anchor, and both are
 * about a row that ALREADY EXISTS rather than one being created.
 *
 * 20260923000013 added `entry_id` because a claim re-owns `entries` and not this table:
 * `d.user_id` can name an account `claim_anonymous_data` has deleted, and the entry is the
 * one handle a claim moves rather than destroys. Writing the column on a fresh insert is
 * only half of that, because `(artifact_kind, artifact_ref)` is unique and every writer
 * here is an upsert:
 *
 *   * `failTranscription` (db.ts) filed its row with no `entry_id` at all. Its ONLY
 *     entry-side reach is then the confirming pass's provider-id fallback — an entry whose
 *     `transcript_provider_id` equals the ref — and that fallback is destroyed by design
 *     from three directions: `withholdCompletedTranscription` nulls the column in the same
 *     transaction that registers the erasure, `completeTranscription` clears it on success,
 *     and `submit_entry`'s re-admit path clears it when the client replays a failed take
 *     (20260921000001). After any of those, plus a claim, the row is reachable by nothing.
 *   * `withholdCompletedTranscription` writes the anchor but takes `do nothing` on the
 *     conflict, so a row filed by an older worker — one deployed before the column existed,
 *     which is every worker between 20260920000002 and this change — keeps its null anchor.
 *     That one matters most: this transaction nulls `transcript_provider_id`, so it is the
 *     LAST moment the provider-id fallback can still be traded for a durable anchor.
 *
 * `settleVendorSubmission` already coalesces on its conflict; these pin the other two.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; args: unknown[] }[] = [];
  let respond: (text: string) => unknown[] = () => [];

  function tag(strings: TemplateStringsArray, ...args: unknown[]): Promise<unknown[]> {
    const text = strings.join(" ? ");
    recorded.push({ text, args });
    return Promise.resolve(respond(text));
  }
  (tag as unknown as { begin: unknown }).begin = async (cb: (tx: typeof tag) => Promise<unknown>) => {
    recorded.push({ text: "BEGIN", args: [] });
    try {
      return await cb(tag);
    } finally {
      recorded.push({ text: "COMMIT", args: [] });
    }
  };
  (tag as unknown as { end: unknown }).end = async () => {};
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

vi.mock("postgres", () => ({ default: () => h.sql }));

import { failTranscription } from "../db.ts";
import { withholdCompletedTranscription } from "../withdrawalGate.ts";

const ANON = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";
const TRANSCRIPT = "t_held";

const register = () =>
  h.recorded.find((q) => q.text.includes("insert into public.deletion_register"))!;

beforeEach(() => {
  h.reset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("failTranscription anchors the vendor copy it registers", () => {
  beforeEach(() => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: ANON }];
      if (text.includes("update public.entries")) return [{ id: ENTRY, user_id: ANON }];
      return [];
    });
  });

  it("writes entry_id beside the uid it confirmed under the lock", async () => {
    expect(await failTranscription(ENTRY, TRANSCRIPT, "transcription_failed", "job error")).toBe(true);

    const insert = register();
    expect(insert).toBeDefined();
    // The uid stays: it is the row's last handle once the entry is deleted outright, which
    // is exactly why 20260923000013 made the anchor a SOFT reference instead of an FK.
    expect(insert.args).toContain(ANON);
    // The anchor. Without it this row stands on a uid a claim can delete and on the entry
    // still happening to name the transcript — and the entry stops naming it the moment a
    // withhold, a completion or a re-admit clears transcript_provider_id.
    expect(insert.text).toContain("entry_id");
    expect(insert.args).toContain(ENTRY);
    // And it comes from the guarded update's own `returning`, which is the row this
    // transaction PROVED it owns — still 'transcribing', still carrying the expected
    // provider id, under the account lock. Reading the anchor from the same place as the
    // uid is what keeps the two from ever describing different rows, and it needs no uuid
    // validation because it came out of the column rather than off a URL.
    const update = h.recorded.find((q) => q.text.includes("update public.entries"))!;
    expect(update.text).toContain("returning id, user_id");
  });

  it("anchors a row an earlier writer left unanchored rather than skipping it", async () => {
    await failTranscription(ENTRY, TRANSCRIPT, "transcription_failed", "job error");

    const insert = register();
    // `do nothing` over a pre-existing row is how an unanchored row survives a writer that
    // knew the entry. Bounded to erased_at is null so a confirmed erasure is never reopened,
    // and coalescing so a row that already has an anchor keeps it.
    expect(insert.text).toContain("do update");
    expect(insert.text).toContain("coalesce(excluded.entry_id, deletion_register.entry_id)");
    expect(insert.text).toContain("deletion_register.erased_at is null");
  });
});

describe("withholdCompletedTranscription anchors a row that is already there", () => {
  beforeEach(() => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: ANON }];
      if (text.includes("as withdrawn")) return [{ withdrawn: true }];
      if (text.includes("update public.entries")) return [{ id: ENTRY }];
      return [];
    });
  });

  it("coalesces the anchor onto a conflicting row instead of leaving it null", async () => {
    expect(await withholdCompletedTranscription(ENTRY, ANON, TRANSCRIPT, "words")).toBe("withheld");

    const insert = h.recorded.find(
      (q) => q.text.includes("insert into public.deletion_register") && q.args.includes(TRANSCRIPT),
    )!;
    expect(insert).toBeDefined();
    // This is the last transaction in which the provider-id fallback still resolves — the
    // update above sets transcript_provider_id = null. A `do nothing` here leaves a row
    // written by an older worker with no anchor at all, permanently.
    expect(insert.text).toContain("do update");
    expect(insert.text).toContain("coalesce(excluded.entry_id, deletion_register.entry_id)");
    expect(insert.text).toContain("deletion_register.erased_at is null");
  });

  it("re-attributes the conflicting row to the owner it confirmed under the lock", async () => {
    await withholdCompletedTranscription(ENTRY, ANON, TRANSCRIPT, "words");

    const insert = h.recorded.find(
      (q) => q.text.includes("insert into public.deletion_register") && q.args.includes(TRANSCRIPT),
    )!;
    // The same trade settleVendorSubmission makes on its own confirmed branch: this
    // transaction has already refused to act unless `entries.user_id` equals `userId` under
    // lock_account_for_write, so the uid on a pre-existing row is either the same one or a
    // stale attribution a claim orphaned. The uid is the row's last handle after the entry
    // is deleted, so leaving it pointing at a deleted account is not a safe default.
    expect(insert.text).toContain("set user_id = excluded.user_id");
  });
});
