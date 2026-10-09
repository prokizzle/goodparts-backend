import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db.ts", () => ({
  accountDeleteBegun: vi.fn(async () => null),
  handOffMessage: vi.fn(async () => true),
}));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { accountDeleteBegun, handOffMessage } from "../db.ts";
import { captureError } from "../sentry.ts";
import {
  DELETE_GATE_ALERT_AFTER_MS,
  DELETE_GATE_DEFER_SECONDS,
  deferWhileDeleteBegun,
} from "../account-delete-gate.ts";

const OWNER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";
const NOW = Date.parse("2026-10-09T12:00:00Z");
const payload = { entry_id: ENTRY, user_id: OWNER, generation: 3, epoch_aborts: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(accountDeleteBegun).mockResolvedValue(null);
  vi.mocked(handOffMessage).mockResolvedValue(true);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("deferWhileDeleteBegun (GOO-1040, decision 032 option b)", () => {
  it("proceeds when no delete is begun on the account, sending nothing", async () => {
    const gate = await deferWhileDeleteBegun("post_enrichment", 7, payload, OWNER, ENTRY, NOW);
    expect(gate).toBe("proceed");
    expect(accountDeleteBegun).toHaveBeenCalledWith(OWNER, ENTRY);
    expect(handOffMessage).not.toHaveBeenCalled();
  });

  it("defers under a begun delete: the same payload, re-sent delayed in the retire's transaction", async () => {
    vi.mocked(accountDeleteBegun).mockResolvedValue(new Date(0));
    const gate = await deferWhileDeleteBegun("post_enrichment", 7, payload, OWNER, ENTRY, NOW);
    expect(gate).toBe("deferred");
    expect(handOffMessage).toHaveBeenCalledWith(
      "post_enrichment",
      7,
      { ...payload, deferred_since: new Date(NOW).toISOString() },
      DELETE_GATE_DEFER_SECONDS,
    );
    expect(captureError).not.toHaveBeenCalled();
  });

  it("keeps the first deferral's timestamp across re-sends", async () => {
    vi.mocked(accountDeleteBegun).mockResolvedValue(new Date(0));
    const since = new Date(NOW - 60_000).toISOString();
    await deferWhileDeleteBegun("resynthesis", 9, { user_id: OWNER, deferred_since: since }, OWNER, null, NOW);
    expect(handOffMessage).toHaveBeenCalledWith(
      "resynthesis",
      9,
      { user_id: OWNER, deferred_since: since },
      DELETE_GATE_DEFER_SECONDS,
    );
  });

  it("alerts once past the ceiling, content-free, and still defers", async () => {
    vi.mocked(accountDeleteBegun).mockResolvedValue(new Date(0));
    const since = new Date(NOW - DELETE_GATE_ALERT_AFTER_MS).toISOString();
    const gate = await deferWhileDeleteBegun("entry_pipeline", 11, { ...payload, deferred_since: since }, OWNER, ENTRY, NOW);
    expect(gate).toBe("deferred");
    expect(captureError).toHaveBeenCalledTimes(1);
    const [, tags, level] = vi.mocked(captureError).mock.calls[0]!;
    expect(level).toBe("warning");
    // Queue and message id only: no user id, no entry id, no text.
    expect(tags).toEqual({ flow: "accountDeleteGate", queue: "entry_pipeline", msgId: "11", deferredMinutes: "30" });
    expect(handOffMessage).toHaveBeenCalledWith(
      "entry_pipeline",
      11,
      { ...payload, deferred_since: since, delete_gate_alerted: true },
      DELETE_GATE_DEFER_SECONDS,
    );
  });

  it("does not alert again for a chain that already alerted", async () => {
    vi.mocked(accountDeleteBegun).mockResolvedValue(new Date(0));
    const since = new Date(NOW - 3 * DELETE_GATE_ALERT_AFTER_MS).toISOString();
    const gate = await deferWhileDeleteBegun(
      "seed_prompts",
      12,
      { user_id: OWNER, deferred_since: since, delete_gate_alerted: true },
      OWNER,
      null,
      NOW,
    );
    expect(gate).toBe("deferred");
    expect(captureError).not.toHaveBeenCalled();
  });

  it("an unreadable deferred_since restarts the clock rather than alerting or throwing", async () => {
    vi.mocked(accountDeleteBegun).mockResolvedValue(new Date(0));
    await deferWhileDeleteBegun("seed_prompts", 13, { user_id: OWNER, deferred_since: "not a date" }, OWNER, null, NOW);
    expect(captureError).not.toHaveBeenCalled();
    expect(handOffMessage).toHaveBeenCalledWith(
      "seed_prompts",
      13,
      { user_id: OWNER, deferred_since: new Date(NOW).toISOString() },
      DELETE_GATE_DEFER_SECONDS,
    );
  });

  it("a failed lookup leaves the message for redelivery: never processed, never dropped", async () => {
    vi.mocked(accountDeleteBegun).mockRejectedValue(new Error("connection reset"));
    const gate = await deferWhileDeleteBegun("post_enrichment", 7, payload, OWNER, ENTRY, NOW);
    expect(gate).toBe("left");
    expect(handOffMessage).not.toHaveBeenCalled();
  });

  it("a failed or lost re-send leaves the message for redelivery", async () => {
    vi.mocked(accountDeleteBegun).mockResolvedValue(new Date(0));
    vi.mocked(handOffMessage).mockRejectedValueOnce(new Error("pgmq down"));
    expect(await deferWhileDeleteBegun("post_enrichment", 7, payload, OWNER, ENTRY, NOW)).toBe("left");
    vi.mocked(handOffMessage).mockResolvedValueOnce(false);
    expect(await deferWhileDeleteBegun("post_enrichment", 7, payload, OWNER, ENTRY, NOW)).toBe("left");
  });

  it("an account id that is not a uuid has no account to gate, and proceeds to the handler's own checks", async () => {
    const gate = await deferWhileDeleteBegun("seed_prompts", 7, { user_id: "" }, "", null, NOW);
    expect(gate).toBe("proceed");
    expect(accountDeleteBegun).not.toHaveBeenCalled();
  });

  it("a stamp newer than the chain's first deferral restarts the clock and re-arms the alert", async () => {
    // The chain alerted on an earlier stuck delete; that one resolved and a new one began a minute ago.
    vi.mocked(accountDeleteBegun).mockResolvedValue(new Date(NOW - 60_000));
    const old = new Date(NOW - 5 * DELETE_GATE_ALERT_AFTER_MS).toISOString();
    await deferWhileDeleteBegun("resynthesis", 9, { user_id: OWNER, deferred_since: old, delete_gate_alerted: true }, OWNER, null, NOW);
    expect(captureError).not.toHaveBeenCalled();
    expect(handOffMessage).toHaveBeenCalledWith(
      "resynthesis",
      9,
      { user_id: OWNER, deferred_since: new Date(NOW - 60_000).toISOString() },
      DELETE_GATE_DEFER_SECONDS,
    );
  });
});
