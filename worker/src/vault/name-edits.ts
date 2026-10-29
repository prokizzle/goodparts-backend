/**
 * The vault's name-edit routes (GOO-1145 PR4c, decision 031 step 10). Registered behind
 * VAULT_ENABLED like every vault route; since GOO-1034 the app makes every name edit through them
 * (journalEdits.ts, partSuggestions.ts).
 *
 *   POST /vault/v1/parts/:id/rename              rename_part_sealed              {name}
 *   POST /vault/v1/parts/:id/merge               merge_parts_sealed              {secondary_id, name?, description?}
 *   POST /vault/v1/parts/:id/delete              delete_part                     {}
 *   POST /vault/v1/part-merges/:id/undo          undo_merge                      {}
 *   POST /vault/v1/part-suggestions/:id/confirm  confirm_part_suggestion_sealed  {name?}
 *   POST /vault/v1/persons/:id/rename            rename_person_sealed            {name}
 *   POST /vault/v1/persons/:id/merge             merge_persons_sealed            {secondary_id, summary?}
 *   POST /vault/v1/persons/:id/delete            delete_person                   {}
 *
 * Each route first runs the RPC's plaintext checks with its codes (an empty or uncanonicalizable
 * name, a merge with itself). The five that write a name then load the caller's keys, read the rows
 * the edit touches (their sealed values opened; since goodparts-b7f no plaintext column or stored
 * canonical name is selected, as M1 revokes them), and send the sealed forms with the plaintext: the
 * new name sealed and indexed under the row's own key version, its probes under every live version,
 * and the alias list the SQL will compute (name-forms.ts), sealed, indexed and sent as plaintext for
 * the RPC's stale_aliases check; a merge also sends the survivor's name as it read it (the one the
 * moved mentions' ciphertext is of when no merged name is given), for the RPC's stale_name check.
 * SQL still writes every plaintext column until M3. undo_merge, delete_part and delete_person write
 * nothing from client input and pass through.
 *
 * A sealed edit the RPC refuses as stale (40001 stale_key_version, stale_aliases or stale_name: a
 * write landed between the read and the RPC's account lock, or a collation edge in name-forms.ts) is
 * read and tried again once, then refused as the RPC answered. Since step 15's P4 there is no
 * plaintext twin: an edit while keys are off or cannot be had is refused 503, and a row the caller
 * cannot read is refused with the RPC's not-found code (sealed-call.ts has the rules and what is
 * logged and reported).
 */
import { canonicalizeName } from "../crypto/canonicalize.ts";
import type { NameDomain, NameKeys, VersionKeys } from "../sealing/name-keys.ts";
import { type FieldCodec, openRows } from "./codec.ts";
import { VaultHttpError } from "./errors.ts";
import type { VaultLog, VaultReport } from "./log.ts";
import {
  mergedPartAliases,
  mergedPersonAliases,
  normalizeEditName,
  normalizeMergeDescription,
  normalizeMergeSummary,
  renamedAliases,
} from "./name-forms.ts";
import type { PostgrestClient } from "./postgrest.ts";
import { EDIT_PARTS_SELECT, EDIT_PERSONS_SELECT, SUGGESTION_CONFIRM_SELECT } from "./queries.ts";
import { refused } from "./refusals.ts";
import { bytea, olderVersions, readSealed, requireKeys, type SealOwner, sealedWrite } from "./sealed-call.ts";
import { onlyKeys, optionalString, UUID, uuidOrInvalid } from "./write-bodies.ts";
import type { WriteAction, WriteContext } from "./writes.ts";
import { EXPECTED_CALLER_HEADER } from "./writes.ts";

export interface NameEditActions {
  readonly renamePart: WriteAction;
  readonly mergeParts: WriteAction;
  readonly deletePart: WriteAction;
  readonly undoMerge: WriteAction;
  readonly confirmPartSuggestion: WriteAction;
  readonly renamePerson: WriteAction;
  readonly mergePersons: WriteAction;
  readonly deletePerson: WriteAction;
}

export interface NameEditDeps {
  readonly postgrest: PostgrestClient;
  /** Opens the sealed values the edits read: names, aliases, a suggestion, a relationship. */
  readonly opener: FieldCodec;
  readonly loadKeys: (userId: string) => Promise<NameKeys>;
  readonly log: VaultLog;
  /** A plaintext fallback worth an alert (sealed-call.ts): reported by code only. */
  readonly report: VaultReport;
  /**
   * Seals the caller's pending rows when an edit needs one the sweep has not reached (readSealed).
   * Absent in tests that do not exercise it: the first read then stands.
   */
  readonly sealOwner?: SealOwner;
}

type Caller = WriteContext["caller"];
type Args = Record<string, unknown>;

interface PartRow {
  readonly name: string;
  readonly canonicalName: string;
  readonly aliases: readonly string[];
  readonly keyVersion: number | null;
}

interface PersonRow extends PartRow {
  readonly relationship: string | null;
}

/** The alias indexes the sealer would store: one per alias that canonicalizes, deduplicated. */
function aliasIndexes(keys: VersionKeys, domain: NameDomain, aliases: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const alias of aliases) {
    const index = keys.bidx(domain, alias);
    if (index === null) continue;
    const hex = index.toString("hex");
    if (seen.has(hex)) continue;
    seen.add(hex);
    out.push(`\\x${hex}`);
  }
  return out;
}

function returnedUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new VaultHttpError(502, "upstream_rejected");
  return value;
}

function renameRow(value: unknown, collisionKey: "collision_part_id" | "collision_person_id"): unknown {
  const row = Array.isArray(value) && value.length === 1 ? (value[0] as Record<string, unknown>) : null;
  if (row === null || typeof row.id !== "string" || typeof row.collision !== "boolean") {
    throw new VaultHttpError(502, "upstream_rejected");
  }
  return { id: row.id, canonical_name: row.canonical_name, collision: row.collision, [collisionKey]: row[collisionKey] ?? null };
}

function stringList(value: unknown): readonly string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]) : null;
}

function keyVersionOf(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/** The new name a rename stores, refused with the RPC's codes when it has none. */
function editName(raw: string | null, empty: "empty_part_name" | "empty_person_name"): string {
  const name = normalizeEditName(raw);
  if (name === "") throw refused(empty);
  if (canonicalizeName(name) === "") throw refused(empty === "empty_part_name" ? "invalid_part_name" : "invalid_person_name");
  return name;
}

function secondaryId(body: WriteContext["body"]): string {
  const raw = optionalString(body, "secondary_id");
  if (raw === null) throw new VaultHttpError(400, "invalid_request");
  return uuidOrInvalid(raw);
}

export function createNameEditActions(deps: NameEditDeps): NameEditActions {
  const { postgrest, opener, loadKeys, log, report, sealOwner } = deps;
  const sealedDeps = { loadKeys, log, report };
  const sealed = <T>(caller: Caller, form: (keys: NameKeys) => Promise<T>) =>
    sealedWrite(sealedDeps, "name_edit_sealed_refused", caller, form);

  function rpc(caller: Caller, fn: string, args: Args): Promise<unknown> {
    return postgrest.rpc(caller.token, fn, args, { [EXPECTED_CALLER_HEADER]: caller.sub });
  }

  /**
   * The rows an edit is built from, opened: the name and alias list from their sealed values, the
   * canonical name derived from the opened name (the stored one is revoked with the plaintext). A
   * row whose name does not open, or has none, is left out, and the edit refuses as for a missing row.
   */
  async function readRows<T extends PartRow>(
    caller: Caller,
    table: "parts" | "persons",
    select: string,
    ids: readonly string[],
    extra: (opened: Record<string, unknown>) => Omit<T, keyof PartRow>,
  ): Promise<Map<string, T>> {
    const rows = await postgrest.select(caller.token, table, [
      ["select", select],
      ["id", `in.(${ids.join(",")})`],
      ["user_id", `eq.${caller.sub}`],
    ]);
    const shape = { table, text: ["name", ...(table === "persons" ? ["relationship"] : [])], json: ["name_aliases"] };
    const out = new Map<string, T>();
    for (const raw of rows as Record<string, unknown>[]) {
      // Opening drops key_version from the copy, so it is read first.
      const keyVersion = keyVersionOf(raw.key_version);
      const opened = (await openRows(opener, shape, caller.sub, raw)) as Record<string, unknown>;
      const aliases = stringList(opened.name_aliases);
      if (typeof raw.id !== "string" || typeof opened.name !== "string" || !aliases) continue;
      const canonicalName = canonicalizeName(opened.name);
      if (canonicalName === "") continue;
      out.set(raw.id, { name: opened.name, canonicalName, aliases, keyVersion, ...extra(opened) } as T);
    }
    return out;
  }

  /** Every row asked for opened, after sealing the caller's pending rows once if one was not. */
  const allOpened = (ids: readonly string[]) => (rows: Map<string, unknown>) => ids.every((id) => rows.has(id));

  const readParts = (caller: Caller, ids: readonly string[]) =>
    readSealed(sealOwner, caller.sub, () => readRows<PartRow>(caller, "parts", EDIT_PARTS_SELECT, ids, () => ({})), allOpened(ids));

  const readPersons = (caller: Caller, ids: readonly string[]) =>
    readSealed(
      sealOwner,
      caller.sub,
      () =>
        readRows<PersonRow>(caller, "persons", EDIT_PERSONS_SELECT, ids, (opened) => ({
          relationship: typeof opened.relationship === "string" ? opened.relationship : null,
        })),
      allOpened(ids),
    );

  /**
   * The suggestion, opened, or null when there is none. A suggestion the sweep has not reached has
   * no sealed name, and its description cannot be told from none: it is sealed first (readSealed).
   */
  const readSuggestion = (caller: Caller, id: string) =>
    readSealed(
      sealOwner,
      caller.sub,
      async () => {
        const found = await postgrest.select(caller.token, "part_suggestions", [
          ["select", SUGGESTION_CONFIRM_SELECT],
          ["id", `eq.${id}`],
          ["user_id", `eq.${caller.sub}`],
          ["limit", "1"],
        ]);
        if (found.length === 0) return null;
        return (await openRows(opener, { table: "part_suggestions", text: ["name", "description"] }, caller.sub, found[0])) as {
          name?: unknown;
          description?: unknown;
        };
      },
      (suggestion) => suggestion === null || typeof suggestion.name === "string",
    );

  const renamePart: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["name"]);
    const raw = optionalString(body, "name");
    const name = editName(raw, "empty_part_name");
    return sealed(caller, async (keys) => {
        const row = (await readParts(caller, [id as string])).get(id as string);
        if (!row) throw refused("part_not_found");
        const vk = requireKeys(keys, row.keyVersion);
        const aliases = renamedAliases(row, canonicalizeName(name));
        const rows = await rpc(caller, "rename_part_sealed", {
          p_part_id: id,
          p_name: raw,
          p_key_version: vk.version,
          p_name_enc: bytea(vk.sealText({ table: "parts", column: "name" }, name)),
          p_name_bidx: bytea(vk.bidx("parts.name", name)),
          p_name_bidxs: keys.bidxs("parts.name", name).map((b) => bytea(b)),
          p_name_aliases_enc: bytea(vk.sealText({ table: "parts", column: "name_aliases" }, JSON.stringify(aliases))),
          p_alias_bidx: aliasIndexes(vk, "parts.name", aliases),
          p_name_aliases: aliases,
        });
        return renameRow(rows, "collision_part_id");
    });
  };

  const mergeParts: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["secondary_id", "name", "description"]);
    const secondary = secondaryId(body);
    const rawName = optionalString(body, "name");
    const description = optionalString(body, "description");
    if (secondary === id) throw refused("cannot_merge_self");
    const plainArgs = { p_primary_part_id: id, p_secondary_part_id: secondary, p_name: rawName, p_description: description };
    return sealed(caller, async (keys) => {
        const rows = await readParts(caller, [id as string, secondary]);
        const p = rows.get(id as string);
        const s = rows.get(secondary);
        if (!p || !s) throw refused("part_not_found");
        const mergedName = normalizeEditName(rawName) || p.name;
        const mergedCanonical = canonicalizeName(mergedName);
        if (mergedCanonical === "") throw refused("invalid_part_name");
        const vk = requireKeys(keys, p.keyVersion, s.keyVersion);
        const aliases = mergedPartAliases(p, s, mergedCanonical);
        const givenDescription = normalizeMergeDescription(description);
        const merged = await rpc(caller, "merge_parts_sealed", {
          ...plainArgs,
          p_key_version: vk.version,
          p_name_enc: bytea(vk.sealText({ table: "parts", column: "name" }, mergedName)),
          p_name_bidx: bytea(vk.bidx("parts.name", mergedName)),
          p_name_bidxs: keys.bidxs("parts.name", mergedName).map((b) => bytea(b)),
          p_name_aliases_enc: bytea(vk.sealText({ table: "parts", column: "name_aliases" }, JSON.stringify(aliases))),
          p_alias_bidx: aliasIndexes(vk, "parts.name", aliases),
          p_description_enc: bytea(vk.sealText({ table: "parts", column: "description" }, givenDescription)),
          p_entry_part_name_enc: bytea(vk.sealText({ table: "entry_parts", column: "name" }, mergedName)),
          p_name_aliases: aliases,
          // The survivor's name as read: with no merged name given, the one the mentions' ciphertext
          // is of. The RPC refuses with stale_name unless it is still the survivor's name under the lock.
          p_survivor_name: p.name,
        });
        return { id: returnedUuid(merged) };
    });
  };

  const confirmPartSuggestion: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["name"]);
    const raw = optionalString(body, "name");
    if (raw !== null) editName(raw, "empty_part_name");
    return sealed(caller, async (keys) => {
        const suggestion = await readSuggestion(caller, id as string);
        if (suggestion === null) throw refused("suggestion_not_found");
        const name = raw !== null ? normalizeEditName(raw) : typeof suggestion.name === "string" ? suggestion.name : null;
        if (name === null || canonicalizeName(name) === "") throw refused("invalid_part_name");
        const description = typeof suggestion.description === "string" ? suggestion.description : null;
        const confirmUnder = (vk: VersionKeys) =>
          rpc(caller, "confirm_part_suggestion_sealed", {
            p_suggestion_id: id,
            p_name: raw,
            p_key_version: vk.version,
            p_name_enc: bytea(vk.sealText({ table: "parts", column: "name" }, name)),
            p_name_bidx: bytea(vk.bidx("parts.name", name)),
            p_name_bidxs: keys.bidxs("parts.name", name).map((b) => bytea(b)),
            p_description_enc: bytea(vk.sealText({ table: "parts", column: "description" }, description)),
            // A part the confirm creates has no aliases; sealed here so it can be renamed at once.
            p_name_aliases_enc: bytea(vk.sealText({ table: "parts", column: "name_aliases" }, "[]")),
          });
        // The part it lands on is found under the account lock, by the SQL's own precedence, and the
        // form must be sealed under that part's version. A new part takes the current one, so that is
        // tried first. A part sealed before a rotation answers stale_key_version under it: each older
        // version the keyring holds is tried in turn, and the SQL's match decides which goes through.
        // Every version stale is a race, retried once by sealedWrite as for every sealed form.
        const current = requireKeys(keys);
        let stale: VaultHttpError | null = null;
        for (const vk of [current, ...olderVersions(keys, current.version)]) {
          try {
            return { id: returnedUuid(await confirmUnder(vk)) };
          } catch (err) {
            if (!(err instanceof VaultHttpError) || err.code !== "stale_key_version") throw err;
            stale = err;
          }
        }
        throw stale;
    });
  };

  const renamePerson: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["name"]);
    const raw = optionalString(body, "name");
    const name = editName(raw, "empty_person_name");
    return sealed(caller, async (keys) => {
        const row = (await readPersons(caller, [id as string])).get(id as string);
        if (!row) throw refused("person_not_found");
        const vk = requireKeys(keys, row.keyVersion);
        const aliases = renamedAliases(row, canonicalizeName(name));
        const rows = await rpc(caller, "rename_person_sealed", {
          p_person_id: id,
          p_name: raw,
          p_key_version: vk.version,
          p_name_enc: bytea(vk.sealText({ table: "persons", column: "name" }, name)),
          p_name_bidx: bytea(vk.bidx("persons.name", name)),
          p_name_bidxs: keys.bidxs("persons.name", name).map((b) => bytea(b)),
          p_name_aliases_enc: bytea(vk.sealText({ table: "persons", column: "name_aliases" }, JSON.stringify(aliases))),
          p_alias_bidx: aliasIndexes(vk, "persons.name", aliases),
          p_entry_person_name_enc: bytea(vk.sealText({ table: "entry_persons", column: "name" }, name)),
          p_name_aliases: aliases,
        });
        return renameRow(rows, "collision_person_id");
    });
  };

  const mergePersons: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["secondary_id", "summary"]);
    const secondary = secondaryId(body);
    const summary = optionalString(body, "summary");
    if (secondary === id) throw refused("cannot_merge_self");
    const plainArgs = { p_primary_person_id: id, p_secondary_person_id: secondary, p_summary: summary };
    return sealed(caller, async (keys) => {
        const rows = await readPersons(caller, [id as string, secondary]);
        const p = rows.get(id as string);
        const s = rows.get(secondary);
        if (!p || !s) throw refused("person_not_found");
        const vk = requireKeys(keys, p.keyVersion, s.keyVersion);
        const aliases = mergedPersonAliases(p, s);
        const merged = await rpc(caller, "merge_persons_sealed", {
          ...plainArgs,
          p_key_version: vk.version,
          p_name_aliases_enc: bytea(vk.sealText({ table: "persons", column: "name_aliases" }, JSON.stringify(aliases))),
          p_alias_bidx: aliasIndexes(vk, "persons.name", aliases),
          p_summary_enc: bytea(vk.sealText({ table: "persons", column: "summary" }, normalizeMergeSummary(summary))),
          p_entry_person_name_enc: bytea(vk.sealText({ table: "entry_persons", column: "name" }, p.name)),
          p_name_aliases: aliases,
          // The plaintext that ciphertext is of: the RPC refuses with stale_name unless it is still
          // the survivor's name under the lock (a rename by case alone keeps the aliases).
          p_survivor_name: p.name,
        });
        return { id: returnedUuid(merged) };
    });
  };

  const deletePart: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, []);
    await rpc(caller, "delete_part", { p_part_id: id });
    return {};
  };

  const deletePerson: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, []);
    await rpc(caller, "delete_person", { p_person_id: id });
    return {};
  };

  const undoMerge: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, []);
    return { id: returnedUuid(await rpc(caller, "undo_merge", { p_merge_id: id })) };
  };

  return { renamePart, mergeParts, deletePart, undoMerge, confirmPartSuggestion, renamePerson, mergePersons, deletePerson };
}
