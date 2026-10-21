import { sql } from "../../db.ts";

/**
 * A PostgREST stand-in for the vault's integration tests: `fetch` over the local database, running
 * the SQL PostgREST would run as `authenticated` with the caller's claims. An RPC's JSON arguments
 * are cast to the function's own argument types; a select takes `select`, `limit` and `eq.`/`in.()`
 * filters. Errors come back as PostgREST prints them: `{code, message}` with a non-2xx status.
 */

const IDENT = /^[a-z_][a-z0-9_]*$/;

export function postgrestOverSql(userId: string): typeof fetch {
  const asUser = async <T>(run: (tx: typeof sql) => Promise<T>): Promise<T> =>
    (await sql.begin(async (tx) => {
      // The app claim the custom access token hook adds (GOO-856): the app-scoped RPCs require it.
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: userId, role: "authenticated", app: "goodparts" })}, true)`;
      await tx`select set_config('role', 'authenticated', true)`;
      return run(tx as unknown as typeof sql);
    })) as T;

  async function rpc(fn: string, args: Record<string, unknown>): Promise<unknown> {
    if (!IDENT.test(fn)) throw new Error("bad fn");
    // The IN arguments only: proargnames also lists a table function's OUT columns.
    const [sig] = await sql<{ args: string; retset: boolean }[]>`
      select pg_get_function_identity_arguments(oid) as args, proretset as retset from pg_proc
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
        : type === "jsonb"
          ? `${name} => ($1::jsonb -> '${name}')`
          : `${name} => ($1::jsonb ->> '${name}')::${type}`;
    });
    const rows = await asUser((tx) =>
      // As json, serialised once: a pre-encoded string would arrive double-encoded.
      tx.unsafe(`select coalesce(jsonb_agg(to_jsonb(r)), '[]') as out from public.${fn}(${casts.join(", ")}) r`, [
        tx.json(args as Parameters<typeof tx.json>[0]),
      ]),
    );
    const out = (rows[0] as unknown as { out: unknown[] }).out;
    // A function returning one value gives it bare, a jsonb object included; a set gives its rows.
    if (!sig?.retset) return out[0] ?? null;
    return out;
  }

  async function select(table: string, params: URLSearchParams): Promise<unknown[]> {
    const cols = (params.get("select") ?? "").split(",");
    if (!IDENT.test(table) || !cols.every((c) => IDENT.test(c))) throw new Error("bad select");
    const where: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of params.entries()) {
      if (key === "select" || key === "limit") continue;
      if (!IDENT.test(key)) throw new Error("bad filter");
      if (value.startsWith("in.(")) {
        values.push(value.slice(4, -1).split(","));
        where.push(`${key} = any($${values.length}::text[]::${key === "id" ? "uuid" : "text"}[])`);
      } else if (value.startsWith("eq.")) {
        values.push(value.slice(3));
        where.push(`${key}::text = $${values.length}`);
      } else throw new Error("bad filter op");
    }
    const limit = params.get("limit");
    const rows = await asUser((tx) =>
      tx.unsafe(
        `select to_jsonb(t) as row from (select ${cols.join(",")} from public.${table}` +
          `${where.length > 0 ? ` where ${where.join(" and ")}` : ""}${limit ? ` limit ${Number(limit)}` : ""}) t`,
        values as never[],
      ),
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
