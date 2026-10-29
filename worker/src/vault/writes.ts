/**
 * The vault's write routes (decision 031, step 11). Not wired to any client: the app moves to
 * these in step 13.
 *
 *   POST /vault/v1/entries                        submit_entry / submit_letter_entry
 *   POST /vault/v1/entries/audio                  submit_audio_entry / submit_audio_letter_entry
 *   POST /vault/v1/visits                         create_visit
 *   POST /vault/v1/prompts/:id/resolve            resolve_prompt
 *   POST /vault/v1/persons/:id/relationship       update_person_relationship
 *   POST /vault/v1/imports                        import_entries
 *
 * Each route first runs, in TypeScript, the checks its RPC computes on plaintext (data map §4,
 * items 4, 5, 6, 10 and 13), with the RPC's own refusal codes, then calls the RPC with the
 * caller's JWT. Until the contract step the RPC still runs its own copy of every check. Once the
 * plaintext columns go, Postgres cannot run these checks, and the vault's copy is the only one.
 *
 * With the caller's keys (GOO-1121, step 11b), every route but the prompt resolve calls the RPC's
 * sealed form and sends, beside the plaintext SQL still writes until M3, the content sealed under
 * the row's key version: the transcript, a letter's addressee (opened from the roster and resealed
 * under `entries.letter_addressee_name`, with the plaintext echo the RPC compares), a Visit's label
 * and note, a relationship, and one transcript per imported entry with the parsed list the RPC
 * compares. Since goodparts-b7f (step 15, P4) there is no plaintext twin: keys off, or a form the
 * RPC refuses as stale twice or as a bug signal, is refused (sealed-call.ts). The one plaintext
 * twin still called is import_entries_sealed's own plaintext form, as a replay probe that writes
 * nothing (landedImport below).
 *
 * Content checks run before the RPC's state checks, so a request that is wrong on both counts
 * gets the content code (`empty_transcript` before `trial_exhausted`), where the RPC alone
 * would answer the other. A JSON null reaches the RPC's own code (`empty_transcript`,
 * `invalid_visit_prompt`, ...); only a value of the wrong JSON type is 400.
 *
 * A letter's addressee is checked only when the RPC would check it: not on a replay that
 * returns an existing entry, and not when that entry already carries a letter
 * (submit_letter_entry checks only a row written in its own transaction). Otherwise a retry
 * after a lost response would be refused once its part was deleted or renamed. It is read
 * afresh on every attempt, so a rename the first sealed attempt lost to is sent right on the
 * second (resolveAddressee below).
 */
import type { NameKeys } from "../sealing/name-keys.ts";
import type { FieldCodec } from "./codec.ts";
import { openRows } from "./codec.ts";
import { VaultHttpError } from "./errors.ts";
import { parseImportBatch } from "./import-entry.ts";
import { type AddresseeLookup, assertLetterAddressee, type LetterAddresseeInput } from "./letters.ts";
import type { VaultLog, VaultReport } from "./log.ts";
import { pgBtrim, pgCharLength, pgLeft, pgNullifBlank, pgWordCount } from "./pg-text.ts";
import type { PostgrestClient } from "./postgrest.ts";
import { PERSON_VERSION_SELECT, ROSTER_NAME_SELECT, TAKE_SELECT } from "./queries.ts";
import { refused } from "./refusals.ts";
import { bytea, requireKeys, sealedWrite } from "./sealed-call.ts";
import {
  type JsonObject,
  onlyKeys,
  optionalNumber,
  optionalString,
  optionalUuid,
  requiredNullableString,
  UUID,
} from "./write-bodies.ts";

/** The header `assert_expected_caller()` reads (apps/goodparts/src/supabase/expectedCaller.ts). */
export const EXPECTED_CALLER_HEADER = "x-goodparts-expected-uid";

/** submit_entry's word minimum (`regexp_matches(p_transcript, '\S+', 'g') < 5`). */
const MIN_TRANSCRIPT_WORDS = 5;
/** create_visit's caps: label, note and client key, in characters. */
const VISIT_CAPS = { label: 80, note: 2000, clientKey: 200 } as const;
/** update_person_relationship stores `nullif(btrim(left(p_relationship, 200)), '')`. */
const RELATIONSHIP_MAX_CHARS = 200;
const PROMPT_STATUSES = ["answered", "dismissed"] as const;

const LETTER_KEYS = ["letter_kind", "letter_part_id", "letter_person_id", "letter_name"] as const;
const SUBJECT_KEYS = ["subject_kind", "subject_id"] as const;
const SUBMIT_KEYS = ["transcript", "audio_duration", "prompt_id", "client_key", ...SUBJECT_KEYS, ...LETTER_KEYS];
const AUDIO_KEYS = ["storage_path", "audio_duration", "prompt_id", ...SUBJECT_KEYS, ...LETTER_KEYS];
const VISIT_KEYS = [
  "kind",
  "part_id",
  "prompt_id",
  "started_at",
  "completed_at",
  "stance",
  "label",
  "note",
  "client_key",
  "edge_id",
];

export interface WriteContext {
  readonly caller: { readonly sub: string; readonly token: string };
  readonly body: JsonObject;
  /** The uuid in the path, for the routes that take one; already validated and lowercased. */
  readonly id: string | null;
  readonly nowMs: number;
}

export type WriteAction = (ctx: WriteContext) => Promise<unknown>;

export interface WriteActions {
  readonly submit: WriteAction;
  readonly submitAudio: WriteAction;
  readonly createVisit: WriteAction;
  readonly resolvePrompt: WriteAction;
  readonly setPersonRelationship: WriteAction;
  readonly importEntries: WriteAction;
}

export interface WriteDeps {
  readonly postgrest: PostgrestClient;
  /** Opens the content a route returns. */
  readonly codec: FieldCodec;
  /** Opens a roster name the vault reseals as a letter's addressee. */
  readonly opener: FieldCodec;
  readonly loadKeys: (userId: string) => Promise<NameKeys>;
  readonly log: VaultLog;
  readonly report: VaultReport;
}

/** submit_entry's blank and five-word checks (data map §4 items 6 and 13), in its order. */
export function assertTranscript(transcript: string): void {
  if (pgBtrim(transcript) === "") throw refused("empty_transcript");
  if (pgWordCount(transcript) < MIN_TRANSCRIPT_WORDS) throw refused("transcript_too_short");
}

/** create_visit's text checks (data map §4 item 10): field caps, then the label's shape rule. */
export function assertVisitText(kind: string | null, label: string | null, note: string | null, clientKey: string | null): void {
  const trimmedLabel = pgNullifBlank(label);
  const trimmedNote = pgNullifBlank(note);
  const trimmedKey = pgNullifBlank(clientKey);
  if (
    (trimmedLabel !== null && pgCharLength(trimmedLabel) > VISIT_CAPS.label) ||
    (trimmedNote !== null && pgCharLength(trimmedNote) > VISIT_CAPS.note) ||
    (trimmedKey !== null && pgCharLength(trimmedKey) > VISIT_CAPS.clientKey)
  ) {
    throw refused("visit_field_too_long");
  }
  // A part Visit names its part, and a both-sides note its pair; neither takes a label.
  if ((kind === "part" || kind === "both_sides") && trimmedLabel !== null) throw refused("invalid_visit_shape");
}

/** The value update_person_relationship stores, or null to clear it. */
export function normalizeRelationship(value: string | null): string | null {
  return value === null ? null : pgNullifBlank(pgLeft(value, RELATIONSHIP_MAX_CHARS));
}

function letterInput(body: JsonObject): LetterAddresseeInput | null {
  if (body.letter_kind === undefined || body.letter_kind === null) {
    // Addressee fields without a kind would be dropped silently by the plain RPC.
    for (const key of LETTER_KEYS) if (body[key] !== undefined && body[key] !== null) throw refused("letter_kind_unknown");
    return null;
  }
  return {
    kind: body.letter_kind,
    partId: optionalUuid(body, "letter_part_id"),
    personId: optionalUuid(body, "letter_person_id"),
    name: optionalString(body, "letter_name"),
  };
}

function letterArgs(letter: LetterAddresseeInput): Record<string, unknown> {
  return {
    p_letter_kind: letter.kind,
    p_letter_part_id: letter.partId,
    p_letter_person_id: letter.personId,
    p_letter_name: letter.name,
  };
}

function subjectArgs(body: JsonObject): Record<string, unknown> {
  return { p_subject_kind: optionalString(body, "subject_kind"), p_subject_id: optionalUuid(body, "subject_id") };
}

function returnedUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new VaultHttpError(502, "upstream_rejected");
  return value;
}

export function createWriteActions(deps: WriteDeps): WriteActions {
  const { postgrest, codec, opener, loadKeys, log, report } = deps;
  const sealedDeps = { loadKeys, log, report };
  type Caller = WriteContext["caller"];
  const sealed = <T>(caller: Caller, form: (keys: NameKeys) => Promise<T>) => sealedWrite(sealedDeps, "write_sealed_refused", caller, form);

  function rpc(caller: Caller, fn: string, args: Record<string, unknown>): Promise<unknown> {
    return postgrest.rpc(caller.token, fn, args, { [EXPECTED_CALLER_HEADER]: caller.sub });
  }

  /** The stored name of one of the caller's rows, opened, or null when there is no such row. */
  async function storedName(caller: Caller, table: "parts" | "persons", id: string): Promise<string | null> {
    const params: Array<[string, string]> = [
      ["select", ROSTER_NAME_SELECT],
      ["id", `eq.${id}`],
      ["user_id", `eq.${caller.sub}`],
      ...(table === "persons" ? [["kind", "eq.person"] as [string, string]] : []),
      ["limit", "1"],
    ];
    const rows = await postgrest.select(caller.token, table, params);
    if (rows.length === 0) return null;
    const row = (await openRows(opener, { table, text: ["name"] }, caller.sub, rows[0])) as { name?: unknown };
    return typeof row.name === "string" ? row.name : null;
  }

  /** The column a take's key names: the client key of a text take, the audio path of an audio take. */
  type TakeKeyColumn = "client_submit_key" | "audio_object_key";
  type TakeRow = { readonly status?: unknown; readonly letter_kind?: unknown; readonly key_version?: unknown };

  /** The entry `column` names under `key` (trimmed as the RPC trims it), or null when there is none. */
  async function takeUnderKey(caller: Caller, column: TakeKeyColumn, key: string | null): Promise<TakeRow | null> {
    const trimmed = key === null ? "" : pgBtrim(key);
    if (trimmed === "") return null;
    const rows = await postgrest.select(caller.token, "entries", [
      ["select", TAKE_SELECT],
      ["user_id", `eq.${caller.sub}`],
      [column, `eq.${trimmed}`],
      ["limit", "1"],
    ]);
    return (rows[0] as TakeRow | undefined) ?? null;
  }

  /**
   * The key version a failed take keeps when the RPC admits it again (submit_entry and
   * submit_audio_entry both re-admit by their key, holding the row's version), else null for the
   * current one. Read on each sealed attempt: the row may have moved on since the last.
   */
  function failedVersionOf(row: TakeRow | null): number | null {
    if (row === null || row.status !== "failed") return null;
    return typeof row.key_version === "number" ? row.key_version : null;
  }

  async function failedTakeVersion(caller: Caller, column: TakeKeyColumn, key: string | null): Promise<number | null> {
    return failedVersionOf(await takeUnderKey(caller, column, key));
  }

  const ENTRY_TRANSCRIPT = { table: "entries", column: "transcript" } as const;
  const ENTRY_ADDRESSEE = { table: "entries", column: "letter_addressee_name" } as const;

  /**
   * Whether the RPC would skip the addressee check: `column` (the client key or the audio path,
   * trimmed as the RPC trims it) names an entry a replay returns untouched, or one that already
   * carries a letter. Only a failed entry with no letter is admitted again and checked, and never
   * under a connector's 'mcp:' client key: submit_entry returns that row untouched whatever its
   * status (20261010003000_kill_switches.sql).
   */
  function letterSettled(row: TakeRow | null, column: TakeKeyColumn, key: string | null): boolean {
    if (row === null) return false;
    if (column === "client_submit_key" && pgBtrim(key ?? "").startsWith("mcp:")) return true;
    return row.letter_kind !== null || row.status !== "failed";
  }

  function lookupFor(caller: Caller): AddresseeLookup {
    return {
      partName: (id) => storedName(caller, "parts", id),
      personName: (id) => storedName(caller, "persons", id),
    };
  }

  /**
   * What a letter's sealed form needs from the take under its key, in one read: the addressee the
   * RPC will snapshot, or null for a self letter and for a replay the RPC returns before it looks
   * (then nothing is sealed for it either), and the version a failed take keeps. Called inside each
   * sealed attempt, never once before them: a roster rename between the vault's read and the RPC's
   * lock is the stale_letter_addressee race sealed-call.ts retries, and a retry that resent the old
   * name would only be refused again.
   */
  async function resolveLetter(caller: Caller, column: TakeKeyColumn, key: string | null, letter: LetterAddresseeInput) {
    const row = await takeUnderKey(caller, column, key);
    const addressee = letterSettled(row, column, key) ? null : await assertLetterAddressee(letter, lookupFor(caller));
    return { addressee, version: failedVersionOf(row) };
  }

  const submit: WriteAction = async ({ caller, body }) => {
    onlyKeys(body, SUBMIT_KEYS);
    // submit_entry reads a null transcript as blank: `coalesce(btrim(p_transcript), '')`.
    const transcript = optionalString(body, "transcript") ?? "";
    const args = {
      p_transcript: transcript,
      p_audio_duration: optionalNumber(body, "audio_duration"),
      p_prompt_id: optionalUuid(body, "prompt_id"),
      p_client_key: optionalString(body, "client_key"),
      ...subjectArgs(body),
    };
    const letter = letterInput(body);
    assertTranscript(transcript);
    // The RPC trims the transcript; the sealed copy is of what it stores.
    const stored = pgBtrim(transcript);
    if (letter === null) {
      return sealed(caller, async (keys) => {
        const vk = requireKeys(keys, await failedTakeVersion(caller, "client_submit_key", args.p_client_key));
        const id = await rpc(caller, "submit_entry_sealed", {
          ...args,
          p_key_version: vk.version,
          p_transcript_enc: bytea(vk.sealText(ENTRY_TRANSCRIPT, stored)),
        });
        return { id: returnedUuid(id) };
      });
    }
    const letterPlainArgs = { ...args, ...letterArgs(letter) };
    const key = args.p_client_key;
    return sealed(caller, async (keys) => {
      const { addressee, version } = await resolveLetter(caller, "client_submit_key", key, letter);
      const vk = requireKeys(keys, version);
      const id = await rpc(caller, "submit_letter_entry_sealed", {
        ...letterPlainArgs,
        p_key_version: vk.version,
        p_transcript_enc: bytea(vk.sealText(ENTRY_TRANSCRIPT, stored)),
        p_letter_addressee_name_enc: bytea(vk.sealText(ENTRY_ADDRESSEE, addressee)),
        p_letter_addressee_name: addressee,
      });
      return { id: returnedUuid(id) };
    });
  };

  const submitAudio: WriteAction = async ({ caller, body }) => {
    onlyKeys(body, AUDIO_KEYS);
    const args = {
      p_storage_path: optionalString(body, "storage_path"),
      p_audio_duration: optionalNumber(body, "audio_duration"),
      p_prompt_id: optionalUuid(body, "prompt_id"),
      ...subjectArgs(body),
    };
    const letter = letterInput(body);
    if (letter === null) return { id: returnedUuid(await rpc(caller, "submit_audio_entry", args)) };
    const letterPlainArgs = { ...args, ...letterArgs(letter) };
    const path = args.p_storage_path;
    return sealed(caller, async (keys) => {
      // A new row takes the current version. A failed take under the same path is admitted again
      // and keeps its own (submit_audio_entry), as an older sealer may have left a field under it.
      const { addressee, version } = await resolveLetter(caller, "audio_object_key", path, letter);
      const vk = requireKeys(keys, version);
      const id = await rpc(caller, "submit_audio_letter_entry_sealed", {
        ...letterPlainArgs,
        p_key_version: vk.version,
        p_letter_addressee_name_enc: bytea(vk.sealText(ENTRY_ADDRESSEE, addressee)),
        p_letter_addressee_name: addressee,
      });
      return { id: returnedUuid(id) };
    });
  };

  const createVisit: WriteAction = async ({ caller, body }) => {
    onlyKeys(body, VISIT_KEYS);
    const kind = optionalString(body, "kind");
    const label = optionalString(body, "label");
    const note = optionalString(body, "note");
    const clientKey = optionalString(body, "client_key");
    const args = {
      p_kind: kind,
      p_part_id: optionalUuid(body, "part_id"),
      p_prompt_id: optionalString(body, "prompt_id"),
      p_started_at: optionalString(body, "started_at"),
      p_completed_at: optionalString(body, "completed_at"),
      p_stance: optionalString(body, "stance"),
      p_label: label,
      p_note: note,
      p_client_key: clientKey,
      p_edge_id: optionalUuid(body, "edge_id"),
    };
    assertVisitText(kind, label, note, clientKey);
    // The RPC stores nullif(btrim(x), ''); a sealed copy goes exactly where it stores a value.
    const storedLabel = label === null ? null : pgNullifBlank(label);
    const storedNote = note === null ? null : pgNullifBlank(note);
    return sealed(caller, async (keys) => {
      const vk = requireKeys(keys);
      const id = await rpc(caller, "create_visit_sealed", {
        ...args,
        p_key_version: vk.version,
        p_label_enc: bytea(vk.sealText({ table: "part_visits", column: "label" }, storedLabel)),
        p_note_enc: bytea(vk.sealText({ table: "part_visits", column: "note" }, storedNote)),
      });
      return { id: returnedUuid(id) };
    });
  };

  const resolvePrompt: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["status"]);
    const status = optionalString(body, "status");
    if (status === null || !(PROMPT_STATUSES as readonly string[]).includes(status)) throw refused("invalid_prompt_status");
    const updated = await rpc(caller, "resolve_prompt", { p_prompt_id: id, p_status: status });
    if (updated !== 0 && updated !== 1) throw new VaultHttpError(502, "upstream_rejected");
    return { updated };
  };

  const setPersonRelationship: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["relationship"]);
    const relationship = normalizeRelationship(requiredNullableString(body, "relationship"));
    const plainArgs = { p_person_id: id, p_relationship: relationship };
    const answer = async (rows: unknown) => {
      if (!Array.isArray(rows) || rows.length !== 1) throw new VaultHttpError(502, "upstream_rejected");
      return { person: await openRows(codec, { table: "persons", text: ["relationship"] }, caller.sub, rows[0]) };
    };
    return sealed(caller, async (keys) => {
      // The person's own version; a person the caller cannot read is refused as the RPC would.
      const found = await postgrest.select(caller.token, "persons", [
        ["select", PERSON_VERSION_SELECT],
        ["id", `eq.${id}`],
        ["user_id", `eq.${caller.sub}`],
        ["limit", "1"],
      ]);
      const row = found[0] as { key_version?: unknown } | undefined;
      if (row === undefined) throw refused("person_not_found");
      const vk = requireKeys(keys, typeof row.key_version === "number" ? row.key_version : null);
      return answer(
        await rpc(caller, "update_person_relationship_sealed", {
          ...plainArgs,
          p_key_version: vk.version,
          p_relationship_enc: bytea(vk.sealText({ table: "persons", column: "relationship" }, relationship)),
        }),
      );
    });
  };

  /**
   * The batch a landed import's client key already names, or null. import_entries_sealed answers a
   * known key with its batch before it checks the kind or the entries (20261018002500_sealed_import_
   * entries.sql, as import_entries did), so a retry need not resend its payload. entry_imports is
   * closed to client reads, so the RPC itself is asked in its plaintext form (a null key version
   * and no sealed transcripts, which private.sealed_form admits), with a null kind and no entries:
   * it returns the batch, or refuses the kind before it writes anything. Any refusal it meets
   * earlier is the caller's. The twin import_entries is not called: M1 revokes it.
   */
  async function landedImport(caller: WriteContext["caller"], clientKey: unknown): Promise<string | null> {
    try {
      return returnedUuid(
        await rpc(caller, "import_entries_sealed", {
          p_source_kind: null,
          p_entries: null,
          p_client_key: clientKey,
          p_key_version: null,
          p_transcripts_enc: null,
          p_transcripts: null,
        }),
      );
    } catch (err) {
      if (err instanceof VaultHttpError && err.code === "invalid_import_kind") return null;
      throw err;
    }
  }

  const importEntries: WriteAction = async ({ caller, body, nowMs }) => {
    onlyKeys(body, ["source_kind", "entries", "client_key"]);
    // Raw: the port refuses each wrong type or null with import_entries' own code.
    const sourceKind = body.source_kind ?? null;
    const entries = body.entries ?? null;
    const clientKey = body.client_key ?? null;
    let parsed: ReturnType<typeof parseImportBatch>;
    try {
      parsed = parseImportBatch(sourceKind, entries, clientKey, nowMs);
    } catch (err) {
      // The key is checked before the replay lookup, so a refused key is never a replay.
      if (!(err instanceof VaultHttpError) || err.code === "invalid_import_client_key") throw err;
      const landed = await landedImport(caller, clientKey);
      if (landed !== null) return { batch_id: landed };
      throw err;
    }
    const plainArgs = { p_source_kind: sourceKind, p_entries: entries, p_client_key: clientKey };
    // New rows: the current version. The parsed list goes with the sealed copies for the RPC's check;
    // a mismatch is a drift between import-entry.ts and parse_import_entry, reported as a bug signal.
    return sealed(caller, async (keys) => {
      const vk = requireKeys(keys);
      const transcripts = parsed.map((p) => p.transcript);
      const batchId = await rpc(caller, "import_entries_sealed", {
        ...plainArgs,
        p_key_version: vk.version,
        p_transcripts_enc: transcripts.map((t) => bytea(vk.sealText({ table: "entries", column: "transcript" }, t))),
        p_transcripts: transcripts,
      });
      return { batch_id: returnedUuid(batchId) };
    });
  };

  return { submit, submitAudio, createVisit, resolvePrompt, setPersonRelationship, importEntries };
}
