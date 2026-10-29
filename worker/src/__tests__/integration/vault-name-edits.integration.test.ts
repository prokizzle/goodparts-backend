import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nameBlindIndex } from "../../crypto/blind-index.ts";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { openText, readKeyVersion, sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { sql } from "../../db.ts";
import { loadNameKeys, type NameKeyring } from "../../sealing/name-keys.ts";
import { createSealedCodec } from "../../vault/codec.ts";
import { createNameEditActions } from "../../vault/name-edits.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import type { WriteAction } from "../../vault/writes.ts";
import { FIXED_DEK } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";
import { postgrestOverSql } from "./postgrest-standin.ts";

/**
 * The vault's name edits against the real RPCs (GOO-1145 PR4c). The routes compute the alias list
 * the SQL will write (name-forms.ts) and the RPC refuses a sealed list that differs (stale_aliases);
 * here every edit must go through sealed, with no plaintext fallback, and leave sealed values that
 * open to what SQL wrote. PostgREST is stood in for by the SQL it would run: each call as the user,
 * its JSON arguments cast to the function's argument types. Synthetic names only.
 */

describeDb("the vault's name edits go through sealed against the real RPCs", () => {
  let fx: Fixture;
  let keys: KeySet;
  const logs: Array<Record<string, unknown>> = [];

  beforeEach(async () => {
    fx = await seedUser();
    keys = KeySet.fromDek(FIXED_DEK, fx.userId, 1);
    logs.length = 0;
  });
  afterEach(async () => teardown(fx));

  /** `rotated`: the key table rotated once since the rows were sealed, version 2 current. */
  function actions({ rotated = null as KeySet | null } = {}) {
    const byVersion = new Map<number, KeySet>([[1, keys], ...(rotated ? [[2, rotated] as const] : [])]);
    const ring: NameKeyring = {
      currentKeys: async () => rotated ?? keys,
      liveVersions: async () => [...byVersion.keys()].sort((a, b) => b - a),
      keysFor: async (_u, v) => {
        const found = byVersion.get(v);
        if (!found) throw new KeyNotFoundError(v);
        return found;
      },
    };
    return createNameEditActions({
      postgrest: new PostgrestClient({ supabaseUrl: "http://127.0.0.1", anonKey: "anon", fetch: postgrestOverSql(fx.userId) }),
      // The rows are read from their sealed values (step 15, P4): a real sealed codec over the test keys.
      opener: createSealedCodec({
        keysForField: async (_u: string, field: Uint8Array) => byVersion.get(readKeyVersion(field)) ?? keys,
      } as unknown as Parameters<typeof createSealedCodec>[0]),
      loadKeys: (userId) => loadNameKeys(userId, { enabled: true, keyring: ring }),
      log: (event, fields) => logs.push({ event, ...fields }),
      report: (code) => logs.push({ report: code }),
    });
  }

  const call = (action: WriteAction, id: string, body: Record<string, unknown>) =>
    action({ caller: { sub: fx.userId, token: "t" }, body, id, nowMs: 0 });

  /** A sealed JSON text array, as the sealer writes `name_aliases_enc`. */
  const sealedAliases = (table: "parts" | "persons", aliases: string[]) =>
    sealText(keys, { table, column: "name_aliases" }, JSON.stringify(aliases));

  // The rows carry their sealed values, as every production roster row does since the backfill
  // (0 unsealed names in prod on 2026-10-29): since step 15's P4 the vault reads them from
  // `name_enc` alone, so a plaintext-only row would be part_not_found.
  async function part(name: string, aliases: string[]): Promise<string> {
    const id = randomUUID();
    const nameEnc = sealText(keys, { table: "parts", column: "name" }, name);
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, name_aliases, frequency, name_enc, name_bidx, name_aliases_enc, key_version)
      values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', ${aliases}, 1,
              ${nameEnc}, ${nameBlindIndex(keys, "parts.name", name)}, ${sealedAliases("parts", aliases)}, 1)
    `;
    return id;
  }

  async function person(name: string, aliases: string[], relationship: string | null): Promise<string> {
    const id = randomUUID();
    const nameEnc = sealText(keys, { table: "persons", column: "name" }, name);
    const relationshipEnc = relationship === null ? null : sealText(keys, { table: "persons", column: "relationship" }, relationship);
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, name_aliases, relationship, frequency, name_enc, name_bidx, name_aliases_enc, relationship_enc, key_version)
      values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), ${aliases}, ${relationship}, 1,
              ${nameEnc}, ${nameBlindIndex(keys, "persons.name", name)}, ${sealedAliases("persons", aliases)}, ${relationshipEnc}, 1)
    `;
    return id;
  }

  async function entryWith(table: "entry_parts" | "entry_persons", column: "part_id" | "person_id", id: string, name: string) {
    const entry = randomUUID();
    await sql`insert into public.entries (id, user_id, status, transcript) values (${entry}, ${fx.userId}, 'enriched', 'a take')`;
    await sql`insert into ${sql(`public.${table}`)} (entry_id, ${sql(column)}, user_id, name) values (${entry}, ${id}, ${fx.userId}, ${name})`;
    return entry;
  }

  type NameRow = {
    name: string;
    name_aliases: string[];
    name_enc: Buffer;
    name_bidx: Buffer;
    name_aliases_enc: Buffer;
    alias_bidx: Buffer[];
    key_version: number;
  };

  /** The sealed name forms open to the plaintext; `name: false` for an edit that leaves the name alone. */
  function expectSealedNames(table: "parts" | "persons", row: NameRow, { name = true } = {}): void {
    expect(row.key_version).toBe(1);
    if (name) {
      expect(openText(keys, { table, column: "name" }, row.name_enc)).toBe(row.name);
      expect(row.name_bidx).toEqual(nameBlindIndex(keys, `${table}.name`, row.name));
    }
    const sealedAliases = JSON.parse(openText(keys, { table, column: "name_aliases" }, row.name_aliases_enc)) as string[];
    expect([...sealedAliases].sort()).toEqual([...row.name_aliases].sort());
    const expectedBidx = new Set(
      row.name_aliases.map((a) => nameBlindIndex(keys, `${table}.name`, a)?.toString("hex")).filter((h) => h !== undefined),
    );
    expect(new Set(row.alias_bidx.map((b) => b.toString("hex")))).toEqual(expectedBidx);
  }

  it("a part rename, with spellings that share a canonical and an alias that has none", async () => {
    const id = await part("Plain Rowan", ["Plain Sorrel", "plain sorrel", "!!", "Plain Tansy"]);
    const result = await call(actions().renamePart, id, { name: "  Plain Tansy " });
    expect(result).toMatchObject({ id, collision: false });
    expect(logs).toEqual([]);
    const [row] = await sql<NameRow[]>`select * from public.parts where id = ${id}`;
    expect(row?.name_aliases.sort()).toEqual(["!!", "Plain Rowan", "plain sorrel"].sort());
    expectSealedNames("parts", row as NameRow);
  });

  it("a part merge, the moved mention's name sealed", async () => {
    const primary = await part("Plain Aster", ["Plain Vale"]);
    const secondary = await part("Plain Basil", ["plain vale", "Plain Quill"]);
    const entry = await entryWith("entry_parts", "part_id", secondary, "Plain Basil");
    await call(actions().mergeParts, primary, { secondary_id: secondary, name: "Plain Aster Merged", description: "Merged text." });
    expect(logs).toEqual([]);
    const [row] = await sql<(NameRow & { description: string; description_enc: Buffer })[]>`select * from public.parts where id = ${primary}`;
    expectSealedNames("parts", row as NameRow);
    expect(openText(keys, { table: "parts", column: "description" }, row?.description_enc as Buffer)).toBe("Merged text.");
    const [mention] = await sql<{ name: string; name_enc: Buffer }[]>`select name, name_enc from public.entry_parts where entry_id = ${entry}`;
    expect(openText(keys, { table: "entry_parts", column: "name" }, mention?.name_enc as Buffer)).toBe(mention?.name);
  });

  it("a person rename, the mentions' name sealed", async () => {
    const id = await person("Plain Ansel", ["Plain Wren"], null);
    const entry = await entryWith("entry_persons", "person_id", id, "Plain Ansel");
    await call(actions().renamePerson, id, { name: "Plain Ansel Two" });
    expect(logs).toEqual([]);
    const [row] = await sql<NameRow[]>`select * from public.persons where id = ${id}`;
    expectSealedNames("persons", row as NameRow);
    const [mention] = await sql<{ name: string; name_enc: Buffer }[]>`select name, name_enc from public.entry_persons where entry_id = ${entry}`;
    expect(mention?.name).toBe("Plain Ansel Two");
    expect(openText(keys, { table: "entry_persons", column: "name" }, mention?.name_enc as Buffer)).toBe("Plain Ansel Two");
  });

  it("a person merge whose relationships conflict, the qualified names among the aliases", async () => {
    const primary = await person("Plain Sam", ["Plain Wren"], "friend");
    const secondary = await person("Plain Sam Two", ["Plain Wren", "Plain Yarrow"], "coworker");
    await call(actions().mergePersons, primary, { secondary_id: secondary, summary: " a summary " });
    expect(logs).toEqual([]);
    const [row] = await sql<(NameRow & { summary_enc: Buffer })[]>`select * from public.persons where id = ${primary}`;
    expect(row?.name_aliases).toEqual(expect.arrayContaining(["Plain Sam (friend)", "Plain Sam Two (coworker)"]));
    // The survivor keeps its name, sealed as the fixture seeded it.
    expectSealedNames("persons", row as NameRow);
    expect(openText(keys, { table: "persons", column: "summary" }, row?.summary_enc as Buffer)).toBe("a summary");
  });

  it("confirms a suggestion into a part sealed under an older live key version (Copilot on #1253)", async () => {
    // The part was sealed before a rotation; the suggestion after it, under version 2.
    const existing = await part("Plain Critic", []);
    const v2 = KeySet.fromDek(Uint8Array.from({ length: 32 }, (_, i) => 255 - i), fx.userId, 2);
    const entry = randomUUID();
    await sql`insert into public.entries (id, user_id, status, transcript) values (${entry}, ${fx.userId}, 'enriched', 'a take')`;
    const [imp] = await sql<{ id: string }[]>`
      insert into public.entry_imports (user_id, source_kind, entry_count) values (${fx.userId}, 'journal_export', 1) returning id
    `;
    const [run] = await sql<{ id: string }[]>`
      insert into public.part_suggestion_runs (user_id, source_kind, import_id, entry_count, extractor_version)
      values (${fx.userId}, 'journal_export', ${imp!.id}, 1, 'test') returning id
    `;
    const [suggestion] = await sql<{ id: string }[]>`
      insert into public.part_suggestions (run_id, user_id, source_kind, name, canonical_name, role_category, description,
                                           evidence, confidence, status, name_enc, name_bidx, description_enc, key_version)
      values (${run!.id}, ${fx.userId}, 'journal_export', 'Plain Critic', 'plain_critic', 'MANAGER', 'a synthetic description',
              ${JSON.stringify([{ entry_id: entry, quote: "plain quote" }])}::text::jsonb, 0.9, 'open',
              ${sealText(v2, { table: "part_suggestions", column: "name" }, "Plain Critic")},
              ${nameBlindIndex(v2, "part_suggestions.name", "Plain Critic")},
              ${sealText(v2, { table: "part_suggestions", column: "description" }, "a synthetic description")}, 2)
      returning id
    `;

    const result = await call(actions({ rotated: v2 }).confirmPartSuggestion, suggestion!.id, {});

    expect(result).toEqual({ id: existing });
    expect(logs).toEqual([]);
    const [row] = await sql<{ key_version: number; name_enc: Buffer }[]>`select key_version, name_enc from public.parts where id = ${existing}`;
    expect(row?.key_version).toBe(1);
    expect(openText(keys, { table: "parts", column: "name" }, row!.name_enc)).toBe("Plain Critic");
    const [link] = await sql<{ n: number }[]>`select count(*)::int as n from public.entry_parts where entry_id = ${entry} and part_id = ${existing}`;
    expect(link?.n).toBe(1);
  });
});
