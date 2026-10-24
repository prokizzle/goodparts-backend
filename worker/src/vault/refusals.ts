/**
 * Refusals the write routes pass on (decision 031, step 11).
 *
 * The write RPCs refuse with fixed codes (`raise exception 'trial_exhausted'`), and the app
 * acts on them. The vault's ported checks (letters.ts, import-entry.ts) refuse with the same
 * codes, before anything reaches PostgREST. Only a code on this list ever reaches a response:
 * an upstream message is compared against the list and never copied, so a message that quotes
 * content cannot leak. Anything else stays `upstream_rejected`.
 *
 * Each code keeps one status, chosen by what the client should do:
 *   422  the request is wrong (SQLSTATE 22xxx, 23514)
 *   403  the caller may not touch that row or do that (42501, 28000 account_claimed)
 *   404  the row does not exist for the caller (P0002)
 *   409  the account's state refuses it now (P0001, 40001, 28000 session_mismatch)
 */
import { VaultHttpError } from "./errors.ts";

const REFUSAL_STATUS = {
  // Submit and letters (submit_entry, submit_audio_entry, the letter wrappers).
  empty_transcript: 422,
  transcript_too_short: 422,
  empty_storage_path: 422,
  storage_path_not_owned: 403,
  subject_incomplete: 422,
  subject_kind_unknown: 422,
  subject_not_owned: 403,
  // assert_subject_owned's forms for a subject checked before any entry exists.
  subject_incomplete_no_entry: 422,
  subject_kind_unknown_no_entry: 422,
  subject_not_owned_no_entry: 403,
  trial_exhausted: 409,
  daily_quota_exceeded: 409,
  processing_withdrawn: 409,
  // GOO-1020: the collection_grant_gate switch is on and the account holds no live grant of its own.
  // The app keeps the take and retries, or asks for a fresh grant.
  collection_grant_missing: 409,
  account_claimed: 403,
  session_mismatch: 409,
  entry_deleted: 409,
  entry_deleting: 409,
  entry_conflict_unresolved: 409,
  entry_readmit_failed: 409,
  audio_entry_conflict_unresolved: 409,
  audio_entry_readmit_failed: 409,
  letter_kind_unknown: 422,
  letter_addressee_invalid: 422,
  letter_self_is_not_a_part: 422,
  letter_part_not_owned: 403,
  letter_person_not_owned: 403,
  // Visits (create_visit).
  invalid_visit_kind: 422,
  invalid_visit_prompt: 422,
  invalid_visit_times: 422,
  invalid_visit_stance: 422,
  invalid_visit_shape: 422,
  visit_field_too_long: 422,
  part_not_found: 404,
  edge_not_found: 404,
  // Prompts and relationships.
  invalid_prompt_status: 422,
  person_not_found: 404,
  // Name edits (GOO-1145 PR4c: rename, merge, undo, confirm, delete).
  empty_part_name: 422,
  invalid_part_name: 422,
  empty_person_name: 422,
  invalid_person_name: 422,
  cannot_merge_self: 409,
  cross_kind_merge: 409,
  merged_name_collision: 409,
  merge_not_found: 404,
  primary_part_missing: 409,
  undo_conflict: 409,
  part_suggestion_refused_for_connector: 403,
  suggestion_not_found: 404,
  suggestion_not_open: 409,
  suggestion_evidence_missing: 404,
  // A sealed write's row moved on before the RPC's lock; the route retries, then goes plaintext.
  stale_key_version: 409,
  stale_aliases: 409,
  stale_name: 409,
  stale_letter_addressee: 409,
  // The vault built a form the SQL does not accept, or parsed content differently (GOO-1121):
  // the route goes plaintext at once and reports it. A client never sees these.
  sealed_form_incomplete: 422,
  sealed_transcript_mismatch: 422,
  // Import (import_entries, parse_import_entry).
  import_refused_for_connector: 403,
  invalid_import_client_key: 422,
  invalid_import_kind: 422,
  import_limit_reached: 409,
  invalid_import_entries: 422,
  import_payload_too_large: 422,
  import_too_many_entries: 422,
  import_too_large: 422,
  invalid_import_entry: 422,
  import_entry_empty: 422,
  import_entry_too_long: 422,
  import_entry_too_short: 422,
  invalid_import_occurred_at: 422,
  // The guards every definer function carries.
  app_not_allowed: 403,
  connector_session_revoked: 403,
} as const;

export type RefusalCode = keyof typeof REFUSAL_STATUS;

const ENTRY_DETAIL = /^entry (0|[1-9][0-9]{0,5})$/;

export function isRefusalCode(value: unknown): value is RefusalCode {
  return typeof value === "string" && Object.hasOwn(REFUSAL_STATUS, value);
}

/** A refusal with its fixed status. `index` is the zero-based import entry it is about. */
export function refused(code: RefusalCode, index?: number): VaultHttpError {
  return new VaultHttpError(REFUSAL_STATUS[code], code, index === undefined ? undefined : `entry ${index}`);
}

/**
 * The refusal a PostgREST error body names, or null. `message` must equal a listed code
 * exactly; `details` survives only as `entry <n>`.
 */
export function refusalFromUpstream(body: unknown): VaultHttpError | null {
  if (typeof body !== "object" || body === null) return null;
  const { message, details } = body as { message?: unknown; details?: unknown };
  if (!isRefusalCode(message)) return null;
  const detail = typeof details === "string" && ENTRY_DETAIL.test(details) ? details : undefined;
  return new VaultHttpError(REFUSAL_STATUS[message], message, detail);
}
