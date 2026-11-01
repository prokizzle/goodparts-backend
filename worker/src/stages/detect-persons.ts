import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { detectCrisisSignal } from "../crisisSignal.ts";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import {
  type EchoSource,
  loadPartEchoSources,
  loadPromptEchoes,
  NO_PROMPT_ECHOES,
  type PromptEchoes,
  writtenNameFor,
} from "../names/echo.ts";
import type { RosterPerson } from "../names/reconcile-person/decide.ts";
import { reconcileApply } from "../names/reconcile-person/apply.ts";
import { type PersonReconcileMode, personReconcileMode } from "../names/reconcile-person/mode.ts";
import { echoSourcesOf, loadPersonRoster } from "../names/reconcile-person/roster.ts";
import { reconcileShadow } from "../names/reconcile-person/shadow.ts";
import type { ReconcileArgs } from "../names/reconcile-person/v1.ts";
import { isTainted } from "../sealing/taint.ts";
import { loadNameKeys, type NameKeys } from "../sealing/name-keys.ts";
import { sealPendingPrompts } from "../sealing/seal-pending-prompts.ts";
import { openRows } from "../sealing/open-rows.ts";
import { type OpenerDeps, SealingKeysUnavailableError } from "../sealing/opener.ts";
import { loadPartCanonicals } from "./detect-duplicates.ts";
import { writeUnderEntryOwner } from "./entry-owner-lock.ts";
import { clampConfidence } from "../util.ts";
import { RELATIONSHIP_GUARD_SOURCE, type Stage } from "./types.ts";

export type { ReconcileArgs } from "../names/reconcile-person/v1.ts";

/**
 * Completion budget for the detection call. Was 1024, sized for the JSON roster alone.
 *
 * `config.models.analyze` was a REASONING model on the retired gateway route (GOO-887), where
 * suppression was a request a provider might not honor (the 2026-09-23 incident), so this
 * covers reasoning + content or the stage dies before it writes a byte. Measured on entry 50b634f4: a 1024 budget came back
 * having spent 1115 tokens reasoning, 2048 spent 2117 — both cut off mid-thought, both
 * terminal for the entry. The analyze stage, on this same model and a comparable prompt,
 * settled at 4031 reasoning tokens once given room, so 4096 is the first value with evidence
 * behind it, and it matches analyze.ts deliberately.
 *
 * max_tokens is a CEILING, not a spend: when suppression does land, reasoning is 0 and the
 * JSON stops where it always did, billed the same. The old 1024 bought nothing and cost the
 * entry. Exported so detect-persons-budget.test.ts can hold the floor.
 */
export const DETECT_PERSONS_MAX_TOKENS = 4096;

/** The kinds a detected subject can be classified as (GOO-328; 'situation'
 *  since GOO-461). Unknown/missing values fall back to 'person' in
 *  parsePersonDetection. */
export type MentionKind = "person" | "pet" | "place" | "situation";
const MENTION_KINDS = new Set<string>(["person", "pet", "place", "situation"]);

export interface DetectedPerson {
  name: string;
  relationship: string;
  /** person | pet | place | situation — what kind of subject this mention is (GOO-328). */
  kind: MentionKind;
  /** How the speaker feels toward this person in this entry: -1 (tense) .. 1 (warm),
   *  null when it can't be inferred (GOO-331). */
  valence: number | null;
  /** 0..1 — how sure the model is about `kind`; parsed via clampConfidence, so a
   *  missing/invalid value reads 0 and can never clear the retype gate (GOO-329). */
  kindConfidence: number;
  /** 0..1 — how sure the model is about `relationship`; same fail-safe (GOO-329). */
  relationshipConfidence: number;
  context: string;
  triggeredParts: string[];
}

export const DETECT_PERSONS_SYSTEM = `You analyze a journal entry for mentions of specific, identifiable subjects: people
(by name, role, or relationship), pets, named/specific places, and recurring situations (a repeated
context the speaker returns to, like "the standup", "Sunday dinner at mom's", "the commute"). For each subject identify:
- The user's IFS parts are inner voices, not people in their life. Never add a detected part, part name, or inner voice to this subjects list. The DETECTED PARTS roster is context for the triggeredParts field only. Include a real person with the same name only when the entry clearly refers to that external person.
- name: their name or label (e.g., "Mom", "my boss Sarah", "therapist", "Rex", "the lake house", "the standup")
- kind: one of "person", "pet", "place", or "situation".
- kindConfidence: 0..1 — how certain you are of kind. Report high (>= 0.8) ONLY on an explicit
  cue in THIS entry (an animal word, a location phrase, a human relationship). A bare name with
  no cue defaults to kind "person" with a MODEST kindConfidence (about 0.3) — never 1.0 without evidence.
  Situations are held to a HIGHER bar: report kind "situation" ONLY on an explicit recurring-context
  cue in THIS entry ("again", "every week", "the usual", a named recurring event) — a one-off event
  is not a situation — and report kindConfidence >= 0.85 only when that recurring cue is unmistakable.
- relationship: for a person, their relationship to the speaker (parent, boss, partner, friend, therapist, coworker, etc.). Use "" for pets, places, and situations.
- relationshipConfidence: 0..1 — how certain you are of relationship. High (>= 0.8) only when the
  relationship is explicit in the text; 0 when relationship is "".
- valence: how the speaker feels toward this subject in THIS entry, from -1 (tense, hurt, dreaded) to 1 (warm, safe, loved), 0 for neutral or mixed. Use null if there isn't enough to tell. (A beloved dog is positive; a dreaded office is negative.)
- context: brief description of how they were mentioned
- triggeredParts: which IFS parts from the provided list seem to activate around this subject (may be empty)

When a list of KNOWN SUBJECTS is provided, reuse an existing subject's EXACT name only when this
entry clearly identifies that same one: by that name or a short form of it, or by a reference
that could only be them. A subject the entry gives a different name, or whose relationship
differs from a known one's (a new boss after a job change, a second sister), is a NEW subject: a
shared relationship word does not make two subjects the same. Reuse: the entry says "my mother
called" and "Mom" is known. Keep separate: the entry mentions "my new manager, Priya" and only
"my boss Sarah" is known. When you do reuse, return the known name exactly as listed: "Dana"
with "my sister Dana" known returns "my sister Dana", not "Dana".
A FORMER SPELLINGS list may follow, as "old => current". If the entry uses one of those
old spellings, return the CURRENT name on the right, never the old one and never the
arrow line itself. Those are the same subject renamed, not a second one.
Be conservative: only include a subject that is specific and identifiable. If the entry
mentions no specific person, pet, place, or situation, return { "persons": [] }.
Return ONLY valid JSON of this shape:
{ "persons": [{ "name": "string", "kind": "person"|"pet"|"place"|"situation", "kindConfidence": number, "relationship": "string", "relationshipConfidence": number, "valence": number|null, "context": "string", "triggeredParts": ["string"] }] }`;

/**
 * Reuse on a clear identification only (GOO-931). It said "reuse the exact name when referring to
 * the same one", and with the system prompt's only example a fold ("my mother" is "Mom"), the
 * model filed a stepmom under Mom and a father-in-law under Dad.
 */
const KNOWN_SUBJECTS_HEADER =
  "KNOWN SUBJECTS (reuse a name only when this entry clearly means that one, and then return it exactly as listed; a subject named or related differently is a new one):";

/** Build the detect-persons user message, seeding known subjects (dupe prevention).
 *  The seed list spans all kinds (people, pets, places, situations), so it's labelled
 *  "subjects" to match the broadened detector rather than "people" (GOO-328). */
export function buildDetectUser(
  text: string,
  detectedParts: string,
  knownSubjects: string[],
  formerSpellings: string[] = [],
): string {
  // Former spellings go on their OWN line rather than inside the subject name (GOO-346).
  //
  // The first attempt rendered them as "Sarah (also: Sara)" in the subject list, which put
  // the user message in direct conflict with the system prompt's "reuse an existing
  // subject's EXACT name" — read literally, the exact name IS the whole rendered string. A
  // model that complied would return "Sarah (also: Sara)", which canonicalizes to something
  // no row holds and mints a duplicate. The reconcile redirect cannot rescue that, because
  // the canonical is novel rather than a known former spelling.
  //
  // Keeping the subject list as clean names removes the ambiguity instead of instructing
  // around it, which is the sturdier fix when the two instructions live in different
  // messages and the system prompt normally wins.
  const known = knownSubjects.length > 0
    ? `${KNOWN_SUBJECTS_HEADER} ${knownSubjects.join(", ")}\n\n`
    : "";
  const former = formerSpellings.length > 0
    ? `FORMER SPELLINGS (same subject, renamed — return the CURRENT name on the right): ` +
      `${formerSpellings.join("; ")}\n\n`
    : "";
  return `DETECTED PARTS: ${detectedParts}\n\n${known}${former}JOURNAL ENTRY:\n"""\n${text}\n"""`;
}

// Allowlist the kind, trimming/lowercasing first so a valid-but-restyled label
// ("Pet", " place ") isn't silently downgraded; anything missing/unknown still
// degrades to 'person' so this core entry stage never throws on an off-menu
// label (GOO-328).
function normalizeKind(raw: unknown): MentionKind {
  const k = String(raw ?? "").trim().toLowerCase();
  return MENTION_KINDS.has(k) ? (k as MentionKind) : "person";
}

export function parsePersonDetection(raw: string): { persons: DetectedPerson[] } {
  const obj = extractJsonObject(raw) as Record<string, unknown>;
  const rawPersons = Array.isArray(obj.persons) ? (obj.persons as Record<string, unknown>[]) : [];

  const persons: DetectedPerson[] = rawPersons
    .map((p) => ({
      name: String(p.name ?? "").trim(),
      relationship: String(p.relationship ?? "").trim(),
      kind: normalizeKind(p.kind),
      // Reject non-finite (NaN/Infinity) and clamp into [-1, 1]; null when absent.
      valence:
        typeof p.valence === "number" && Number.isFinite(p.valence)
          ? Math.max(-1, Math.min(1, p.valence))
          : null,
      kindConfidence: clampConfidence(p.kindConfidence),
      relationshipConfidence: clampConfidence(p.relationshipConfidence),
      context: String(p.context ?? "").trim(),
      triggeredParts: Array.isArray(p.triggeredParts)
        ? (p.triggeredParts as unknown[]).map(String).filter((s) => s.length > 0)
        : [],
    }))
    .filter((p) => p.name.length > 0);

  return { persons };
}

/** Pure mapping from a parsed detection to reconcile_person's params — the unit-
 *  testable seam in front of the RPC call (the merge semantics themselves are
 *  pgTAP-tested on the SQL side, GOO-329).
 *
 *  `sources` is the roster the model's name is checked against for an echo (GOO-1139): plainName
 *  is what a plaintext column may take for it. Null when the echoed row stores no name, so no
 *  plaintext may be written for the mention at all. The triggered parts name parts, from the
 *  DETECTED PARTS list analyze opened, so `foreign` (the parts) is their roster and `sources`
 *  theirs: plainTriggeredParts keeps what a plaintext column may take (GOO-1146). */
export function reconcileArgs(
  userId: string,
  entryId: string,
  p: DetectedPerson,
  sources: readonly EchoSource[] = [],
  foreign: readonly EchoSource[] = [],
): ReconcileArgs | null {
  const name = p.name.trim();
  const plainName = writtenNameFor("detect_persons", name, sources, foreign);
  if (plainName === null) return null;
  return {
    userId,
    entryId,
    name,
    plainName,
    kind: p.kind,
    relationship: p.relationship.length > 0 ? p.relationship : null,
    valence: p.valence,
    kindConfidence: p.kindConfidence,
    relationshipConfidence: p.relationshipConfidence,
    context: p.context.length > 0 ? p.context : null,
    triggeredParts: p.triggeredParts,
    plainTriggeredParts: p.triggeredParts.flatMap((part) => writtenNameFor("detect_persons", part, foreign, sources) ?? []),
  };
}

const ENTRY_PERSON_CONTEXT = { table: "entry_persons", column: "context" } as const;

/**
 * A mention whose run's prompt could have shown what the plaintext does not hold (GOO-1155;
 * Nick, 2026-10-20, C1). The relationship is withheld: it is filled only when the person has none,
 * and it decides retypes and merges on the plaintext, so a sealed-only one could not take part.
 * The context is written sealed-only, under the owner's keys loaded before the lock; with none,
 * it is not written.
 */
export function taintedArgs(a: ReconcileArgs, keys: NameKeys): ReconcileArgs {
  const enc = a.context === null ? null : keys.sealText(ENTRY_PERSON_CONTEXT, a.context);
  if (enc === null || keys.version === null) return { ...a, relationship: null, context: null };
  return { ...a, relationship: null, contextSealedOnly: { enc, keyVersion: keys.version } };
}

/**
 * The relationship confidence at which a subject sharing a part's name is kept (GOO-976).
 *
 * The prompt's own exemption (line 52 of DETECT_PERSONS_SYSTEM): "Include a real person with
 * the same name only when the entry clearly refers to that external person." An explicit
 * relationship is that evidence, and 0.8 is the bar the prompt sets for "explicit in the text".
 */
export const PART_NAME_EXEMPTION_CONFIDENCE = 0.8;

/**
 * Canonical keys for part names, computed as parts.canonical_name is (role suffix stripped):
 * canonicalizeName, the port of canonicalize_part_name, since the keys meet canonicals computed
 * over opened names in memory (GOO-1129), not the column.
 */
export function partNameKeys(names: Iterable<string>): Set<string> {
  return new Set([...names].map(canonicalizeName).filter((k) => k.length > 0));
}

function isExplicitExternalPerson(p: DetectedPerson): boolean {
  return p.relationship.length > 0 && p.relationshipConfidence >= PART_NAME_EXEMPTION_CONFIDENCE;
}

/**
 * Drop every subject whose canonical name is a part's, before reconcile_person (GOO-976).
 *
 * Until this, only a prompt line (#831) kept the DETECTED PARTS roster out of the subjects, and
 * the model copied parts into `persons` anyway; KNOWN SUBJECTS then re-offered those rows with
 * "reuse the exact name", so each bad row recreated itself.
 *
 * Every kind is filtered, deliberately: a part name is not a pet, a place or a situation either,
 * and one of the measured collisions was filed as a situation. The only exemption is the
 * prompt's own (an explicit relationship, see PART_NAME_EXEMPTION_CONFIDENCE). A person the user
 * confirmed never reaches this filter as a part: the caller leaves their name out of `partKeys`
 * (see confirmedPersonKeys).
 *
 * `partKeys` holds CURRENT part names and this entry's analysed parts, never `name_aliases`: a
 * part renamed away from "Dad" keeps "Dad" as an alias, and matching aliases would drop the
 * user's real father from every entry from then on.
 */
export function dropPartNamedSubjects(
  persons: DetectedPerson[],
  partKeys: ReadonlySet<string>,
): { kept: DetectedPerson[]; dropped: number } {
  if (partKeys.size === 0) return { kept: persons, dropped: 0 };
  const kept = persons.filter((p) => !partKeys.has(canonicalizeName(p.name)) || isExplicitExternalPerson(p));
  return { kept, dropped: persons.length - kept.length };
}

/**
 * The owner's current part names, read on the write transaction (GOO-976), as canonicals of the
 * opened names (GOO-1129): the stored canonical_name is name data step 15 drops.
 *
 * Keyed on `owner`, the uid writeUnderEntryOwner re-read under the account lock, not on
 * `ctx.userId`: an anonymous claim re-owns the parts along with the entry, so a read under the
 * old uid finds none and the guard would let every part through.
 */
async function currentPartKeys(tx: any, owner: string, openerDeps: OpenerDeps): Promise<string[]> {
  return (await loadPartCanonicals(tx, owner, openerDeps)).map((p) => p.canonical_name);
}

/**
 * Which of `keys` name a person the user has confirmed as real (GOO-976 review), from the
 * roster read under the lock: canonicals of opened names (GOO-1129).
 *
 * `relationship_set_by = 'user'` is set only when the user gives the person a relationship
 * themselves, so it is the user's own word that this is a person. Such a person is never dropped
 * as a part, whatever this entry's relationshipConfidence: an entry that just says "Juniper" does
 * not state who Juniper is, and dropping it would stop the confirmed person collecting mentions.
 * A model-set relationship proves nothing here; a part filed as a person is the bug itself.
 */
function confirmedPersonKeys(roster: readonly RosterPerson[], keys: ReadonlySet<string>): string[] {
  return roster.filter((p) => p.relationshipSetBy === "user" && keys.has(p.canonical)).map((p) => p.canonical);
}

/** The part names the guard drops on: every part key, minus persons the user confirmed. */
async function guardedPartKeys(
  tx: any,
  owner: string,
  analysed: readonly string[],
  roster: readonly RosterPerson[],
  openerDeps: OpenerDeps,
): Promise<Set<string>> {
  const keys = new Set([...analysed, ...(await currentPartKeys(tx, owner, openerDeps))]);
  const confirmed = new Set(confirmedPersonKeys(roster, keys));
  return new Set([...keys].filter((k) => !confirmed.has(k)));
}

/**
 * Each mention through reconcile_person, on the caller's transaction (decision 031 step 10,
 * GOO-1031 PR2). `mode` is PERSON_RECONCILE_MODE: in shadow, v1 reconcile_person writes and
 * decide() is compared beside it; in apply, decide()'s decision is written by
 * reconcile_person_sealed (names/reconcile-person). `roster` is the owner's persons read under the
 * lock and opened with `keys` (the owner's, loaded before the lock); each write refreshes it.
 *
 * On the caller's transaction, not the pool, so every person in one detection lands under one
 * account lock and one answer from the generation fence. Issued loose they straddled both.
 */
export async function upsertPersons(
  tx: any,
  userId: string,
  entryId: string,
  persons: DetectedPerson[],
  roster: readonly RosterPerson[],
  keys: NameKeys,
  mode: PersonReconcileMode,
  partEchoes: readonly EchoSource[] = [],
  promptPersons: readonly EchoSource[] = [],
): Promise<void> {
  let current: readonly RosterPerson[] = roster;
  for (const p of persons) {
    // plainName from the roster as it stands at this mention, once, so v1, the sealed call and
    // shadow's comparison all see the same args (GOO-1139).
    // The parts count too: the prompt shows the parts roster, and a part's opened name can come
    // back filed as a person. That mention names no person, so it is skipped below.
    // The persons as they stand at this mention, then the prompt snapshot (echo.ts): a person the
    // model was shown and that is gone by now still explains its echo. The roster the decision
    // reads stays `current`.
    const args = reconcileArgs(userId, entryId, p, [...echoSourcesOf(current), ...promptPersons], partEchoes);
    // No plaintext to write: an echo of a part's opened name, or of a row storing no name
    // (persons.name is not null, so that half guards the type).
    if (args === null) continue;
    const a = isTainted() ? taintedArgs(args, keys) : args;
    // Skip non-canonicalizable names (matches the Firestore backend); reconcile_person would no-op.
    if (!canonicalizeName(a.name)) continue;
    current =
      mode === "apply" ? await reconcileApply(tx, a, current, keys) : await reconcileShadow(tx, a, current, keys.openerDeps);
  }
  // The guard prompt either call may have raised, sealed before this transaction commits
  // (goodparts-fkq): the vault reads its text_enc alone, and the app reloads on the insert.
  await sealPendingPrompts(tx, userId, keys, { source: RELATIONSHIP_GUARD_SOURCE });
}

/**
 * The detection's whole write, under the lock writeUnderEntryOwner holds: the owner's persons
 * (the decision's roster and the guard's confirmed names), the part-name guard, then the
 * mentions. Exported for the integration tests.
 */
export async function writeDetectedPersons(
  tx: any,
  owner: string,
  entryId: string,
  persons: DetectedPerson[],
  analysedPartKeys: readonly string[],
  keys: NameKeys,
  mode: PersonReconcileMode,
  prompt: PromptEchoes = NO_PROMPT_ECHOES,
): Promise<void> {
  const roster = await loadPersonRoster(tx, owner, keys.openerDeps);
  const partKeys = await guardedPartKeys(tx, owner, analysedPartKeys, roster, keys.openerDeps);
  const { kept, dropped } = dropPartNamedSubjects(persons, partKeys);
  if (dropped > 0) {
    // A count only: subject names are journal content.
    console.log(`detect-persons dropped ${dropped} part-named subject(s)`, entryId);
  }
  // Every part, opened beside stored, for the echo check (GOO-1139), then the prompt snapshot's
  // parts (echo.ts); preloaded keys, no call out.
  const partEchoes =
    kept.length === 0 ? [] : [...(await loadPartEchoSources(tx, owner, keys.openerDeps)), ...prompt.parts];
  await upsertPersons(tx, owner, entryId, kept, roster, keys, mode, partEchoes, prompt.persons);
}

const KNOWN_PERSON_FIELDS = {
  name: { table: "persons", column: "name" },
  name_aliases: { table: "persons", column: "name_aliases" },
} as const;

/** How many persons KNOWN SUBJECTS seeds the model with. */
export const KNOWN_PERSONS_CAP = 40;

/**
 * The 40 persons the model is seeded with, names and former spellings opened (decision 031 step
 * 9b, GOO-1120). The part-name exclusion matches canonicals of the opened person and part names
 * in memory (GOO-1129), so every person is read and the exclusion runs before the cap, as the SQL
 * ran it before its `limit 40`. A person whose name reads as nothing (a sealed value that does
 * not open, with no plaintext) is left out after the cap, as a null name never reached the prompt
 * before.
 */
export async function loadKnownPersons(
  userId: string,
  analysedPartKeys: readonly string[],
  openerDeps: OpenerDeps = {},
): Promise<{ name: string; name_aliases: string[] }[]> {
  const rows = await sql<
    {
      name: string | null;
      name_enc: Uint8Array | null;
      name_aliases: string[] | null;
      name_aliases_enc: Uint8Array | null;
      relationship_set_by: string | null;
    }[]
  >`
    select p.name, p.name_enc, p.name_aliases, p.name_aliases_enc, p.relationship_set_by from public.persons p
    where p.user_id = ${userId}
    order by p.frequency desc, p.last_mentioned desc nulls last
  `;
  const partKeys = (await loadPartCanonicals(sql, userId, openerDeps)).map((p) => p.canonical_name);
  const excluded = new Set([...analysedPartKeys, ...partKeys]);
  const opened = await openRows(userId, rows, KNOWN_PERSON_FIELDS, openerDeps);
  const kept = opened.rows.filter(
    (p) => p.relationship_set_by === "user" || !excluded.has(canonicalizeName(typeof p.name === "string" ? p.name : null)),
  );
  return kept.slice(0, KNOWN_PERSONS_CAP).flatMap((p) => {
    if (typeof p.name !== "string") return [];
    const aliases = Array.isArray(p.name_aliases) ? p.name_aliases.filter((a): a is string => typeof a === "string") : [];
    return [{ name: p.name, name_aliases: aliases }];
  });
}

export const detectPersonsStage: Stage = {
  name: "detecting_persons",
  async run(ctx) {
    const text = ctx.cleanedTranscript ?? ctx.transcript;
    const partNames = ctx.analysis?.parts.map((p) => p.name).filter((n) => n.length > 0) ?? [];
    const detectedParts = partNames.length > 0 ? partNames.join(", ") : "none detected";

    // name_aliases carries spellings this subject was previously known by — recorded by
    // rename_person and merge_persons. Seeding them lets the model return the CURRENT name
    // when an entry still uses an old one, which is the cheap half of the fix; the alias
    // redirect in reconcile_person is the deterministic backstop for when it does not.
    //
    // Persons named after a part are left out (GOO-976), before the cap, so
    // they neither take one of the 40 slots nor come back with "reuse the exact name" and
    // recreate themselves. FORMER SPELLINGS is built from these same rows, so they drop out of
    // it too. Matched on current part names and this entry's analysed parts, not on aliases
    // (see dropPartNamedSubjects). A person the user confirmed (relationship_set_by = 'user')
    // is kept, as the guard keeps them (see confirmedPersonKeys). Any other same-named person
    // hidden here still lands on its own row: reconcile_person matches on the canonical name,
    // not on this list. The match runs over opened names in memory (GOO-1129).
    const analysedPartKeys = [...partNameKeys(partNames)];
    // The names the prompt can show, read before its reads and kept across the model call for
    // the echo check (GOO-1139, echo.ts). DETECTED PARTS are analyze's opened names, read before
    // this snapshot, so analyze's snapshot comes along too: a part deleted between the stages
    // still explains its echo.
    // A crisis entry's flow must finish without keys (GOO-1139 review): when the snapshot cannot
    // be read for now, its people are not detected rather than the entry held back for the keys.
    const crisis = detectCrisisSignal([ctx.transcript, ctx.cleanedTranscript]).detected;
    let own: PromptEchoes;
    try {
      own = await loadPromptEchoes(sql, ctx.userId);
    } catch (e) {
      if (!(crisis && e instanceof SealingKeysUnavailableError)) throw e;
      console.warn("detect-persons: keys unavailable for a crisis entry; people not detected", ctx.entryId);
      return;
    }
    const promptEchoes: PromptEchoes = {
      parts: [...own.parts, ...(ctx.promptEchoes?.parts ?? [])],
      persons: [...own.persons, ...(ctx.promptEchoes?.persons ?? [])],
    };
    const known = await loadKnownPersons(ctx.userId, analysedPartKeys);

    const raw = await chat({
      model: config.models.analyze,
      system: await withPartsRoster(DETECT_PERSONS_SYSTEM, ctx.userId),
      user: buildDetectUser(
        text,
        detectedParts,
        known.map((p) => p.name),
        known.flatMap((p) => p.name_aliases.map((a) => `${a} => ${p.name}`)),
      ),
      temperature: 0.2,
      maxTokens: DETECT_PERSONS_MAX_TOKENS,
      json: true,
    });

    const { persons } = parsePersonDetection(raw);
    if (persons.length === 0) return;

    // LOCKED AND FENCED, like its two neighbours in ENTRY_STAGES, which it was not.
    //
    // `reconcile_person` is the same shape of write as analyze.ts's `reconcile_part` — an
    // account-scoped RPC keyed on (user_id, entry_id), writing `persons` and
    // `entry_persons` — and it was issued on the pool under `ctx.userId` with no account
    // lock and no generation check at all. So it carried BOTH halves of the defect its
    // neighbours only had one of: a superseded run still wrote, and a run whose entry had
    // been re-owned mid-stage called the RPC under the old uid, where its own tenancy guard
    // raises `entry_not_found` (P0002) and fails the whole entry. `reconcile_person` does
    // not take `lock_account_for_write` itself either, unlike `reconcile_part`, so this was
    // the only place that lock could come from. See ./entry-owner-lock.ts.
    //
    // The part-name guard runs in here, not before: the owner's parts are only right once the
    // owner has been re-read under the lock (GOO-976).
    //
    // The keys that open the roster and seal the apply mode's half are loaded here, before the
    // lock, so no key fetch waits while it is held (sealing/name-keys.ts), and released after.
    // forOwner: a claim that moved the entry leaves them off for the new owner.
    const nameKeys = await loadNameKeys(ctx.userId);
    try {
      const mode = personReconcileMode();
      await writeUnderEntryOwner(ctx.entryId, ctx.userId, ctx.attempt, async (tx, owner) => {
        await writeDetectedPersons(
          tx,
          owner,
          ctx.entryId,
          persons,
          analysedPartKeys,
          nameKeys.forOwner(owner),
          mode,
          promptEchoes,
        );
      }, ctx.contentEpoch);
    } finally {
      nameKeys.release();
    }
  },
};
