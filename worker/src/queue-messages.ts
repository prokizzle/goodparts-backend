import { isUuid } from "./util.ts";

export interface QueueMessageRow {
  msg_id: number | string;
  read_ct: number | string;
  enqueued_at: Date | null | undefined;
  message: unknown;
}

export interface PipelineMessage {
  msgId: number;
  readCt: number;
  entryId: string;
  userId: string;
  /** The job generation this message was enqueued for; null when it carries none. */
  generation: number | null;
  /** Queue insertion time for job telemetry. */
  enqueuedAt?: Date | null;
  /** Number of post_enrichment retries aborted by a moved content epoch. */
  epochAborts?: number;
  /** Number of entry_pipeline hand-offs made because sealing keys were unavailable (GOO-1139). */
  keyRetries?: number;
  /** Original payload, re-sent unchanged if deferred under a begun delete. */
  payload?: Record<string, unknown>;
}

export interface ResynthesisMessage {
  msgId: number;
  readCt: number;
  enqueuedAt?: Date | null;
  userId: string;
  partIds: string[];
  personIds: string[];
  epoch: number | null;
  epochAborts: number;
  poisonResends?: number;
  stepRetries?: number;
  payload?: Record<string, unknown>;
}

export interface SeedMessage {
  msgId: number;
  readCt: number;
  enqueuedAt?: Date | null;
  userId: string;
  firstPart: string | null;
  focus: string | null;
  /**
   * GOO-1137: the message is {user_id} and its hints sit in private.seed_prompt_requests (read and
   * deleted with the retire, seed-requests.ts). False for the old shape, which carries
   * first_part/focus itself; absent reads as false.
   */
  fromRequest?: boolean;
  payload?: Record<string, unknown>;
}

/**
 * A rename_propagation message (GOO-1031): `{user_id}` and nothing else, since queues hold no
 * content. The begun-delete gate's deferral adds its own keys, kept in `payload`. `userId` is ""
 * unless the payload's user_id is a uuid: the drain retires that as malformed.
 */
export interface RenamePropagationMessage {
  msgId: number;
  readCt: number;
  enqueuedAt?: Date | null;
  userId: string;
  payload?: Record<string, unknown>;
}

/**
 * pgmq's jsonb `message` may arrive parsed or raw as a string. The string form remains
 * for rows queued before `enqueue` stopped binding payloads as `$1::jsonb`, which stored a
 * JSON string. Malformed payloads become empty objects: throwing here would abort a whole
 * drain and leave a poison message in an endless-redelivery loop.
 */
function parsePgmqMessage(message: unknown): Record<string, unknown> {
  if (typeof message === "string") {
    try {
      const parsed = JSON.parse(message);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return (message ?? {}) as Record<string, unknown>;
}

/** A payload counter is accepted only when it is a positive integer. */
function toRetryCount(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/** Malformed UUID arrays cannot reach a database UUID cast; duplicate ids are collapsed. */
function uuidList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && isUuid(item)))];
}

export function pipelineMessageFromRow(row: QueueMessageRow): PipelineMessage {
  const raw = parsePgmqMessage(row.message);
  const payload = raw as {
    entry_id?: string;
    user_id?: string;
    generation?: number;
    epoch_aborts?: number;
    key_retries?: number;
  };
  return {
    msgId: Number(row.msg_id),
    readCt: Number(row.read_ct),
    enqueuedAt: row.enqueued_at ?? null,
    entryId: payload.entry_id ?? "",
    userId: payload.user_id ?? "",
    // Missing is distinct from generation zero, which is valid for a fresh job.
    generation: typeof payload.generation === "number" ? payload.generation : null,
    epochAborts: toRetryCount(payload.epoch_aborts),
    keyRetries: toRetryCount(payload.key_retries),
    payload: raw,
  };
}

export function resynthesisMessageFromRow(row: QueueMessageRow): ResynthesisMessage {
  const raw = parsePgmqMessage(row.message);
  const payload = raw as {
    user_id?: string;
    part_ids?: unknown;
    person_ids?: unknown;
    epoch?: unknown;
    epoch_aborts?: unknown;
    poison_resends?: unknown;
    step_retries?: unknown;
  };
  return {
    msgId: Number(row.msg_id),
    readCt: Number(row.read_ct),
    enqueuedAt: row.enqueued_at ?? null,
    userId: typeof payload.user_id === "string" ? payload.user_id : "",
    partIds: uuidList(payload.part_ids),
    personIds: uuidList(payload.person_ids),
    epoch: typeof payload.epoch === "number" && Number.isFinite(payload.epoch) ? payload.epoch : null,
    epochAborts: toRetryCount(payload.epoch_aborts),
    poisonResends: toRetryCount(payload.poison_resends),
    stepRetries: toRetryCount(payload.step_retries),
    payload: raw,
  };
}

export function seedMessageFromRow(row: QueueMessageRow): SeedMessage {
  const raw = parsePgmqMessage(row.message);
  const payload = raw as {
    user_id?: string;
    first_part?: string | null;
    focus?: string | null;
  };
  return {
    msgId: Number(row.msg_id),
    readCt: Number(row.read_ct),
    enqueuedAt: row.enqueued_at ?? null,
    userId: payload.user_id ?? "",
    firstPart: payload.first_part ?? null,
    focus: payload.focus ?? null,
    // Either hint key, even null, is the old shape; a request needs a uuid its row can be keyed on.
    fromRequest:
      typeof payload.user_id === "string" &&
      isUuid(payload.user_id) &&
      !Object.hasOwn(raw, "first_part") &&
      !Object.hasOwn(raw, "focus"),
    payload: raw,
  };
}

export function renamePropagationMessageFromRow(row: QueueMessageRow): RenamePropagationMessage {
  const raw = parsePgmqMessage(row.message);
  const userId = raw.user_id;
  return {
    msgId: Number(row.msg_id),
    readCt: Number(row.read_ct),
    enqueuedAt: row.enqueued_at ?? null,
    userId: typeof userId === "string" && isUuid(userId) ? userId : "",
    payload: raw,
  };
}
