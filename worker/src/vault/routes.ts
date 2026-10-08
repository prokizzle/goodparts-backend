/**
 * The vault's read routes and export (decision 031, step 7). Not wired to any client: the app
 * moves to these in step 13.
 *
 *   GET  /vault/v1/entries          feed, newest first          ?limit&cursor
 *   GET  /vault/v1/entries/:id      one entry, its parts and persons
 *   GET  /vault/v1/parts            by frequency                ?limit&cursor
 *   GET  /vault/v1/persons          by frequency                ?limit&cursor
 *   GET  /vault/v1/insights         active, newest first        ?limit&cursor
 *   GET  /vault/v1/prompts          open, by priority           ?limit&cursor
 *   GET  /vault/v1/visits           list_visits RPC             ?limit&part_id&kind
 *   POST /vault/v1/export           export_account_data RPC     body: {} or empty
 *
 * Order per request: per-IP bucket, route match (an unknown path is the same bare 404 as any
 * unknown worker route), body checks, bearer verification, per-`sub` bucket (and the export
 * bucket), parameter validation, then one fixed PostgREST call with the caller's own JWT.
 *
 * Lambda-ready: the handler takes a plain request and returns a plain response; http.ts is
 * the thin node:http adapter.
 */
import { bearerToken, type TokenVerifier } from "./auth.ts";
import { type FieldCodec, openRows } from "./codec.ts";
import { type CursorKind, decodeCursor, encodeCursor } from "./cursor.ts";
import { invalidRequest, type VaultErrorCode, VaultHttpError } from "./errors.ts";
import { parseLimit, VAULT_LIMITS, type VaultLimiters } from "./limits.ts";
import type { VaultLog } from "./log.ts";
import type { PostgrestClient } from "./postgrest.ts";
import {
  ENTRIES_QUERY,
  ENTRY_SHAPE,
  entryDetailParams,
  INSIGHTS_QUERY,
  type ListQuery,
  listParams,
  PARTS_QUERY,
  PERSONS_QUERY,
  PROMPTS_QUERY,
  VISIT_KINDS,
  VISIT_SHAPE,
} from "./queries.ts";

export interface VaultRequest {
  readonly method: string;
  /** Path and query, as the request line carried them. */
  readonly url: string;
  /** Header names lowercase, as node:http and API Gateway v2 both give them. */
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
  /** The client address, for the pre-auth bucket. */
  readonly ip: string;
}

export interface VaultResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface VaultDeps {
  readonly verify: TokenVerifier;
  readonly postgrest: PostgrestClient;
  readonly codec: FieldCodec;
  readonly limiters: VaultLimiters;
  readonly now: () => number;
  readonly log: VaultLog;
}

/** The header `assert_expected_caller()` reads (apps/goodparts/src/supabase/expectedCaller.ts). */
const EXPECTED_CALLER_HEADER = "x-goodparts-expected-uid";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Caller {
  readonly sub: string;
  readonly token: string;
}

interface Context {
  readonly caller: Caller;
  readonly params: URLSearchParams;
  readonly nowIso: string;
}

type Action = (ctx: Context) => Promise<unknown>;

interface Route {
  readonly method: "GET" | "POST";
  /** Query parameters this route reads; any other is 400. */
  readonly params: readonly string[];
  readonly action: Action;
  readonly export?: boolean;
}

const BASE_HEADERS = { "cache-control": "no-store" } as const;

function respond(status: number, body: unknown, extra: Record<string, string> = {}): VaultResponse {
  return {
    status,
    headers: { ...BASE_HEADERS, "content-type": "application/json", ...extra },
    body: JSON.stringify(body),
  };
}

function refusal(status: number, code: VaultErrorCode, extra: Record<string, string> = {}): VaultResponse {
  return respond(status, { error: code }, extra);
}

/** The same bare 404 as the worker's fallback for any unknown route. */
const BARE_NOT_FOUND: VaultResponse = { status: 404, headers: {}, body: "" };

function singleParam(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  if (values.length > 1) throw invalidRequest();
  return values[0] ?? null;
}

function checkParams(params: URLSearchParams, allowed: readonly string[]): void {
  for (const key of new Set(params.keys())) {
    if (!allowed.includes(key)) throw invalidRequest();
    singleParam(params, key);
  }
}

export function createVaultHandler(deps: VaultDeps): (req: VaultRequest) => Promise<VaultResponse> {
  const { postgrest, codec } = deps;

  function list<K extends CursorKind>(query: ListQuery<K>): Action {
    return async ({ caller, params, nowIso }) => {
      const limit = parseLimit(singleParam(params, "limit"));
      const rawCursor = singleParam(params, "cursor");
      const cursor = rawCursor === null ? null : decodeCursor(query.cursorKind, rawCursor);
      const rows = await postgrest.select(caller.token, query.table, listParams(query, caller.sub, limit, cursor, nowIso));
      const page = rows.slice(0, limit);
      let nextCursor: string | null = null;
      if (rows.length > limit) {
        const last = page[page.length - 1];
        const key = typeof last === "object" && last !== null ? query.keyOf(last as Record<string, unknown>) : null;
        if (key === null) throw new VaultHttpError(502, "upstream_rejected");
        nextCursor = encodeCursor(query.cursorKind, key);
      }
      return { items: await openRows(codec, query.shape, caller.sub, page), next_cursor: nextCursor };
    };
  }

  function entryDetail(id: string): Action {
    return async ({ caller }) => {
      const rows = await postgrest.select(caller.token, "entries", entryDetailParams(caller.sub, id));
      if (rows.length === 0) throw new VaultHttpError(404, "not_found");
      return { entry: await openRows(codec, ENTRY_SHAPE, caller.sub, rows[0]) };
    };
  }

  const visits: Action = async ({ caller, params }) => {
    const limit = parseLimit(singleParam(params, "limit"));
    const partId = singleParam(params, "part_id");
    if (partId !== null && !UUID.test(partId)) throw invalidRequest();
    const kind = singleParam(params, "kind");
    if (kind !== null && !(VISIT_KINDS as readonly string[]).includes(kind)) throw invalidRequest();
    const rows = await postgrest.rpc(
      caller.token,
      "list_visits",
      { p_part_id: partId?.toLowerCase() ?? null, p_limit: limit, p_kind: kind },
      { [EXPECTED_CALLER_HEADER]: caller.sub },
    );
    if (!Array.isArray(rows)) throw new VaultHttpError(502, "upstream_rejected");
    // list_visits has no cursor; one page of up to `limit` (the RPC itself caps at 200).
    return { items: await openRows(codec, VISIT_SHAPE, caller.sub, rows), next_cursor: null };
  };

  const exportAccount: Action = async ({ caller }) =>
    postgrest.rpc(caller.token, "export_account_data", {}, { [EXPECTED_CALLER_HEADER]: caller.sub });

  const listRoutes: Readonly<Record<string, Route>> = {
    "/vault/v1/entries": { method: "GET", params: ["limit", "cursor"], action: list(ENTRIES_QUERY) },
    "/vault/v1/parts": { method: "GET", params: ["limit", "cursor"], action: list(PARTS_QUERY) },
    "/vault/v1/persons": { method: "GET", params: ["limit", "cursor"], action: list(PERSONS_QUERY) },
    "/vault/v1/insights": { method: "GET", params: ["limit", "cursor"], action: list(INSIGHTS_QUERY) },
    "/vault/v1/prompts": { method: "GET", params: ["limit", "cursor"], action: list(PROMPTS_QUERY) },
    "/vault/v1/visits": { method: "GET", params: ["limit", "part_id", "kind"], action: visits },
    "/vault/v1/export": { method: "POST", params: [], action: exportAccount, export: true },
  };

  /** The route for a path, or null; `:id` must be a uuid (400 otherwise). */
  function match(path: string): Route | null {
    const fixed = Object.hasOwn(listRoutes, path) ? listRoutes[path] : undefined;
    if (fixed) return fixed;
    const detail = /^\/vault\/v1\/entries\/([^/]+)$/.exec(path);
    if (!detail?.[1]) return null;
    const id = detail[1];
    return {
      method: "GET",
      params: [],
      action: async (ctx) => {
        if (!UUID.test(id)) throw invalidRequest();
        return entryDetail(id.toLowerCase())(ctx);
      },
    };
  }

  function checkBody(req: VaultRequest, route: Route): void {
    if (Buffer.byteLength(req.body, "utf8") > VAULT_LIMITS.maxBodyBytes) {
      throw new VaultHttpError(413, "payload_too_large");
    }
    if (req.body === "") return;
    if (route.method === "GET") throw invalidRequest();
    const contentType = req.headers["content-type"];
    if (typeof contentType !== "string" || !/^application\/json(\s*;.*)?$/i.test(contentType)) throw invalidRequest();
    let parsed: unknown;
    try {
      parsed = JSON.parse(req.body);
    } catch {
      throw invalidRequest();
    }
    // Export takes no arguments: the account is the caller's, from the verified token.
    const emptyObject =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && Object.keys(parsed).length === 0;
    if (!emptyObject) throw invalidRequest();
  }

  async function authenticate(req: VaultRequest): Promise<Caller> {
    const token = bearerToken(req.headers.authorization);
    if (token === null) throw new VaultHttpError(401, "not_authenticated");
    const result = await deps.verify(token);
    if (!result.ok) {
      if (result.status === 403) deps.log("vault_auth_method_refused", { code: result.error });
      if (result.status === 503) deps.log("vault_auth_unavailable", { code: result.error });
      throw new VaultHttpError(result.status, result.error);
    }
    return { sub: result.user.sub, token };
  }

  function limited(retryAfterSeconds: number): VaultHttpError & { retryAfter: number } {
    return Object.assign(new VaultHttpError(429, "rate_limited"), { retryAfter: retryAfterSeconds });
  }

  async function handle(req: VaultRequest): Promise<VaultResponse> {
    let url: URL;
    try {
      url = new URL(req.url, "http://vault.invalid");
    } catch {
      return BARE_NOT_FOUND;
    }
    const ip = deps.limiters.perIp.take(req.ip);
    if (!ip.ok) throw limited(ip.retryAfterSeconds);

    const route = match(url.pathname);
    if (!route) return BARE_NOT_FOUND;
    if (req.method !== route.method) return refusal(405, "method_not_allowed", { allow: route.method });
    checkBody(req, route);

    const caller = await authenticate(req);
    const perSub = deps.limiters.perSub.take(caller.sub);
    if (!perSub.ok) throw limited(perSub.retryAfterSeconds);
    if (route.export) {
      const exp = deps.limiters.export.take(caller.sub);
      if (!exp.ok) throw limited(exp.retryAfterSeconds);
    }

    checkParams(url.searchParams, route.params);
    try {
      const body = await route.action({
        caller,
        params: url.searchParams,
        nowIso: new Date(deps.now()).toISOString(),
      });
      return respond(200, body);
    } catch (err) {
      // Never the error's message: it may quote a row, a name or a token.
      const known = err instanceof VaultHttpError ? err : new VaultHttpError(500, "internal");
      if (known.status >= 500) deps.log("vault_error", { uid: caller.sub, code: known.code });
      if (known.status === 410) deps.log("vault_gone", { uid: caller.sub, code: known.code });
      throw known;
    }
  }

  return async (req) => {
    try {
      return await handle(req);
    } catch (err) {
      if (err instanceof VaultHttpError) {
        const retryAfter = (err as { retryAfter?: number }).retryAfter;
        return refusal(err.status, err.code, retryAfter ? { "retry-after": String(retryAfter) } : {});
      }
      deps.log("vault_error", { code: "internal" });
      return refusal(500, "internal");
    }
  };
}
