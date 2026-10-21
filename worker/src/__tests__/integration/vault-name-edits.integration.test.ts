import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nameBlindIndex } from "../../crypto/blind-index.ts";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { openText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { sql } from "../../db.ts";
import { loadNameKeys, type NameKeyring } from "../../sealing/name-keys.ts";
import { plaintextCodec } from "../../vault/codec.ts";
import { createNameEditActions } from "../../vault/name-edits.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import type { WriteAction } from "../../vault/writes.ts";
import { FIXED_DEK } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * The vault's name edits against the real RPCs (GOO-1145 PR4c). The routes compute the alias list
 * the SQL will write (name-forms.ts) and the RPC refuses a sealed list that differs (stale_aliases);
 * here every edit must go through sealed, with no plaintext fallback, and leave sealed values that
 * open to what SQL wrote. PostgREST is stood in for by the SQL it would run: each call as the user,
 * its JSON arguments cast to the function's argument types. Synthetic names only.
 */

const IDENT = /^[a-z_][a-z0-9_]*$/;

/** A PostgREST stand-in: rpc and select as `authenticated` with the caller's claims. */
function postgrestOverSql(userId: string): typeof fetch {
  const asUser = async <T>(run: (tx: typeof sql) => Promise<T>): Promise<T> =>
    (await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: userId, role: "authenticated" })}, true)`;
      await tx`select set_config('role', 'authenticated', true)`;
      return run(tx as unknown as typeof sql);
    })) as T;

  async function rpc(fn: string, args: Record<string, unknown>): Promise<unknown> {
    // The IN arguments only: proargnames also lists a table function's OUT columns.
    const [sig] = await sql<{ args: string }[]>`
      select pg_get_function_identity_arguments(oid) as args from pg_proc
       where proname = ${fn} and pronamespace = 'public'::regnamespace and pronargs = ${Object.keys(args).length}
    `;
    const types = (sig?.args ?? "").split(", ").map((part) => {
      const space = part.indexOf(" ");
      return { name: part.slice(0, space), type: part.slice(space + 1) };
    });
    const casts = types.map(({ name, type }) => {
      if (!IDENT.test(name)) throw new Error("bad arg");
      return type.endsWith("[]")
        ? `${name} => (select array_agg(e) from jsonb_array_elements_text($1::jsonb -> '${name}') e)::${type}`
        : `${name} => ($1::jsonb ->> '${name}')::${type}`;
    });
    const rows = await asUser((tx) =>
      // As json, serialised once: a pre-encoded string would arrive double-encoded.
      tx.unsafe(`select coalesce(jsonb_agg(to_jsonb(r)), '[]') as out from public.${fn}(${casts.join(", ")}) r`, [tx.json(args as Parameters<typeof tx.json>[0])]),
    );
    const out = (rows[0] as unknown as { out: unknown[] }).out;
    // A scalar function gives one bare value (to_jsonb of a scalar); a table function gives its rows.
    const first = out[0];
    if (out.length === 1 && (first === null || typeof first !== "object")) return first;
    return out;
  }

  async function select(table: string, params: URLSearchParams): Promise<unknown[]> {
    const cols = (params.get("select") ?? "").split(",");
    if (!IDENT.test(table) || !cols.every((c) => IDENT.test(c))) throw new Error("bad select");
    const id = params.get("id") ?? "";
    const ids = id.startsWith("in.(") ? id.slice(4, -1).split(",") : [id.replace(/^eq\./, "")];
    const rows = await asUser((tx) =>
      tx.unsafe(`select to_jsonb(t) as row from (select ${cols.join(",")} from public.${table} where id = any($1::uuid[])) t`, [
        ids,
      ]),
    );
    return rows.map((r) => (r as unknown as { row: unknown }).row);
  }

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    try {
      const body = url.pathname.startsWith("/rest/v1/rpc/")
        ? await rpc(url.pathname.slice("/rest/v1/rpc/".length), JSON.parse(String(init?.body)))
        : await select(url.pathname.slice("/rest/v1/".length), url.searchParams);
      return new Response(JSON.stringify(body ?? null), { status: 200 });
    } catch (err) {
      const e = err as { code?: string; message?: string };
      return new Response(JSON.stringify({ code: e.code ?? "XX000", message: e.message ?? "error" }), { status: 400 });
    }
  }) as typeof fetch;
}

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

  function actions() {
    const ring: NameKeyring = {
      currentKeys: async () => keys,
      liveVersions: async () => [1],
      keysFor: async (_u, v) => {
        if (v !== 1) throw new KeyNotFoundError(v);
        return keys;
      },
    };
    return createNameEditActions({
      postgrest: new PostgrestClient({ supabaseUrl: "http://127.0.0.1", anonKey: "anon", fetch: postgrestOverSql(fx.userId) }),
      opener: plaintextCodec,
      loadKeys: (userId) => loadNameKeys(userId, { enabled: true, keyring: ring }),
      log: (event, fields) => logs.push({ event, ...fields }),
      report: (code) => logs.push({ report: code }),
    });
  }

  const call = (action: WriteAction, id: string, body: Record<string, unknown>) =>
    action({ caller: { sub: fx.userId, token: "t" }, body, id, nowMs: 0 });

  async function part(name: string, aliases: string[]): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, name_aliases, frequency)
      values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', ${aliases}, 1)
    `;
    return id;
  }

  async function person(name: string, aliases: string[], relationship: string | null): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, name_aliases, relationship, frequency)
      values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), ${aliases}, ${relationship}, 1)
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
    // The survivor keeps its name, and this one had no sealed name to keep.
    expectSealedNames("persons", row as NameRow, { name: false });
    expect(row?.name_enc).toBeNull();
    expect(openText(keys, { table: "persons", column: "summary" }, row?.summary_enc as Buffer)).toBe("a summary");
  });
});
