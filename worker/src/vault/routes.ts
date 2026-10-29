/**
 * The vault's routes: reads and export (decision 031, step 7), and writes (step 11, writes.ts).
 * Not wired to any client: the app moves to these in step 13.
 *
 *   GET  /vault/v1/entries          feed, newest first          ?limit&cursor
 *   GET  /vault/v1/entries/:id      one entry, its parts and persons
 *   GET  /vault/v1/parts            by frequency                ?limit&cursor
 *   GET  /vault/v1/persons          by frequency                ?limit&cursor
 *   GET  /vault/v1/insights         vault_insights RPC          ?limit&cursor (reads.ts)
 *   GET  /vault/v1/prompts          open, by priority           ?limit&cursor
 *   GET  /vault/v1/visits           vault_list_visits RPC       ?limit&part_id&kind (reads.ts)
 *   GET, the rest of the reads      see reads.ts                detail, appearances, findings, letters, ...
 *   POST /vault/v1/export           export_account_data_sealed  body: {} or empty (opened, export.ts)
 *   POST, the writes                see writes.ts               body: a JSON object
 *   POST, the name edits            see name-edits.ts           body: a JSON object
 *
 * Order per request: per-IP bucket, route match (an unknown path is the same bare 404 as any
 * unknown worker route), body checks, bearer verification, the account pin on a POST, per-`sub`
 * bucket (and the export or import bucket), parameter validation, then fixed PostgREST calls with
 * the caller's own JWT.
 *
 * The account pin (GOO-1168): a POST that names its account in `x-goodparts-expected-uid` and
 * whose token is another account's is refused with 409 `account_mismatch`, before any bucket is
 * spent or any body read. It is the server's half of the GOO-557 guard: the RPCs check the same
 * header, but the vault sends them the verified `sub`, never the client's header, so without this
 * a write queued under one account and sent with another's session would pass. A POST without the
 * header is refused the same way: every app build that calls the vault sends it.
 *
 * `admit` runs every step up to the body on the request line and headers alone: per-IP bucket,
 * route match, bearer verification and the per-`sub` bucket. http.ts calls it before reading any
 * body, so neither an unverified request nor a caller past its bucket makes the worker buffer a
 * write body (up to 4.5 MB for an import). The route's own bucket (import, export) is taken only
 * once http.ts has reserved the body's bytes (`takeRouteBucket`), so a client retrying a `busy`
 * answer does not spend its import allowance, and given back only when the body is then refused
 * unread as too large (`refundRouteBucket`). A timed-out or abandoned body keeps it spent. The handler is passed the admission and skips the steps
 * already done, so each bucket is spent at most once.
 *
 * Lambda-ready: the handler takes a plain request and returns a plain response; http.ts is
 * the thin node:http adapter.
 */
import { bearerToken, type TokenVerifier } from "./auth.ts";
import { type FieldCodec, openRows } from "./codec.ts";
import { type CursorKind, decodeCursor, encodeCursor } from "./cursor.ts";
import { invalidRequest, VaultHttpError } from "./errors.ts";
import { openExport } from "./export.ts";
import { maxBodyBytesFor, parseLimit, type VaultLimiters, vaultPathname } from "./limits.ts";
import type { SealOwner } from "./sealed-call.ts";
import type { VaultLog, VaultReport } from "./log.ts";
import type { PostgrestClient } from "./postgrest.ts";
import {
  ENTRIES_QUERY,
  ENTRY_SHAPE,
  entryDetailParams,
  type ListQuery,
  listParams,
  PARTS_QUERY,
  PERSONS_QUERY,
  PROMPTS_QUERY,
} from "./queries.ts";
import { createReadActions, type ReadAction } from "./reads.ts";
import { isJsonObject, type JsonObject, uuidOrInvalid } from "./write-bodies.ts";
import { loadNameKeys, type NameKeys } from "../sealing/name-keys.ts";
import { createNameEditActions } from "./name-edits.ts";
import { createWriteActions, EXPECTED_CALLER_HEADER, type WriteAction } from "./writes.ts";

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

/** The request line and headers: everything `admit` needs, read before the body. */
export type VaultHead = Omit<VaultRequest, "body">;

/** A request `admit` verified. Only admissions this handler issued are honoured. */
export interface Admission {
  readonly caller: Caller;
  readonly method: string;
  readonly url: string;
}

export type AdmitResult =
  | { readonly ok: true; readonly admission: Admission }
  | { readonly ok: false; readonly response: VaultResponse };

export interface VaultHandler {
  (req: VaultRequest, admission?: Admission): Promise<VaultResponse>;
  admit(head: VaultHead): Promise<AdmitResult>;
  /** Spend the admitted route's own bucket, or the 429 to answer. Null when it has none or it is spent. */
  takeRouteBucket(admission: Admission): VaultResponse | null;
  /** Give the route bucket back, if `takeRouteBucket` spent it. */
  refundRouteBucket(admission: Admission): void;
}

export interface VaultDeps {
  readonly verify: TokenVerifier;
  readonly postgrest: PostgrestClient;
  readonly codec: FieldCodec;
  /**
   * Opens the export's sealed values (GOO-1153, export.ts). The production vault passes a sealed
   * codec here while sealing is on, before its reads switch over; defaults to `codec`.
   */
  readonly exportCodec?: FieldCodec;
  /**
   * The caller's name keys for the name edits (GOO-1145, name-edits.ts); off while sealing is off.
   * Defaults to loadNameKeys. The edits open sealed-only values with `exportCodec`.
   */
  readonly nameKeys?: (userId: string) => Promise<NameKeys>;
  readonly limiters: VaultLimiters;
  readonly now: () => number;
  readonly log: VaultLog;
  /** Reports a plaintext fallback to Sentry by code (name-edits.ts). Defaults to nothing. */
  readonly report?: VaultReport;
  /**
   * Seals the caller's pending rows when a name edit needs one the sweep has not reached
   * (goodparts-b7f, sealed-call.ts readSealed). The worker passes sealUser; absent, nothing is sealed.
   */
  readonly sealOwner?: SealOwner;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Caller {
  readonly sub: string;
  readonly token: string;
}

interface Context {
  readonly caller: Caller;
  readonly params: URLSearchParams;
  readonly nowIso: string;
  readonly nowMs: number;
  /** The parsed body: `{}` for a read or an empty body. */
  readonly body: JsonObject;
}

type Action = (ctx: Context) => Promise<unknown>;
type Method = "GET" | "POST";

/** How a route takes a body: none (GET), `{}` or nothing (export), or a JSON object (a write). */
type BodyKind = "none" | "empty" | "object";

interface Route {
  /** Query parameters this route reads; any other is 400. */
  readonly params: readonly string[];
  readonly action: Action;
  readonly body: BodyKind;
  /** The extra per-`sub` bucket this route spends, beside the shared one. */
  readonly bucket?: "export" | "import";
}

type Routes = Partial<Record<Method, Route>>;

const BASE_HEADERS = { "cache-control": "no-store" } as const;

function respond(status: number, body: unknown, extra: Record<string, string> = {}): VaultResponse {
  return {
    status,
    headers: { ...BASE_HEADERS, "content-type": "application/json", ...extra },
    body: JSON.stringify(body),
  };
}

/** `{error}`, plus `detail` (`entry <n>`) for a refusal about one import entry. */
function refusal(err: VaultHttpError, extra: Record<string, string> = {}): VaultResponse {
  return respond(err.status, err.detail === undefined ? { error: err.code } : { error: err.code, detail: err.detail }, extra);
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

export function createVaultHandler(deps: VaultDeps): VaultHandler {
  const { postgrest, codec } = deps;
  const exportCodec = deps.exportCodec ?? codec;
  /** Admissions this handler issued, with their route and whether its bucket is spent. */
  const issued = new WeakMap<Admission, { readonly route: Route; routeBucketTaken: boolean }>();
  const loadKeys = deps.nameKeys ?? ((userId: string) => loadNameKeys(userId));
  const report = deps.report ?? (() => {});
  const writes = createWriteActions({ postgrest, codec, opener: exportCodec, loadKeys, log: deps.log, report });
  const names = createNameEditActions({
    postgrest,
    opener: exportCodec,
    loadKeys,
    log: deps.log,
    report,
    ...(deps.sealOwner ? { sealOwner: deps.sealOwner } : {}),
  });
  const reads = createReadActions(postgrest, codec);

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

  // The document with its sealed siblings (export_account_data_sealed), each sealed value opened
  // under the caller's key; a value that opens to nothing it can show is named (GOO-1153).
  const exportAccount: Action = async ({ caller }) => {
    const doc = await postgrest.rpc(caller.token, "export_account_data_sealed", {}, { [EXPECTED_CALLER_HEADER]: caller.sub });
    if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new VaultHttpError(502, "upstream_rejected");
    const { document, unreadable } = await openExport(exportCodec, caller.sub, doc as Record<string, unknown>);
    return unreadable.length === 0 ? document : { ...document, unreadable };
  };

  const read = (action: Action, params: readonly string[] = []): Route => ({ params, action, body: "none" });
  /** A read from reads.ts, given the path id when its pattern has one. */
  const readOf =
    (action: ReadAction, id: (() => string) | null = null) =>
    (ctx: Context) =>
      action({ caller: ctx.caller, params: ctx.params, id: id === null ? null : id() });
  const write = (action: WriteAction, bucket?: "import"): Route => ({
    params: [],
    action: (ctx) => action({ ...ctx, id: null }),
    body: "object",
    ...(bucket ? { bucket } : {}),
  });

  const fixedRoutes: Readonly<Record<string, Routes>> = {
    "/vault/v1/entries": { GET: read(list(ENTRIES_QUERY), ["limit", "cursor"]), POST: write(writes.submit) },
    "/vault/v1/entries/audio": { POST: write(writes.submitAudio) },
    "/vault/v1/parts": { GET: read(list(PARTS_QUERY), ["limit", "cursor"]) },
    "/vault/v1/persons": { GET: read(list(PERSONS_QUERY), ["limit", "cursor"]) },
    "/vault/v1/insights": { GET: read(readOf(reads.insights), ["limit", "cursor"]) },
    "/vault/v1/prompts": { GET: read(list(PROMPTS_QUERY), ["limit", "cursor"]) },
    "/vault/v1/visits": { GET: read(readOf(reads.visits), ["limit", "part_id", "kind"]), POST: write(writes.createVisit) },
    // GOO-1034 PR1: the rest of the app's reads (reads.ts).
    "/vault/v1/letters": { GET: read(readOf(reads.letters), ["limit", "part_id", "person_id"]) },
    "/vault/v1/part-suggestions": { GET: read(readOf(reads.suggestions), ["run_id"]) },
    "/vault/v1/part-suggestion-runs": { GET: read(readOf(reads.suggestionRuns), ["source_kind"]) },
    "/vault/v1/system/edges": { GET: read(readOf(reads.systemEdges), ["part_id"]) },
    "/vault/v1/entries/written": { GET: read(readOf(reads.entriesWrittenIn), ["limit", "from", "to"]) },
    // GOO-1034 PR5a: the review after a single-entry delete (entryDeleteReviewReads.ts).
    "/vault/v1/review-facts": { GET: read(readOf(reads.reviewFacts), ["part_ids", "person_ids"]) },
    "/vault/v1/imports": { POST: write(writes.importEntries, "import") },
    "/vault/v1/export": { POST: { params: [], action: exportAccount, body: "empty", bucket: "export" } },
  };

  /** A POST on a path with a uuid, the action given that id. */
  function nameEditRoute(
    pattern: RegExp,
    action: WriteAction,
  ): [readonly [RegExp, (id: () => string) => Routes]] {
    return [[pattern, (id) => ({ POST: { ...write(action), action: (ctx) => action({ ...ctx, id: id() }) } })]];
  }

  /** Paths with a uuid in them; a non-uuid there is 400 once the caller is verified. */
  const idRoutes: ReadonlyArray<readonly [RegExp, (id: () => string) => Routes]> = [
    [/^\/vault\/v1\/entries\/([^/]+)$/, (id) => ({ GET: read((ctx) => entryDetail(id())(ctx)) })],
    // GOO-1034 PR1: the rest of the app's reads (reads.ts).
    [/^\/vault\/v1\/entries\/([^/]+)\/findings$/, (id) => ({ GET: read(readOf(reads.findings, id)) })],
    [/^\/vault\/v1\/insights\/([^/]+)$/, (id) => ({ GET: read(readOf(reads.insight, id)) })],
    [/^\/vault\/v1\/parts\/([^/]+)$/, (id) => ({ GET: read(readOf(reads.part, id)) })],
    [/^\/vault\/v1\/parts\/([^/]+)\/appearances$/, (id) => ({ GET: read(readOf(reads.appearances, id), ["limit", "provenance"]) })],
    [/^\/vault\/v1\/parts\/([^/]+)\/undoable-merge$/, (id) => ({ GET: read(readOf(reads.undoableMerge, id)) })],
    [/^\/vault\/v1\/persons\/([^/]+)\/related-parts$/, (id) => ({ GET: read(readOf(reads.relatedParts, id), ["limit"]) })],
    [/^\/vault\/v1\/persons\/([^/]+)$/, (id) => ({ GET: read(readOf(reads.person, id)) })],
    [/^\/vault\/v1\/persons\/([^/]+)\/appearances$/, (id) => ({ GET: read(readOf(reads.personAppearances, id), ["limit"]) })],
    [
      /^\/vault\/v1\/prompts\/([^/]+)\/resolve$/,
      (id) => ({ POST: { ...write(writes.resolvePrompt), action: (ctx) => writes.resolvePrompt({ ...ctx, id: id() }) } }),
    ],
    ...nameEditRoute(/^\/vault\/v1\/parts\/([^/]+)\/rename$/, names.renamePart),
    ...nameEditRoute(/^\/vault\/v1\/parts\/([^/]+)\/merge$/, names.mergeParts),
    ...nameEditRoute(/^\/vault\/v1\/parts\/([^/]+)\/delete$/, names.deletePart),
    ...nameEditRoute(/^\/vault\/v1\/part-merges\/([^/]+)\/undo$/, names.undoMerge),
    ...nameEditRoute(/^\/vault\/v1\/part-suggestions\/([^/]+)\/confirm$/, names.confirmPartSuggestion),
    ...nameEditRoute(/^\/vault\/v1\/persons\/([^/]+)\/rename$/, names.renamePerson),
    ...nameEditRoute(/^\/vault\/v1\/persons\/([^/]+)\/merge$/, names.mergePersons),
    ...nameEditRoute(/^\/vault\/v1\/persons\/([^/]+)\/delete$/, names.deletePerson),
    [
      /^\/vault\/v1\/persons\/([^/]+)\/relationship$/,
      (id) => ({
        POST: { ...write(writes.setPersonRelationship), action: (ctx) => writes.setPersonRelationship({ ...ctx, id: id() }) },
      }),
    ],
  ];

  /** The routes for a path, or null. */
  function match(path: string): Routes | null {
    if (Object.hasOwn(fixedRoutes, path)) return fixedRoutes[path] ?? null;
    for (const [pattern, build] of idRoutes) {
      const raw = pattern.exec(path)?.[1];
      if (raw) return build(() => uuidOrInvalid(raw));
    }
    return null;
  }

  /** The parsed body; size was capped by the caller (http.ts), checked again here. */
  function checkBody(req: VaultRequest, route: Route): JsonObject {
    if (Buffer.byteLength(req.body, "utf8") > maxBodyBytesFor(req.url)) {
      throw new VaultHttpError(413, "payload_too_large");
    }
    if (req.body === "") {
      if (route.body === "object") throw invalidRequest();
      return {};
    }
    if (route.body === "none") throw invalidRequest();
    const contentType = req.headers["content-type"];
    if (typeof contentType !== "string" || !/^application\/json(\s*;.*)?$/i.test(contentType)) throw invalidRequest();
    let parsed: unknown;
    try {
      parsed = JSON.parse(req.body);
    } catch {
      throw invalidRequest();
    }
    if (!isJsonObject(parsed)) throw invalidRequest();
    // Export takes no arguments: the account is the caller's, from the verified token.
    if (route.body === "empty" && Object.keys(parsed).length > 0) throw invalidRequest();
    return parsed;
  }

  async function authenticate(req: VaultHead): Promise<Caller> {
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

  /**
   * The account pin on a POST: the expected uid, when the client names one, must be the verified
   * caller's. A header sent twice is refused too: neither copy can be trusted to be the one meant.
   */
  function checkAccountPin(head: VaultHead, caller: Caller): void {
    if (head.method !== "POST") return;
    const expected = head.headers[EXPECTED_CALLER_HEADER];
    if (typeof expected !== "string" || expected.trim().toLowerCase() !== caller.sub.toLowerCase()) {
      deps.log("vault_account_mismatch", { uid: caller.sub });
      throw new VaultHttpError(409, "account_mismatch");
    }
  }

  function limited(retryAfterSeconds: number): VaultHttpError & { retryAfter: number } {
    return Object.assign(new VaultHttpError(429, "rate_limited"), { retryAfter: retryAfterSeconds });
  }

  function spendPerSub(caller: Caller): void {
    const perSub = deps.limiters.perSub.take(caller.sub);
    if (!perSub.ok) throw limited(perSub.retryAfterSeconds);
  }

  /** The route's own bucket (export, import), if it has one. */
  function spendRouteBucket(caller: Caller, route: Route): void {
    if (!route.bucket) return;
    const extra = deps.limiters[route.bucket].take(caller.sub);
    if (!extra.ok) throw limited(extra.retryAfterSeconds);
  }

  type Matched = { readonly url: URL; readonly route: Route } | { readonly response: VaultResponse };

  /** URL, per-IP bucket (unless already spent by `admit`), route and method. */
  function matchRequest(head: VaultHead, spendIp: boolean): Matched {
    // The same parse as vaultPathname, which the body caps read.
    const pathname = vaultPathname(head.url);
    if (pathname === null) return { response: BARE_NOT_FOUND };
    const url = new URL(head.url, "http://vault.invalid");
    if (spendIp) {
      const ip = deps.limiters.perIp.take(head.ip);
      if (!ip.ok) throw limited(ip.retryAfterSeconds);
    }
    const routes = match(pathname);
    if (!routes) return { response: BARE_NOT_FOUND };
    const route = Object.hasOwn(routes, head.method) ? routes[head.method as Method] : undefined;
    if (!route) {
      return {
        response: refusal(new VaultHttpError(405, "method_not_allowed"), { allow: Object.keys(routes).join(", ") }),
      };
    }
    return { url, route };
  }

  async function admit(head: VaultHead): Promise<AdmitResult> {
    const matched = matchRequest(head, true);
    if ("response" in matched) return { ok: false, response: matched.response };
    const caller = await authenticate(head);
    checkAccountPin(head, caller);
    spendPerSub(caller);
    const admission: Admission = { caller, method: head.method, url: head.url };
    issued.set(admission, { route: matched.route, routeBucketTaken: false });
    return { ok: true, admission };
  }

  async function handle(req: VaultRequest, admission: Admission | undefined): Promise<VaultResponse> {
    // An admission counts only for the request it was issued for.
    const admitted =
      admission !== undefined && issued.has(admission) && admission.method === req.method && admission.url === req.url
        ? admission
        : undefined;
    const matched = matchRequest(req, admitted === undefined);
    if ("response" in matched) return matched.response;
    const { url, route } = matched;
    const body = checkBody(req, route);

    let caller: Caller;
    if (admitted) {
      caller = admitted.caller;
      // Checked again on the full request: the admission is keyed by method and URL only.
      checkAccountPin(req, caller);
      // Normally taken by http.ts already; taken here otherwise, never twice.
      const state = issued.get(admitted);
      if (state && !state.routeBucketTaken) {
        spendRouteBucket(caller, route);
        state.routeBucketTaken = true;
      }
    } else {
      caller = await authenticate(req);
      checkAccountPin(req, caller);
      spendPerSub(caller);
      spendRouteBucket(caller, route);
    }

    checkParams(url.searchParams, route.params);
    const nowMs = deps.now();
    try {
      const answer = await route.action({
        caller,
        params: url.searchParams,
        nowIso: new Date(nowMs).toISOString(),
        nowMs,
        body,
      });
      return respond(200, answer);
    } catch (err) {
      // Never the error's message: it may quote a row, a name or a token.
      const known = err instanceof VaultHttpError ? err : new VaultHttpError(500, "internal");
      if (known.status >= 500) deps.log("vault_error", { uid: caller.sub, code: known.code });
      if (known.status === 410) deps.log("vault_gone", { uid: caller.sub, code: known.code });
      throw known;
    }
  }

  function refusalFor(err: unknown): VaultResponse {
    if (err instanceof VaultHttpError) {
      const retryAfter = (err as { retryAfter?: number }).retryAfter;
      return refusal(err, retryAfter ? { "retry-after": String(retryAfter) } : {});
    }
    deps.log("vault_error", { code: "internal" });
    return refusal(new VaultHttpError(500, "internal"));
  }

  const handler = async (req: VaultRequest, admission?: Admission): Promise<VaultResponse> => {
    try {
      return await handle(req, admission);
    } catch (err) {
      return refusalFor(err);
    }
  };
  return Object.assign(handler, {
    takeRouteBucket: (admission: Admission): VaultResponse | null => {
      const state = issued.get(admission);
      if (!state || state.routeBucketTaken) return null;
      try {
        spendRouteBucket(admission.caller, state.route);
      } catch (err) {
        return refusalFor(err);
      }
      state.routeBucketTaken = state.route.bucket !== undefined;
      return null;
    },
    refundRouteBucket: (admission: Admission): void => {
      const state = issued.get(admission);
      if (!state?.routeBucketTaken || !state.route.bucket) return;
      deps.limiters[state.route.bucket].refund(admission.caller.sub);
      state.routeBucketTaken = false;
    },
    admit: async (head: VaultHead): Promise<AdmitResult> => {
      try {
        return await admit(head);
      } catch (err) {
        return { ok: false, response: refusalFor(err) };
      }
    },
  });
}
