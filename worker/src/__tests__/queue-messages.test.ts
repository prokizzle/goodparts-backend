import { describe, expect, it } from "vitest";
import {
  pipelineMessageFromRow,
  renamePropagationMessageFromRow,
  resynthesisMessageFromRow,
  seedMessageFromRow,
} from "../queue-messages.ts";

const UUID_A = "00000000-0000-4000-8000-000000000001";
const UUID_B = "00000000-0000-4000-8000-000000000002";

describe("pipelineMessageFromRow", () => {
  it("maps a parsed payload and keeps optional values", () => {
    const enqueuedAt = new Date("2026-10-16T12:00:00Z");
    const payload = { entry_id: UUID_A, user_id: UUID_B, generation: 3, epoch_aborts: 2, key_retries: 4 };
    expect(pipelineMessageFromRow({ msg_id: "7", read_ct: "4", enqueued_at: enqueuedAt, message: payload })).toEqual({
      msgId: 7,
      readCt: 4,
      enqueuedAt,
      entryId: UUID_A,
      userId: UUID_B,
      generation: 3,
      epochAborts: 2,
      keyRetries: 4,
      payload,
    });
  });

  it.each([
    ["null payload", null],
    ["malformed JSON", "{"],
    ["JSON primitive", "42"],
  ])("uses safe defaults for %s", (_label, message) => {
    expect(pipelineMessageFromRow({ msg_id: 1, read_ct: 1, enqueued_at: null, message })).toEqual({
      msgId: 1,
      readCt: 1,
      enqueuedAt: null,
      entryId: "",
      userId: "",
      generation: null,
      epochAborts: 0,
      keyRetries: 0,
      payload: {},
    });
  });

  it("parses legacy JSON string payloads and normalizes malformed generation and abort counts", () => {
    const payload = { entry_id: UUID_A, user_id: UUID_B, generation: "3", epoch_aborts: -1, key_retries: "2" };
    expect(pipelineMessageFromRow({ msg_id: 1, read_ct: 2, enqueued_at: undefined, message: JSON.stringify(payload) })).toMatchObject({
      entryId: UUID_A,
      userId: UUID_B,
      generation: null,
      epochAborts: 0,
      keyRetries: 0,
      payload,
    });
  });
});

describe("resynthesisMessageFromRow", () => {
  it("maps ids, epoch and retry counters while de-duplicating valid UUIDs", () => {
    const payload = {
      user_id: UUID_A,
      part_ids: [UUID_A, UUID_A, UUID_B, "bad", 4],
      person_ids: [UUID_B],
      epoch: 12,
      epoch_aborts: 2,
      poison_resends: 1,
      step_retries: 3,
    };
    expect(resynthesisMessageFromRow({ msg_id: 3, read_ct: 2, enqueued_at: null, message: JSON.stringify(payload) })).toEqual({
      msgId: 3,
      readCt: 2,
      enqueuedAt: null,
      userId: UUID_A,
      partIds: [UUID_A, UUID_B],
      personIds: [UUID_B],
      epoch: 12,
      epochAborts: 2,
      poisonResends: 1,
      stepRetries: 3,
      payload,
    });
  });

  it("defaults malformed optional fields", () => {
    expect(resynthesisMessageFromRow({ msg_id: 1, read_ct: 1, enqueued_at: undefined, message: {
      user_id: 8,
      part_ids: "not-an-array",
      person_ids: ["bad"],
      epoch: Number.NaN,
      epoch_aborts: 0,
      poison_resends: "1",
      step_retries: -1,
    } })).toEqual({
      msgId: 1,
      readCt: 1,
      enqueuedAt: null,
      userId: "",
      partIds: [],
      personIds: [],
      epoch: null,
      epochAborts: 0,
      poisonResends: 0,
      stepRetries: 0,
      payload: {
        user_id: 8,
        part_ids: "not-an-array",
        person_ids: ["bad"],
        epoch: Number.NaN,
        epoch_aborts: 0,
        poison_resends: "1",
        step_retries: -1,
      },
    });
  });
});

describe("seedMessageFromRow", () => {
  it("maps queued onboarding hints", () => {
    const payload = { user_id: UUID_A, first_part: "Protector", focus: "work" };
    expect(seedMessageFromRow({ msg_id: 9, read_ct: 1, enqueued_at: null, message: payload })).toEqual({
      msgId: 9,
      readCt: 1,
      enqueuedAt: null,
      userId: UUID_A,
      firstPart: "Protector",
      focus: "work",
      fromRequest: false,
      payload,
    });
  });

  it("preserves current nullish fallback behavior for missing values", () => {
    expect(seedMessageFromRow({ msg_id: 2, read_ct: 3, enqueued_at: null, message: "{}" })).toEqual({
      msgId: 2,
      readCt: 3,
      enqueuedAt: null,
      userId: "",
      firstPart: null,
      focus: null,
      fromRequest: false,
      payload: {},
    });
  });

  it("reads a {user_id} message as a request whose hints sit in seed_prompt_requests (GOO-1137)", () => {
    const plain = seedMessageFromRow({ msg_id: 4, read_ct: 1, enqueued_at: null, message: { user_id: UUID_A } });
    expect(plain).toMatchObject({ userId: UUID_A, firstPart: null, focus: null, fromRequest: true });
    // A begun delete's deferral adds its own keys; the message is still a request.
    const deferred = { user_id: UUID_A, delete_deferred_since: "2026-10-18T00:00:00Z" };
    expect(seedMessageFromRow({ msg_id: 5, read_ct: 1, enqueued_at: null, message: deferred }).fromRequest).toBe(true);
  });

  it("reads a message carrying either hint key, even null, as the old shape", () => {
    for (const message of [{ user_id: UUID_A, first_part: null }, { user_id: UUID_A, focus: null }]) {
      expect(seedMessageFromRow({ msg_id: 6, read_ct: 1, enqueued_at: null, message }).fromRequest).toBe(false);
    }
  });

  it("never reads a request for a user_id that is not a uuid: no row could hold it", () => {
    const message = { user_id: "not-a-uuid" };
    expect(seedMessageFromRow({ msg_id: 7, read_ct: 1, enqueued_at: null, message }).fromRequest).toBe(false);
  });
});

describe("renamePropagationMessageFromRow (GOO-1031)", () => {
  it("maps a {user_id} payload, parsed or as a JSON string", () => {
    const enqueuedAt = new Date("2026-10-17T12:00:00Z");
    for (const message of [{ user_id: UUID_A }, JSON.stringify({ user_id: UUID_A })]) {
      expect(renamePropagationMessageFromRow({ msg_id: "5", read_ct: "2", enqueued_at: enqueuedAt, message })).toEqual({
        msgId: 5,
        readCt: 2,
        enqueuedAt,
        userId: UUID_A,
        payload: { user_id: UUID_A },
      });
    }
  });

  it("keeps the begun-delete gate's keys in the payload it re-sends", () => {
    const message = { user_id: UUID_A, deferred_since: "2026-10-17T12:00:00.000Z" };
    expect(renamePropagationMessageFromRow({ msg_id: 1, read_ct: 1, enqueued_at: null, message })).toMatchObject({
      userId: UUID_A,
      payload: message,
    });
  });

  it.each([
    ["null payload", null],
    ["malformed JSON", "{"],
    ["JSON primitive", "42"],
    ["no user_id", {}],
    ["a non-uuid user_id", { user_id: "not-a-uuid" }],
    ["a numeric user_id", { user_id: 7 }],
  ])("parses %s as malformed: an empty userId", (_label, message) => {
    expect(renamePropagationMessageFromRow({ msg_id: 1, read_ct: 1, enqueued_at: undefined, message }).userId).toBe("");
  });
});
