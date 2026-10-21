/**
 * The vault's name-edit routes (GOO-1145 PR4c, decision 031 step 10). Dark: registered behind
 * VAULT_ENABLED like every vault route, and called by no client until the app moves to the vault
 * (GOO-1034).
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
 * the edit touches, and send the sealed forms with the plaintext: the new name sealed and indexed
 * under the row's own key version, its probes under every live version, and the alias list the SQL
 * will compute (name-forms.ts), sealed, indexed and sent as plaintext for the RPC's stale_aliases
 * check; a merge also sends the survivor's name as it read it (the one the moved mentions' ciphertext
 * is of when no merged name is given), for the RPC's stale_name check. SQL still writes every plaintext column. undo_merge, delete_part and
 * delete_person write nothing from client input and pass through.
 *
 * A sealed edit the RPC refuses as stale (40001 stale_key_version, stale_aliases or stale_name: a
 * write landed between the read and the RPC's account lock, or a collation edge in name-forms.ts) is read and
 * tried again once, then sent as plaintext through the RPC's plaintext twin, logged by code. So is
 * every edit while keys are off or cannot be had: the seal guard drops the stale sealed copies and
 * the sealer reseals them, as for an app call today. That fallback ends with the plaintext columns
 * at step 15.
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
import { refused } from "./refusals.ts";
import { onlyKeys, optionalString, UUID, uuidOrInvalid } from "./write-bodies.ts";
import type { WriteAction, WriteContext } from "./writes.ts";
import { EXPECTED_CALLER_HEADER } from "./writes.ts";

/** Sealed attempts before the plaintext twin: the first, and one after a fresh read. */
export const SEALED_ATTEMPTS = 2;
const STALE_CODES: ReadonlySet<string> = new Set(["stale_key_version", "stale_aliases", "stale_name"]);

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
  /** Opens a suggestion's or a person's sealed-only values; the sealed codec while sealing is on. */
  readonly opener: FieldCodec;
  readonly loadKeys: (userId: string) => Promise<NameKeys>;
  readonly log: VaultLog;
  /** The fallback after the retry writes plaintext without its sealed copy: reported, by code alone. */
  readonly report: VaultReport;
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

/** A bytea as PostgREST takes it in JSON. */
function bytea(value: Buffer | null): string | null {
  return value === null ? null : `\\x${value.toString("hex")}`;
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
  const { postgrest, opener, loadKeys, log, report } = deps;

  function rpc(caller: Caller, fn: string, args: Args): Promise<unknown> {
    return postgrest.rpc(caller.token, fn, args, { [EXPECTED_CALLER_HEADER]: caller.sub });
  }

  async function readParts(caller: Caller, ids: readonly string[]): Promise<Map<string, PartRow>> {
    const rows = await postgrest.select(caller.token, "parts", [
      ["select", "id,name,canonical_name,name_aliases,key_version"],
      ["id", `in.(${ids.join(",")})`],
      ["user_id", `eq.${caller.sub}`],
    ]);
    const out = new Map<string, PartRow>();
    for (const raw of rows as Record<string, unknown>[]) {
      const aliases = stringList(raw.name_aliases);
      if (typeof raw.id !== "string" || typeof raw.name !== "string" || typeof raw.canonical_name !== "string" || !aliases) {
        continue;
      }
      out.set(raw.id, { name: raw.name, canonicalName: raw.canonical_name, aliases, keyVersion: keyVersionOf(raw.key_version) });
    }
    return out;
  }

  async function readPersons(caller: Caller, ids: readonly string[]): Promise<Map<string, PersonRow>> {
    const rows = await postgrest.select(caller.token, "persons", [
      ["select", "id,name,canonical_name,name_aliases,relationship,relationship_enc,key_version"],
      ["id", `in.(${ids.join(",")})`],
      ["user_id", `eq.${caller.sub}`],
    ]);
    const out = new Map<string, PersonRow>();
    for (const raw of rows as Record<string, unknown>[]) {
      const aliases = stringList(raw.name_aliases);
      if (typeof raw.id !== "string" || typeof raw.name !== "string" || typeof raw.canonical_name !== "string" || !aliases) {
        continue;
      }
      // A relationship may be sealed-only; opening it drops key_version from the copy, so read it first.
      const keyVersion = keyVersionOf(raw.key_version);
      const opened = (await openRows(opener, { table: "persons", text: ["relationship"] }, caller.sub, raw)) as {
        relationship?: unknown;
      };
      const relationship = typeof opened.relationship === "string" ? opened.relationship : null;
      out.set(raw.id, { name: raw.name, canonicalName: raw.canonical_name, aliases, keyVersion, relationship });
    }
    return out;
  }

  /**
   * The sealed call, read afresh and tried again once when the RPC finds it stale, else the plaintext
   * twin. `sealed` answers null when it cannot seal (keys off or unloaded, the row not readable): the
   * twin then gives the RPC's own answer, its not-found refusal included.
   */
  async function sealedOrPlain<T>(
    caller: Caller,
    sealed: (keys: NameKeys) => Promise<T | null>,
    plain: () => Promise<T>,
  ): Promise<T> {
    const keys = await loadKeys(caller.sub);
    try {
      if (keys.version === null) return await plain();
      let stale: string | null = null;
      for (let attempt = 0; attempt < SEALED_ATTEMPTS; attempt += 1) {
        try {
          const result = await sealed(keys);
          if (result === null) return await plain();
          return result;
        } catch (err) {
          if (!(err instanceof VaultHttpError) || !STALE_CODES.has(err.code)) throw err;
          stale = err.code;
        }
      }
      // The first stale is an expected race; a second one gives up the sealed copy, which matters
      // once step 15 has dropped the plaintext, so it is reported as well as logged.
      log("name_edit_plaintext_fallback", { uid: caller.sub, code: stale ?? "stale" });
      report(stale ?? "stale");
      return await plain();
    } finally {
      keys.release();
    }
  }

  /** The keys for a row's own version, else the current one; null when they are not loaded. */
  function keysFor(keys: NameKeys, ...rowVersions: (number | null)[]): VersionKeys | null {
    const version = rowVersions.find((v) => v !== null) ?? keys.version;
    return version === null || version === undefined ? null : keys.at(version);
  }

  const renamePart: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["name"]);
    const raw = optionalString(body, "name");
    const name = editName(raw, "empty_part_name");
    const plain = async () => renameRow(await rpc(caller, "rename_part", { p_part_id: id, p_name: raw }), "collision_part_id");
    return sealedOrPlain(
      caller,
      async (keys) => {
        const row = (await readParts(caller, [id as string])).get(id as string);
        if (!row) return null;
        const vk = keysFor(keys, row.keyVersion);
        if (vk === null) return null;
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
      },
      plain,
    );
  };

  const mergeParts: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["secondary_id", "name", "description"]);
    const secondary = secondaryId(body);
    const rawName = optionalString(body, "name");
    const description = optionalString(body, "description");
    if (secondary === id) throw refused("cannot_merge_self");
    const plainArgs = { p_primary_part_id: id, p_secondary_part_id: secondary, p_name: rawName, p_description: description };
    const plain = async () => ({ id: returnedUuid(await rpc(caller, "merge_parts", plainArgs)) });
    return sealedOrPlain(
      caller,
      async (keys) => {
        const rows = await readParts(caller, [id as string, secondary]);
        const p = rows.get(id as string);
        const s = rows.get(secondary);
        if (!p || !s) return null;
        const mergedName = normalizeEditName(rawName) || p.name;
        const mergedCanonical = canonicalizeName(mergedName);
        if (mergedCanonical === "") return null;
        const vk = keysFor(keys, p.keyVersion, s.keyVersion);
        if (vk === null) return null;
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
      },
      plain,
    );
  };

  const confirmPartSuggestion: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["name"]);
    const raw = optionalString(body, "name");
    if (raw !== null) editName(raw, "empty_part_name");
    const plain = async () => ({
      id: returnedUuid(await rpc(caller, "confirm_part_suggestion", { p_suggestion_id: id, p_name: raw })),
    });
    return sealedOrPlain(
      caller,
      async (keys) => {
        const found = await postgrest.select(caller.token, "part_suggestions", [
          ["select", "id,name,name_enc,description,description_enc,key_version"],
          ["id", `eq.${id}`],
          ["user_id", `eq.${caller.sub}`],
          ["limit", "1"],
        ]);
        if (found.length === 0) return null;
        const suggestion = (await openRows(
          opener,
          { table: "part_suggestions", text: ["name", "description"] },
          caller.sub,
          found[0],
        )) as { name?: unknown; description?: unknown };
        const name = raw !== null ? normalizeEditName(raw) : typeof suggestion.name === "string" ? suggestion.name : null;
        if (name === null || canonicalizeName(name) === "") return null;
        // The part it lands on is found under the account lock; the current version, and a stale
        // refusal takes the plaintext path when that part is under another.
        const vk = keysFor(keys);
        if (vk === null) return null;
        const description = typeof suggestion.description === "string" ? suggestion.description : null;
        const part = await rpc(caller, "confirm_part_suggestion_sealed", {
          p_suggestion_id: id,
          p_name: raw,
          p_key_version: vk.version,
          p_name_enc: bytea(vk.sealText({ table: "parts", column: "name" }, name)),
          p_name_bidx: bytea(vk.bidx("parts.name", name)),
          p_name_bidxs: keys.bidxs("parts.name", name).map((b) => bytea(b)),
          p_description_enc: bytea(vk.sealText({ table: "parts", column: "description" }, description)),
        });
        return { id: returnedUuid(part) };
      },
      plain,
    );
  };

  const renamePerson: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["name"]);
    const raw = optionalString(body, "name");
    const name = editName(raw, "empty_person_name");
    const plain = async () =>
      renameRow(await rpc(caller, "rename_person", { p_person_id: id, p_name: raw }), "collision_person_id");
    return sealedOrPlain(
      caller,
      async (keys) => {
        const row = (await readPersons(caller, [id as string])).get(id as string);
        if (!row) return null;
        const vk = keysFor(keys, row.keyVersion);
        if (vk === null) return null;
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
      },
      plain,
    );
  };

  const mergePersons: WriteAction = async ({ caller, body, id }) => {
    onlyKeys(body, ["secondary_id", "summary"]);
    const secondary = secondaryId(body);
    const summary = optionalString(body, "summary");
    if (secondary === id) throw refused("cannot_merge_self");
    const plainArgs = { p_primary_person_id: id, p_secondary_person_id: secondary, p_summary: summary };
    const plain = async () => ({ id: returnedUuid(await rpc(caller, "merge_persons", plainArgs)) });
    return sealedOrPlain(
      caller,
      async (keys) => {
        const rows = await readPersons(caller, [id as string, secondary]);
        const p = rows.get(id as string);
        const s = rows.get(secondary);
        if (!p || !s) return null;
        const vk = keysFor(keys, p.keyVersion, s.keyVersion);
        if (vk === null) return null;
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
      },
      plain,
    );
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
