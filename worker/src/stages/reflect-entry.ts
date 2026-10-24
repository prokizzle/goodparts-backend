import { config } from "../config.ts";
import { detectCrisisSignal } from "../crisisSignal.ts";
import { sql } from "../db.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { retrieveSimilarEntries, type SimilarEntryRow } from "../retrieval.ts";
import { openRows } from "../sealing/open-rows.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { classifyDepth, depthReflectionInstruction, type DepthConsent, type DepthVerdict } from "./depthGate.ts";
import type { ContentEpoch } from "./entry-alive-fence.ts";
import { writeUnderEntryOwner } from "./entry-owner-lock.ts";
import { letterReflectionInstruction, normalizeLetter, type Letter, type LetterRow } from "./letterMode.ts";
import type { Stage, StageContext } from "./types.ts";
import { versionGuard, writeProseAnswer } from "../sealing/sealed-only.ts";
import { withTaintScope } from "../sealing/taint.ts";
import { SECOND_PERSON } from "./voice.ts";
import { UNDATED_ENTRY, writtenDate } from "./writtenDate.ts";

/**
 * The entry's own reflection (GOO-763): what an IFS reading can offer that the user cannot see by
 * rereading their entry. Kept apart from analyze's `summary`, which stays a neutral recap because
 * memory synthesis, echoes and retrieval read it as the entry's stand-in, and an interpretive
 * summary would feed the model's own reading back to it as the user's words.
 *
 * worker/evals/reflect-entry.eval.yaml is the bar this prompt was written against, and
 * worker/evals/reflect-entry.prompt.js mirrors it (held by reflect-entry-prompt-sync.test.ts).
 * What the eval showed the prompt cannot hold alone is enforced here in code:
 * - the depth mode comes from classifyDepth and the part's go-deeper consent, never the model;
 * - EXILE parts are withheld unless the mode is exile-forward;
 * - a crisis entry, or one with no part left to speak about, gets no reflection and no model call
 *   (a part letter's addressee, when it resolves to the roster, is a part to speak about).
 *
 * An unsent letter (GOO-786) adds a LETTER section to the user turn, chosen in code from the entry's
 * letter columns (letterMode.ts). The gates above stay outside it: a letter never lifts the crisis
 * gate, the depth gate or the exile-consent filter, and an exiled addressee the user has not
 * consented to explore is "one of their parts", never its name. So is one whose id no longer
 * resolves, since nothing is left to check its consent against.
 */
export const SYSTEM = `You write the reflection a parts-based (IFS) journal shows under one entry. The user has
just spoken or written it and knows what they said, so do NOT recap it. Offer what is hard to
see from inside:
- which part of them seems to be speaking, in their own words, and what it might be trying to
  protect or get for them;
- where two parts seem to pull against each other, if the entry shows that;
- a link to an EARLIER ENTRY when one is listed below: it was retrieved because it echoes this one,
  so name the possible pattern, tentatively. Refer to it as "an earlier entry" or by its date,
  never with relative time such as "yesterday" or "last week" unless its date and this entry's
  date make that exactly true: an earlier entry can be from the same day.
Then end with exactly ONE open question they could take into their next entry.

Ground every observation in the user's own words, quoting a short phrase where it helps. Hold
every reading tentatively ("it sounds like", "maybe", "a part of you might"): you are offering a
possibility for them to check, never telling them what is true about them. Use only the parts
listed below. Do not suggest any other part, named or unnamed: no "another part of you" beyond
the list. If the entry shows little inner experience, say less. Two
honest sentences and a question beat a stretched reading. No diagnosis, no clinical or therapy
language, no advice they did not ask for, no praise of the entry itself. If they report a label or
diagnosis someone else gave them, do not repeat it or weigh whether it fits: stay with their own
words for what they felt.

${SECOND_PERSON}

Follow the REFLECTION MODE exactly.

When two parts pull in opposite directions, name the pull, and give each the same understanding:
what each is trying to do for them. Take neither side, and do not judge one by the other's goal.

The closing question:
- In a self-led or unblending reflection, ask about the present and about what a part does FOR
  them: its job, what it is trying to achieve or hopes to get for them, or what they notice about
  it now. Never ask what it fears, what it guards against, or what would happen if it stopped, and
  never ask about the past, "back then", "looking back", or the moment the feeling rose. Those
  answers are usually the hurt itself. Nor speak of the feeling a protecting part covers as a part
  of them ("a part that still feels unseen"): stay with the protecting part.
- In an exile-forward reflection, the question may offer, never push, a gentle next step toward the
  feeling, for another time rather than right now ("When you feel ready another day, what might
  help that part feel safe enough to be seen?"). The offer IS the question: never close on a
  suggestion, and do not invite contact with the feeling in this entry.

If no parts are listed, name none.

Return ONLY JSON: { "reflection": "string" } — 2 to 5 sentences, the last one the question.`;

/** A part as the model sees it: this entry's words for it, never its consent. */
export interface ReflectPart {
  readonly name: string;
  readonly roleCategory: string;
  readonly stance: string | null;
  readonly description: string | null;
  readonly quote: string | null;
}

/** How many earlier entries the prompt may link to. */
const ECHO_LIMIT = 3;
/** Longer than any 2-5 sentence reflection; a longer answer is a malfunction, not a reflection. */
const MAX_REFLECTION_CHARS = 1200;
/** A span in straight or curly double quotes. */
const QUOTED = /"[^"]*"|“[^”]*”/g;

/** The parts the model is shown for this depth: exiles only when the mode is exile-forward. */
export function reflectionParts(parts: readonly ReflectPart[], verdict: DepthVerdict): ReflectPart[] {
  return verdict === "exile_forward" ? [...parts] : parts.filter((p) => p.roleCategory !== "EXILE");
}

export function buildReflectUser(input: {
  readonly text: string;
  /**
   * This entry's written date (writtenDate.ts), or null for an undated import. The echoes carry
   * their dates, so without this one the model had no anchor and guessed: an entry from three
   * minutes earlier became "your entry from yesterday" (GOO-927).
   */
  readonly writtenOn: string | null;
  readonly parts: readonly ReflectPart[];
  readonly echoLines: readonly string[];
  readonly verdict: DepthVerdict;
  /** letterReflectionInstruction's text. Absent or null: not a letter, and the turn is unchanged. */
  readonly letter?: string | null;
}): string {
  const echoes = input.echoLines.length > 0 ? input.echoLines.join("\n") : "none";
  const letter = input.letter ? `\n\nLETTER:\n${input.letter}` : "";
  return `THIS ENTRY WAS WRITTEN ON:
${input.writtenOn ?? UNDATED_ENTRY}

ENTRY (the user's own words):
${input.text}

PARTS FOUND IN THIS ENTRY:
${JSON.stringify(input.parts)}

EARLIER ENTRIES THAT ECHO THIS ONE (neutral summaries, retrieved by meaning):
${echoes}

REFLECTION MODE:
${depthReflectionInstruction(input.verdict)}${letter}`;
}

/**
 * One earlier entry as the prompt lists it: "YYYY-MM-DD: summary", or the summary alone when the
 * entry has no written date (an undated import). Never the import time, which would present past
 * writing as written today (decision 017).
 */
export function echoLine(row: SimilarEntryRow): string | null {
  if (!row.summary) return null;
  const date = writtenDate(row.created_at);
  return date ? `${date}: ${row.summary}` : row.summary;
}

/**
 * The reflection, or null when the output is not one: no JSON, no text, or not ending on its one
 * question. A null clears the card rather than showing a malformed reflection.
 */
export function parseReflection(raw: string): string | null {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(raw);
  } catch {
    return null;
  }
  const value = (parsed as { reflection?: unknown } | null)?.reflection;
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_REFLECTION_CHARS) return null;
  // A question quoted from the user ("why do they keep me?") is theirs, not the model's: only the
  // text outside quotation marks must hold exactly one question, and end on it.
  const own = text.replace(QUOTED, '""');
  if ((own.match(/\?/g) ?? []).length !== 1 || !own.endsWith("?")) return null;
  return text;
}

/** "a part of you", "another part of yourself", "a part that…": a part spoken of, perhaps unnamed. */
const PART_OF_YOU = "(?:a|another|one|some|the)\\s+part\\s+(?:of\\s+(?:you|yourself)\\b|(?=(?:that|which|who)\\b))";
/** What may sit between the phrase and a name in apposition: a comma or dash, and "the". */
const APPOSITION = "\\s*[,—–-]?\\s*(?:the\\s+)?";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Whether the reflection speaks of "a part of you" that is not a listed part, named right beside
 * the phrase ("a part of you, the Joker," or "the Joker, a part of you"). A name elsewhere in the
 * sentence does not count: "the Joker steps in to shield a part of you that still feels unseen"
 * names the Joker and then a second, unnamed part. With an exile withheld, that second part is the
 * feeling the user has not consented to explore, which the eval showed the prompt alone lets
 * through about one time in five (GOO-763, decision 2026-09-26).
 */
export function mentionsUnlistedPart(raw: string, listedNames: readonly string[]): boolean {
  // The user's own quoted words are theirs, as parseReflection treats them (Copilot on #626).
  const reflection = raw.replace(QUOTED, '""');
  const names = listedNames
    .map((name) => name.trim().replace(/^the\s+/i, ""))
    .filter((name) => name.length > 0)
    .map(escapeRegExp);
  const mentions = reflection.match(new RegExp(PART_OF_YOU, "gi"))?.length ?? 0;
  if (mentions === 0) return false;
  if (names.length === 0) return true;
  const alternatives = names.join("|");
  const named = new RegExp(
    `${PART_OF_YOU}${APPOSITION}(?:${alternatives})\\b|\\b(?:${alternatives})\\s*[,—–-]\\s*${PART_OF_YOU}`,
    "gi",
  );
  const namedMentions = reflection.match(named)?.length ?? 0;
  return namedMentions < mentions;
}

type PartRow = ReflectPart & { readonly consent?: DepthConsent | null };

/** The entry's owner, written date and parts, read together. */
interface LoadedEntry {
  readonly owner: string;
  /** Null for an undated import: it has no written date, so no entry is "earlier" than it. */
  readonly writtenAt: Date | null;
  readonly parts: readonly PartRow[];
}

type EntryPartRow = Partial<PartRow> & { owner: string; written_at: Date | null };

/** The sealed columns loadEntry reads (decision 031 step 9b, GOO-1120). */
const ENTRY_PART_FIELDS = {
  name: { table: "entry_parts", column: "name" },
  quote: { table: "entry_parts", column: "quote" },
  description: { table: "parts", column: "description" },
} as const;

type SealedEntryPartRow = EntryPartRow & Partial<Record<`${keyof typeof ENTRY_PART_FIELDS}_enc`, Uint8Array | null>>;

/**
 * One statement, so one snapshot: a claim that re-owns the entry and its entry_parts lands wholly
 * before or wholly after it. Read as two queries, a claim committing between them left the owner
 * stale, the parts load empty, and a valid reflection cleared (Copilot on #626). Driven from
 * entries with a left join, so an entry with no parts still returns its row and a missing entry
 * returns none. The written date is retrieval.ts's expression, so an undated import stays undated
 * (Copilot and Sentry on #626).
 *
 * GOO-1120: the part's name, quote and description are read with their sealed copies and opened
 * under the owner the statement returned.
 */
export async function loadEntry(entryId: string, openerDeps: OpenerDeps = {}): Promise<LoadedEntry | null> {
  let rows: SealedEntryPartRow[];
  try {
    rows = await sql<SealedEntryPartRow[]>`
      select e.user_id as owner,
             case when e.source = 'import' and e.occurred_at is null then null
                  else coalesce(e.occurred_at, e.created_at) end as written_at,
             ep.name, ep.name_enc, ep.role_category as "roleCategory", ep.stance, p.description, p.description_enc,
             ep.quote, ep.quote_enc, c.status as consent
      from public.entries e
      left join public.entry_parts ep on ep.entry_id = e.id and ep.user_id = e.user_id
      -- entry_parts does not enforce that part_id is the owner's, so the join does: a mislinked row
      -- must never carry another account's description into this prompt.
      left join public.parts p on p.id = ep.part_id and p.user_id = ep.user_id
      left join public.part_depth_consents c on c.user_id = ep.user_id and c.part_id = ep.part_id
      where e.id = ${entryId}
    `;
  } catch (error) {
    // Same fallback as synthesize-memory: without consent the gate fails closed to self-led.
    console.warn("reflect-entry: depth consent unavailable; no part may go deeper", error);
    rows = await sql<SealedEntryPartRow[]>`
      select e.user_id as owner,
             case when e.source = 'import' and e.occurred_at is null then null
                  else coalesce(e.occurred_at, e.created_at) end as written_at,
             ep.name, ep.name_enc, ep.role_category as "roleCategory", ep.stance, p.description, p.description_enc,
             ep.quote, ep.quote_enc
      from public.entries e
      left join public.entry_parts ep on ep.entry_id = e.id and ep.user_id = e.user_id
      left join public.parts p on p.id = ep.part_id and p.user_id = ep.user_id
      where e.id = ${entryId}
    `;
  }
  const [first] = rows;
  if (!first) return null;
  const { rows: opened } = await openRows(first.owner, rows, ENTRY_PART_FIELDS, openerDeps);
  const parts = opened
    .filter((row) => row.name != null)
    .map(({ owner: _owner, written_at: _writtenAt, ...part }) => part as PartRow);
  return { owner: first.owner, writtenAt: first.written_at, parts };
}

/** The letter and, for a part letter, what the depth gate needs to know about its part. */
interface LoadedLetter {
  readonly letter: Letter;
  readonly partRoleCategory: string | null;
  readonly partConsent: DepthConsent | null;
  /** A part letter whose letter_part_id no longer resolves: merged, deleted or re-keyed by a claim. */
  readonly partUnresolved: boolean;
  /** The addressed roster part, when letter_part_id still resolves to one of the owner's parts. */
  readonly rosterPart: ReflectPart | null;
}

type LetterQueryRow = LetterRow & {
  readonly owner: string;
  readonly part_role_category?: string | null;
  readonly part_consent?: DepthConsent | null;
  readonly part_description?: string | null;
  readonly part_unresolved?: boolean | null;
  /** One of the owner's parts, for a typed part name; null when the roster join found none. */
  readonly roster_name?: string | null;
  readonly roster_role_category?: string | null;
  readonly roster_consent?: DepthConsent | null;
};

/** The sealed columns loadLetter reads (decision 031 step 9b, GOO-1120). */
const LETTER_FIELDS = {
  letter_addressee_name: { table: "entries", column: "letter_addressee_name" },
  part_name: { table: "parts", column: "name" },
  part_description: { table: "parts", column: "description" },
  person_name: { table: "persons", column: "name" },
  roster_name: { table: "parts", column: "name" },
} as const;

/**
 * `lower(btrim(name))`, the key a typed part name was matched on in SQL: btrim strips spaces only.
 * The database is on the ICU provider (en-US), whose lower() is the full Unicode case mapping,
 * final sigma included, as String#toLowerCase is (names/union-capped.ts; prod checked 2026-10-24:
 * lower('ΦΥΛΑΚΑΣ') is 'φυλακας'). A key lowered per code point would miss an exile's roster name
 * on a typed final sigma, and the exile's name would then escape letterNameWithheld (GOO-1131).
 */
export function rosterKey(name: string): string {
  return name.replace(/^ +| +$/g, "").toLowerCase();
}

/** The order the SQL lookup used: an exile first, then no consent, one not granted, one granted. */
function rosterRank(row: LetterQueryRow): number {
  const consent = row.roster_consent == null ? 0 : row.roster_consent === "granted" ? 2 : 1;
  return (row.roster_role_category === "EXILE" ? 0 : 3) + consent;
}

/**
 * The roster part a typed part name names, matched in memory now that the names are sealed
 * (GOO-1120): the first by rosterRank among the owner's parts whose name equals the addressee's,
 * as `lower(btrim(…))`. The rows carry a roster part only for a part letter with no letter_part_id.
 */
function typedNameMatch(rows: readonly LetterQueryRow[], addressee: unknown): LetterQueryRow | null {
  if (typeof addressee !== "string") return null;
  const key = rosterKey(addressee);
  let best: LetterQueryRow | null = null;
  for (const row of rows) {
    if (typeof row.roster_name !== "string" || rosterKey(row.roster_name) !== key) continue;
    if (best === null || rosterRank(row) < rosterRank(best)) best = row;
  }
  return best;
}

function isPartLetter(letter: Letter): boolean {
  return letter.kind === "to_part" || letter.kind === "from_part";
}

/** The addressed part as the model would see it, when its id still resolves to the owner's roster. */
function rosterPartOf(letter: Letter, row: LetterQueryRow): ReflectPart | null {
  if (!isPartLetter(letter) || letter.name === null) return null;
  if (typeof row.part_name !== "string" || typeof row.part_role_category !== "string") return null;
  return {
    name: letter.name,
    roleCategory: row.part_role_category,
    stance: null,
    description: row.part_description ?? null,
    quote: null,
  };
}

/** Postgres codes for a column or a relation this database does not have yet. */
const SCHEMA_NOT_MIGRATED = new Set(["42703", "42P01"]);

/**
 * The entry's unsent letter (GOO-786), or null. Its own statement, so a database the letter
 * migration has not reached yet (42703, 42P01) reflects the entry generically rather than failing
 * the stage. Every roster join is on the entry's OWN user_id: an id that has since dangled, or that
 * names another account's row, resolves to nothing and the admit-time snapshot is used. A pet or
 * place row is not a person to address.
 *
 * The depth gate still needs the addressee's role and consent when the id does not give them. A
 * part id that no longer resolves (merge_parts, delete, a claim fold: none repoints it) is flagged,
 * and the name is withheld, since the part it named may have been an exile. A typed part name is
 * looked up in the owner's roster by name, an exile first and an unconsented one before a
 * consented one, so a letter to an exile by its typed name is gated as one.
 *
 * GOO-1120: names are sealed, so that lookup is no longer a SQL match. For a part letter with no
 * letter_part_id the statement returns one row per roster part, still one snapshot, and the names
 * are opened and matched in memory (typedNameMatch). Every other letter returns its one row.
 */
export async function loadLetter(entryId: string, openerDeps: OpenerDeps = {}): Promise<LoadedLetter | null> {
  let read: (LetterQueryRow & Partial<Record<`${keyof typeof LETTER_FIELDS}_enc`, Uint8Array | null>>)[];
  try {
    read = await sql<typeof read>`
      select e.user_id as owner, e.letter_kind, e.letter_addressee_name, e.letter_addressee_name_enc,
             ap.name as part_name, ap.name_enc as part_name_enc,
             ap.description as part_description, ap.description_enc as part_description_enc,
             ap.role_category::text as part_role_category, pc.status as part_consent,
             (e.letter_part_id is not null and ap.id is null) as part_unresolved,
             pp.name as person_name, pp.name_enc as person_name_enc,
             xp.name as roster_name, xp.name_enc as roster_name_enc,
             xp.role_category::text as roster_role_category, xc.status as roster_consent
      from public.entries e
      left join public.parts ap on ap.id = e.letter_part_id and ap.user_id = e.user_id
      left join public.part_depth_consents pc on pc.user_id = e.user_id and pc.part_id = ap.id
      left join public.persons pp on pp.id = e.letter_person_id and pp.user_id = e.user_id and pp.kind = 'person'
      left join (
        public.parts xp
        left join public.part_depth_consents xc on xc.user_id = xp.user_id and xc.part_id = xp.id
      ) on e.letter_part_id is null
        and e.letter_kind in ('to_part', 'from_part')
        and xp.user_id = e.user_id
      where e.id = ${entryId}
    `;
  } catch (error) {
    if (SCHEMA_NOT_MIGRATED.has((error as { code?: string } | null)?.code ?? "")) {
      console.warn("reflect-entry: letter columns unavailable; reflecting generically", error);
      return null;
    }
    throw error;
  }
  const [first] = read;
  if (first === undefined) return null;
  const { rows } = await openRows(first.owner, read, LETTER_FIELDS, openerDeps);
  const row = rows[0]!;
  const letter = normalizeLetter(row);
  if (letter === null) return null;
  // A part resolved by id brings its own role and consent; only a typed name falls back to a match.
  const match = typedNameMatch(rows, row.letter_addressee_name);
  return {
    letter,
    partRoleCategory: row.part_role_category ?? match?.roster_role_category ?? null,
    partConsent: row.part_consent ?? match?.roster_consent ?? null,
    partUnresolved: isPartLetter(letter) && row.part_unresolved === true,
    rosterPart: rosterPartOf(letter, row),
  };
}

/**
 * Whether the addressed part's name must stay out of the prompt: an exile, shown by name only where
 * reflectionParts would show it (an exile-forward reflection) and only under its own go-deeper
 * consent. The same rule the entry's own parts follow. A part id that no longer resolves may have
 * named an exile, and nothing is left to check its consent against, so its name is withheld too.
 */
export function letterNameWithheld(
  loaded: Pick<LoadedLetter, "partRoleCategory" | "partConsent"> & { readonly partUnresolved?: boolean },
  verdict: DepthVerdict,
): boolean {
  if (loaded.partUnresolved === true) return true;
  return loaded.partRoleCategory === "EXILE" && (loaded.partConsent !== "granted" || verdict !== "exile_forward");
}

/** Whether the addressee is withheld for want of ITS consent, as an unconsented exile in the entry is. */
function letterConsentRisk(loaded: LoadedLetter | null): boolean {
  if (loaded === null) return false;
  return loaded.partUnresolved || (loaded.partRoleCategory === "EXILE" && loaded.partConsent !== "granted");
}

/**
 * The parts the reflection may speak about: the entry's own, under their own consent, plus a part
 * letter's addressee when its id resolves to the owner's roster. The letter addresses that part, so
 * it is present in the entry even where enrichment tagged none, and a letter to a named part is not
 * left without a reflection. It passes the same consent filter, and reflectionParts after it.
 */
function speakableParts(rows: readonly PartRow[], loaded: LoadedLetter | null): ReflectPart[] {
  const consented = rows
    .filter((row) => row.roleCategory !== "EXILE" || row.consent === "granted")
    .map(({ name, roleCategory, stance, description, quote }) => ({ name, roleCategory, stance, description, quote }));
  const addressee = loaded?.rosterPart ?? null;
  if (addressee === null) return consented;
  if (addressee.roleCategory === "EXILE" && loaded?.partConsent !== "granted") return consented;
  const same = (name: string) => name.trim().toLowerCase() === addressee.name.trim().toLowerCase();
  return consented.some((part) => same(part.name)) ? consented : [...consented, addressee];
}

/**
 * Write (or clear) the reflection on the entry, whoever owns it now. processPostEnrichment reads the
 * owner fresh when the run starts, but an account claim can re-own the entry (and its entry_parts)
 * while the model call is in flight. The reflection is this entry's either way, so an owner check
 * would only drop it on the floor (Copilot on #626); writeUnderEntryOwner re-targets instead.
 *
 * The generation decides: a reanalysis that starts meanwhile advances the job, and its own run may
 * clear the reflection (a crisis entry now), so this older run must not write over it. The fence is
 * asked as its OWN statement, after the account lock. Folded into the UPDATE's WHERE it was read
 * from the UPDATE's snapshot: a newer run's clear could commit while this UPDATE waited on the row,
 * Postgres would recheck only the entries row, and the stale reflection would land over the clear
 * (Copilot on #626). Both runs now write under the same lock, and the fence runs after it, so it
 * sees any newer attempt that committed first.
 *
 * Not writeUnderEntryOwner's own fence: that one also requires status = 'running', and this stage
 * runs after the job completes. A delivery with no generation (queued before one was carried)
 * writes unfenced, as the pipeline's own guard does.
 */
async function writeReflection(
  entryId: string,
  guessedOwner: string,
  reflection: string | null,
  generation: number | null,
  epoch?: ContentEpoch,
): Promise<void> {
  const write = async (update: (tx: any) => Promise<unknown>): Promise<void> => {
    await writeUnderEntryOwner(entryId, guessedOwner, undefined, async (tx) => {
      if (generation !== null) {
        const newer = await tx`
          select 1 from public.pipeline_jobs where entry_id = ${entryId} and attempt <> ${generation}::int
        `;
        if (newer.length > 0) return;
      }
      await update(tx);
    }, epoch);
  };
  const plain = () => write((tx) => tx`update public.entries set reflection = ${reflection} where id = ${entryId}`);
  // A null clears both copies: a sealed-only reflection (GOO-1146) has a null plaintext already,
  // so clearing the plaintext alone would change nothing and leave its sealed copy (rule A fires
  // only on a change). The model's reflection is sealed-only when its prompt could have shown
  // what the plaintext does not hold, under the keys of the owner it was planned for: a claim that
  // re-owned the entry since matches nothing.
  if (reflection === null) {
    return write((tx) => tx`update public.entries set reflection = ${reflection}, reflection_enc = null where id = ${entryId}`);
  }
  await writeProseAnswer(guessedOwner, "reflect_entry", "entries", { reflection }, {
    plain,
    sealed: (set, version) =>
      write((tx) => tx`update public.entries set ${tx(set)} where id = ${entryId} ${versionGuard(tx, guessedOwner, version)}`),
  });
}

export const reflectEntryStage: Stage = {
  name: "reflecting",
  // Its own taint scope inside the run's (GOO-1146).
  run: (ctx) => withTaintScope(() => runReflectEntry(ctx)),
};

async function runReflectEntry(ctx: StageContext): Promise<void> {
  const text = ctx.cleanedTranscript ?? ctx.transcript;
  const crisis = ctx.analysis?.crisisDetected === true ||
    detectCrisisSignal([ctx.cleanedTranscript, ctx.transcript]).detected;
  // A reanalysis can turn an entry into a crisis entry, so each "none" also clears any reflection
  // an earlier run left.
  const generation = ctx.deliveryGeneration ?? null;
  if (crisis) return writeReflection(ctx.entryId, ctx.userId, null, generation);

  // The owner NOW, not the run's snapshot: a claim can re-own the entry and its entry_parts after
  // processPostEnrichment read it, and a load under the old owner finds nothing (Copilot on #626).
  const entry = await loadEntry(ctx.entryId);
  if (entry === null) return;
  const { owner, writtenAt, parts: rows } = entry;
  const verdict = classifyDepth({ text, parts: rows, crisisDetected: false });
  const loaded = await loadLetter(ctx.entryId);
  // Consent is per part: the verdict needs one granted part to go exile-forward, but each exile is
  // shown only under its OWN grant, so a second, unconsented exile stays out (Copilot on #626).
  const parts = reflectionParts(speakableParts(rows, loaded), verdict);
  if (parts.length === 0) return writeReflection(ctx.entryId, owner, null, generation);

  // EARLIER entries only, by written date: an entry enriched before this one can still be dated
  // after it, and an imported page dates by its own occurred_at (Copilot on #626). An undated
  // import has no "earlier", so it gets no echoes rather than every entry.
  const echoes = ctx.embedding && writtenAt !== null
    ? await retrieveSimilarEntries(owner, ctx.embedding, [ctx.entryId], ECHO_LIMIT, writtenAt)
    : [];
  const nameWithheld = loaded !== null && letterNameWithheld(loaded, verdict);
  const raw = await chat({
    model: config.models.analyze,
    system: SYSTEM,
    user: buildReflectUser({
      text,
      parts,
      echoLines: echoes.map(echoLine).filter((line): line is string => line !== null),
      verdict,
      writtenOn: writtenDate(writtenAt),
      letter: letterReflectionInstruction(loaded?.letter ?? null, { nameWithheld }),
    }),
    temperature: 0.5,
    maxTokens: 1024,
    json: true,
  });
  let reflection = parseReflection(raw);
  // Only where the slip matters: an exile withheld for lack of ITS consent. One the user consented
  // to, left out only by this entry's mode, is no consent risk (Sentry on #626). A false drop hides
  // the card; a slip turns a feeling the user hasn't consented to explore into a part of them.
  // An exiled addressee withheld for lack of its consent is the same risk, and a named part letter
  // addressee is a part the model was told about, so it may be named beside "a part of you".
  const exileWithheld = rows.some((row) => row.roleCategory === "EXILE" && row.consent !== "granted") ||
    letterConsentRisk(loaded);
  const listed = parts.map((p) => p.name);
  if (loaded !== null && !nameWithheld && loaded.letter.name !== null && loaded.letter.kind !== "to_person") {
    listed.push(loaded.letter.name);
  }
  if (reflection && exileWithheld && mentionsUnlistedPart(reflection, listed)) {
    console.warn("reflect-entry: dropped a reflection that named an unlisted part", ctx.entryId);
    reflection = null;
  }
  // GOO-1040: the reflection is written from earlier entries' summaries (the echoes), so it is
  // fenced on the epoch the run read. Clearing one (the two calls above) reads nothing and is not.
  await writeReflection(ctx.entryId, owner, reflection, generation, ctx.contentEpoch);
}
