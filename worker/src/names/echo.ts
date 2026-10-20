import { canonicalizeName } from "../crypto/canonicalize.ts";
import { openRows } from "../sealing/open-rows.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { MAX_DESCRIPTION_CHARS } from "../stages/parts-roster.ts";

/**
 * Model output that echoes an opened name (GOO-1139, decision 031). The stages show the model
 * opened names (rosters, duplicate pairs, KNOWN SUBJECTS) and ask it to reuse them exactly, so
 * its answer can carry an opened value back. A plaintext column may take stored plaintext, user
 * input or new model output (GOO-1120), never an opened value. So before a plaintext write, a
 * model name is checked against the rows the model was shown:
 *
 * - it matches (canonically) nothing opened, or some stored name or alias already holds it: new
 *   model output, or text the plaintext already carries. Written as it is.
 * - it matches an opened name or alias that no stored value holds: an echo. The matching row's
 *   stored name is written instead, or nothing when the row stores none.
 *
 * On a row whose sealed copy opens to its stored plaintext (every row until the vault writes
 * sealed-only values, GOO-1121) the opened and stored sets are equal, so this is the identity.
 *
 * The check reads two loads of the rows. One is taken before the prompt's own reads (the
 * prompt snapshot, loadPromptEchoes) and carried across the model call, so a row deleted or
 * renamed while the model answered still explains what the model was shown: delete_part takes
 * the account lock but does not advance the content epoch, so the write fence does not see it.
 * The other is read at write time, for rows created since. Sources list the current rows first,
 * so an echo maps to a row's current stored name where the row still exists. The one case left
 * open is a row created after the snapshot, shown, and deleted again before the write.
 *
 * When a sealed value of either load does not open, the row reads as its plaintext and what the
 * prompt showed from it is not known: the check fails closed. Only text some stored value holds
 * stays free, and any other name is `unverified`, written as nothing. That holds for a value that
 * can never open (its key missing, shredded or not preloaded, or the bytes damaged). A key that
 * could not be loaded for a reason that may pass (KMS or DynamoDB refused, a network fault)
 * throws SealingKeysUnavailableError instead (`strictKeys`): failing closed through an outage
 * would drop every new name for good, and the pipeline leaves that entry for redelivery.
 *
 * Each write site logs NAME_ECHO_OUT_OF_SYNC, with the site and the outcome but never a name,
 * whenever the text written is not the model's. In sync, that never happens.
 */

export interface EchoSource {
  /** Opened: what the model was shown. */
  readonly openedName: string;
  readonly openedAliases: readonly string[];
  /** Stored plaintext, as the row holds it. */
  readonly storedName: string;
  readonly storedAliases: readonly string[];
  /** The row held a sealed value that did not open, so what the model was shown is not known. */
  readonly unopened?: boolean;
  /** A part's description, opened and stored (GOO-1146): the CORRECTED PARTS block shows it. */
  readonly openedDescription?: string | null;
  readonly storedDescription?: string | null;
  /** As `unopened`, for the description alone, so it does not taint the names. */
  readonly descriptionUnopened?: boolean;
}

export type EchoVerdict =
  | { readonly kind: "free" }
  | { readonly kind: "stored"; readonly name: string }
  | { readonly kind: "withheld" }
  | { readonly kind: "unverified" };

const FREE: EchoVerdict = { kind: "free" };
const UNVERIFIED: EchoVerdict = { kind: "unverified" };

export function storedEcho(modelName: string, sources: readonly EchoSource[]): EchoVerdict {
  const cn = canonicalizeName(modelName);
  if (cn === "") return FREE;
  const is = (value: string) => canonicalizeName(value) === cn;
  if (sources.some((s) => is(s.storedName) || s.storedAliases.some(is))) return FREE;
  const hit = sources.find((s) => is(s.openedName)) ?? sources.find((s) => s.openedAliases.some(is));
  if (hit === undefined) return sources.some((s) => s.unopened === true) ? UNVERIFIED : FREE;
  return hit.storedName.trim() === "" ? { kind: "withheld" } : { kind: "stored", name: hit.storedName };
}

/**
 * The text a plaintext column may take for `modelName`: it, the stored name, or null. `foreign`
 * holds the other kind's rows a prompt also showed (parts beside persons, or the reverse): an echo
 * that only they explain names no row of this kind, so nothing is written rather than a part's
 * name for a person.
 */
export function plaintextFor(
  modelName: string,
  sources: readonly EchoSource[],
  foreign: readonly EchoSource[] = [],
): string | null {
  if (storedEcho(modelName, [...sources, ...foreign]).kind === "free") return modelName;
  const verdict = storedEcho(modelName, sources);
  return verdict.kind === "stored" ? verdict.name : null;
}

export const NAME_ECHO_OUT_OF_SYNC = "name_echo_out_of_sync";

/** The stages that write a model name to a plaintext column. */
export type EchoSite =
  | "analyze"
  | "detect_persons"
  | "detect_duplicates"
  | "detect_rename_candidates"
  | "suggest_parts"
  | "rederive_part_profile";

type EchoOutcome = "mapped" | "withheld" | "unverified";

/** A fixed code, the site and the outcome: never a name, opened or stored. */
function reportEcho(site: EchoSite, outcome: EchoOutcome): void {
  console.warn(
    JSON.stringify({
      severity: "WARNING",
      message: "model name echoes a value the plaintext does not hold",
      code: NAME_ECHO_OUT_OF_SYNC,
      site,
      outcome,
    }),
  );
}

/** storedEcho, logged when the verdict is not free. */
export function echoVerdict(site: EchoSite, modelName: string, sources: readonly EchoSource[]): EchoVerdict {
  const verdict = storedEcho(modelName, sources);
  if (verdict.kind !== "free") reportEcho(site, verdict.kind === "stored" ? "mapped" : verdict.kind);
  return verdict;
}

/** plaintextFor, logged when the text written is not the model's. */
export function writtenNameFor(
  site: EchoSite,
  modelName: string,
  sources: readonly EchoSource[],
  foreign: readonly EchoSource[] = [],
): string | null {
  const written = plaintextFor(modelName, sources, foreign);
  if (written === modelName) return written;
  if (written !== null) reportEcho(site, "mapped");
  else reportEcho(site, storedEcho(modelName, [...sources, ...foreign]).kind === "unverified" ? "unverified" : "withheld");
  return written;
}

/** Prose compared as a model copies it: case, spacing and Unicode form aside. */
const prose = (value: string): string => value.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

/** A description as a prompt can show it: in full, and cut as the roster block cuts it. */
function shownForms(value: string | null | undefined): string[] {
  if (typeof value !== "string" || value.trim() === "") return [];
  const cut = Array.from(value).slice(0, MAX_DESCRIPTION_CHARS).join("");
  return [...new Set([prose(value), prose(cut)])];
}

/**
 * storedEcho for a part description (GOO-1146). The CORRECTED PARTS block shows opened
 * descriptions, and reconcile_part_v2 writes `coalesce(p_description, ...)` on an existing part as
 * well as a new one, so a copied description would reach parts.description. A paraphrase is
 * prose, not an echo (GOO-1146's prose channels); this catches the copy, whole or as the block
 * cut it. `stored` names the description to write.
 */
export function storedDescriptionEcho(model: string, sources: readonly EchoSource[]): EchoVerdict {
  const text = prose(model);
  if (text === "") return FREE;
  const holds = (value: string | null | undefined) => shownForms(value).includes(text);
  if (sources.some((s) => holds(s.storedDescription))) return FREE;
  const hit = sources.find((s) => holds(s.openedDescription));
  if (hit === undefined) return sources.some((s) => s.descriptionUnopened === true) ? UNVERIFIED : FREE;
  const stored = hit.storedDescription ?? "";
  return stored.trim() === "" ? { kind: "withheld" } : { kind: "stored", name: stored };
}

/** The description a plaintext column may take: the model's, the part's stored one, or none. */
export function writtenDescriptionFor(
  site: EchoSite,
  model: string | undefined,
  sources: readonly EchoSource[],
): string | undefined {
  if (model === undefined) return undefined;
  const verdict = storedDescriptionEcho(model, sources);
  if (verdict.kind === "free") return model;
  reportEcho(site, verdict.kind === "stored" ? "mapped" : verdict.kind);
  return verdict.kind === "stored" ? verdict.name : undefined;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

interface NamedRow {
  name: string | null;
  name_enc: Uint8Array | null;
  name_aliases: string[] | null;
  name_aliases_enc: Uint8Array | null;
}

const PART_NAMES = {
  name: { table: "parts", column: "name" },
  name_aliases: { table: "parts", column: "name_aliases" },
} as const;

const PERSON_NAMES = {
  name: { table: "persons", column: "name" },
  name_aliases: { table: "persons", column: "name_aliases" },
} as const;

async function echoSources(
  owner: string,
  rows: readonly NamedRow[],
  fields: typeof PART_NAMES | typeof PERSON_NAMES,
  openerDeps: OpenerDeps,
): Promise<EchoSource[]> {
  if (!Array.isArray(rows)) return [];
  const { rows: opened, unopened } = await openRows(owner, rows, fields, { ...openerDeps, strictKeys: true });
  return opened.map((r, i) => ({
    openedName: typeof r.name === "string" ? r.name : "",
    openedAliases: strings(r.name_aliases),
    storedName: rows[i]?.name ?? "",
    storedAliases: strings(rows[i]?.name_aliases),
    unopened: unopened[i] === true,
  }));
}

const PART_DESCRIPTION = { description: { table: "parts", column: "description" } } as const;

interface DescribedRow extends NamedRow {
  description: string | null;
  description_enc: Uint8Array | null;
}

/**
 * Every part of `owner`, opened beside its stored plaintext: any of them may be in a stage's
 * prompt (the parts roster block shows every corrected part, aliases and description included).
 * The description opens apart from the names, so one that does not open leaves them trusted.
 */
// biome-ignore lint/suspicious/noExplicitAny: postgres.js' sql and transaction share no exported type.
export async function loadPartEchoSources(db: any, owner: string, openerDeps: OpenerDeps = {}): Promise<EchoSource[]> {
  const rows: DescribedRow[] = await db`
    select name, name_enc, name_aliases, name_aliases_enc, description, description_enc
      from public.parts where user_id = ${owner}::uuid
  `;
  const sources = await echoSources(owner, rows, PART_NAMES, openerDeps);
  if (!Array.isArray(rows)) return sources;
  const { rows: opened, unopened } = await openRows(owner, rows, PART_DESCRIPTION, { ...openerDeps, strictKeys: true });
  return sources.map((s, i) => {
    const description = opened[i]?.description;
    return {
      ...s,
      openedDescription: typeof description === "string" ? description : null,
      storedDescription: rows[i]?.description ?? null,
      descriptionUnopened: unopened[i] === true,
    };
  });
}

/** Every person of `owner`, opened beside its stored plaintext. */
// biome-ignore lint/suspicious/noExplicitAny: postgres.js' sql and transaction share no exported type.
export async function loadPersonEchoSources(db: any, owner: string, openerDeps: OpenerDeps = {}): Promise<EchoSource[]> {
  const rows: NamedRow[] = await db`
    select name, name_enc, name_aliases, name_aliases_enc from public.persons where user_id = ${owner}::uuid
  `;
  return echoSources(owner, rows, PERSON_NAMES, openerDeps);
}

/** Every part and person of `owner`, opened beside stored: what a prompt may show (GOO-1139). */
export interface PromptEchoes {
  readonly parts: readonly EchoSource[];
  readonly persons: readonly EchoSource[];
}

export const NO_PROMPT_ECHOES: PromptEchoes = { parts: [], persons: [] };

/**
 * The prompt snapshot: loaded before a stage's prompt reads and kept across its model call, so
 * the echo check still sees a row the model was shown that is gone or renamed by the write.
 */
// biome-ignore lint/suspicious/noExplicitAny: postgres.js' sql and transaction share no exported type.
export async function loadPromptEchoes(db: any, owner: string, openerDeps: OpenerDeps = {}): Promise<PromptEchoes> {
  return {
    parts: await loadPartEchoSources(db, owner, openerDeps),
    persons: await loadPersonEchoSources(db, owner, openerDeps),
  };
}
