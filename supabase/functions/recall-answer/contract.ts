// The pure halves of recall-answer (GOO-788): the request check, and the check on what the model
// wrote. No I/O here, so every rule is tested directly in index.test.ts.
//
// The contract values come from ./recall-contract.json, a generated copy of
// backend/supabase/manifests/recall-contract.json (scripts/generate-app-contracts.mjs). The app
// reads the same file, so the two sides cannot drift on the evidence cap, the question length,
// the provenance allowlist or the reply reasons.
import contract from './recall-contract.json' with { type: 'json' };

export type RecallKind = 'entry' | 'part' | 'person' | 'situation';

export interface RecallEvidenceClaim {
  id: string;
  kind: RecallKind;
}

export interface RecallRequest {
  question: string;
  evidence: RecallEvidenceClaim[];
}

/** Every reason this function replies with as HTTP 200 `{reason}`. */
export type RecallReplyReason =
  | 'thin'
  | 'withdrawn'
  | 'lookup_failed'
  | 'invalid_input'
  | 'rate_limited'
  | 'ungrounded';

export const RECALL_REPLY_REASONS: readonly RecallReplyReason[] = contract
  .replyReasons as RecallReplyReason[];
export const RECALL_PROVENANCE: readonly string[] = contract.provenance;
export const RECALL_MIN_ENTRY_EVIDENCE: number = contract.minEntryEvidence;
export const RECALL_MAX_EVIDENCE: number = contract.maxEvidence;
export const RECALL_MAX_QUESTION_LENGTH: number = contract.maxQuestionLength;

/** Longest answer text shown. A grounded answer is two to four sentences. */
export const RECALL_MAX_ANSWER_LENGTH = 1200;

const KINDS: ReadonlySet<string> = new Set(['entry', 'part', 'person', 'situation']);

/** A lowercase uuid, as Postgres returns them and the app stores them. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseClaim(value: unknown): RecallEvidenceClaim | null {
  if (!isRecord(value)) return null;
  const { id, kind } = value;
  if (typeof id !== 'string' || !UUID.test(id)) return null;
  if (typeof kind !== 'string' || !KINDS.has(kind)) return null;
  return { id, kind: kind as RecallKind };
}

/**
 * The request, or null when it breaks any rule: a trimmed question of 1 to maxQuestionLength
 * characters, and 1 to maxEvidence evidence items, each a lowercase uuid of a known kind, with no
 * duplicate id and at least minEntryEvidence entries.
 */
export function parseRecallRequest(body: unknown): RecallRequest | null {
  if (!isRecord(body)) return null;
  const { question, evidence } = body;
  if (typeof question !== 'string') return null;
  const trimmed = question.trim();
  if (trimmed.length === 0 || trimmed.length > RECALL_MAX_QUESTION_LENGTH) return null;
  if (!Array.isArray(evidence) || evidence.length === 0) return null;
  if (evidence.length > RECALL_MAX_EVIDENCE) return null;

  const claims = evidence.map(parseClaim);
  if (claims.some((claim) => claim === null)) return null;
  const valid = claims as RecallEvidenceClaim[];
  if (new Set(valid.map((claim) => claim.id)).size !== valid.length) return null;
  if (valid.filter((claim) => claim.kind === 'entry').length < RECALL_MIN_ENTRY_EVIDENCE) return null;
  return { question: trimmed, evidence: valid };
}

/**
 * A persons.kind as a recall kind: `situation` stays `situation`, and every other kind (person,
 * pet, place) is `person`, exactly as the app's buildRecallCandidates maps it.
 */
export function mentionRecallKind(kind: unknown): 'person' | 'situation' {
  const map = contract.mentionKindMap as Record<string, 'person' | 'situation'>;
  if (typeof kind === 'string' && kind !== '*' && Object.hasOwn(map, kind)) return map[kind];
  return map['*'];
}

/** Whether an entry's provenance (`source_kind ?? source`) may back an answer. */
export function isRecallProvenance(value: unknown): boolean {
  return typeof value === 'string' && RECALL_PROVENANCE.includes(value);
}

/**
 * Pull the first parseable balanced JSON object out of a raw model string, tolerating code fences
 * and trailing prose. Copied from suggest-part-names: an edge function never imports another's
 * module, so each deploys and rolls back alone (backend decision 010).
 */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/```json/gi, '').replace(/```/g, '').trim();
  let searchFrom = 0;
  for (;;) {
    const start = cleaned.indexOf('{', searchFrom);
    if (start === -1) return null;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < cleaned.length; i++) {
      const c = cleaned[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end === -1) return null;
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      if (isRecord(parsed)) return parsed;
      searchFrom = start + 1;
    } catch {
      searchFrom = start + 1;
    }
  }
}

const URL_PATTERN = /https?:\/\/|www\./i;
const EMAIL_PATTERN = /[^\s@]+@[^\s@]+\.[^\s@]+/;
/** A run of digits and phone punctuation; it counts as a phone number with seven digits or more. */
const DIGIT_RUN = /\+?\(?\d[\d\s().-]{5,}\d/g;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const PHONE_DIGITS = 7;

/** Whether the text carries a link, an email address or a phone-like number. */
export function carriesContact(text: string): boolean {
  if (URL_PATTERN.test(text) || EMAIL_PATTERN.test(text)) return true;
  for (const match of text.matchAll(DIGIT_RUN)) {
    const run = match[0].trim();
    if (ISO_DATE.test(run)) continue;
    if ((run.match(/\d/g) ?? []).length >= PHONE_DIGITS) return true;
  }
  return false;
}

/** Word splitting as the app's answer gate does it: letters, marks and digits stay in a word. */
const WORD_SEPARATOR = /[^\p{L}\p{M}\p{N}]+/u;
/** Endings a name's last word may carry and still be that name ("Little Ones"). */
const INFLECTIONS = ['s', 'es'];

function nameWords(text: string): string[] {
  return text.normalize('NFC').toLowerCase().split(WORD_SEPARATOR).filter((word) => word !== '');
}

function wordMatches(word: string, name: string, isLast: boolean): boolean {
  if (word === name) return true;
  return isLast && INFLECTIONS.some((ending) => word === `${name}${ending}`);
}

/**
 * Whether the text names one of `names` as whole words, in any letter case, with a plural `s`/`es`
 * on the name's last word. A possessive splits off at the apostrophe, so it matches too.
 */
export function namesAny(text: string, names: readonly string[]): boolean {
  const words = nameWords(text);
  return names.some((name) => {
    const needle = nameWords(name);
    if (needle.length === 0) return false;
    const last = needle.length - 1;
    for (let start = 0; start + needle.length <= words.length; start++) {
      if (needle.every((word, offset) => wordMatches(words[start + offset], word, offset === last))) return true;
    }
    return false;
  });
}

export type ComposedAnswerCheck =
  | { ok: true; text: string; citeIds: string[] }
  | { ok: false; reason: 'lookup_failed' | 'thin' | 'ungrounded' };

/**
 * The server's check on the model's answer. It fails closed, and a bad cite is never stripped:
 * the prose would still describe the record the cite pointed at.
 *
 *   - no JSON object, or one of the wrong shape: `lookup_failed` (nothing was answered; retryable);
 *   - empty text or no cites: `thin` (the model said the records do not answer the question; the
 *     app would otherwise read empty text as malformed, so the server maps it);
 *   - a cite outside the verified ids, no entry cite, text over RECALL_MAX_ANSWER_LENGTH, a
 *     link, email address or phone number in the text, or a withheld (EXILE) part's name:
 *     `ungrounded`. An entry summary the model reads can name an exile, so withholding the part
 *     record alone does not keep its name out of an answer.
 */
export function checkComposedAnswer(
  raw: string,
  verifiedIds: ReadonlySet<string>,
  entryIds: ReadonlySet<string>,
  withheldNames: readonly string[] = [],
): ComposedAnswerCheck {
  const obj = extractJsonObject(raw);
  if (obj === null) return { ok: false, reason: 'lookup_failed' };
  const { text, citeIds } = obj;
  if (typeof text !== 'string') return { ok: false, reason: 'lookup_failed' };
  if (!Array.isArray(citeIds) || !citeIds.every((id) => typeof id === 'string')) {
    return { ok: false, reason: 'lookup_failed' };
  }
  const trimmed = text.trim();
  const cites = [...new Set(citeIds as string[])];
  if (trimmed === '' || cites.length === 0) return { ok: false, reason: 'thin' };
  if (cites.some((id) => !verifiedIds.has(id))) return { ok: false, reason: 'ungrounded' };
  if (!cites.some((id) => entryIds.has(id))) return { ok: false, reason: 'ungrounded' };
  if (trimmed.length > RECALL_MAX_ANSWER_LENGTH) return { ok: false, reason: 'ungrounded' };
  if (carriesContact(trimmed)) return { ok: false, reason: 'ungrounded' };
  if (namesAny(trimmed, withheldNames)) return { ok: false, reason: 'ungrounded' };
  return { ok: true, text: trimmed, citeIds: cites };
}
