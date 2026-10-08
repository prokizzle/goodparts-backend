/**
 * PostgREST passthrough for the vault (decision 031 item 3).
 *
 * The vault holds NO database credential. Every call carries exactly two credentials:
 * `apikey` = the project's public publishable key (SUPABASE_ANON_KEY), and
 * `Authorization` = the caller's own bearer token, already verified by auth.ts. PostgREST
 * runs the query as that user, so RLS authorises every row.
 *
 * Callers pass fixed table and function names and fixed parameter lists (queries.ts); the
 * names are checked as plain identifiers anyway, so no path can be built from input.
 *
 * Errors carry a code only, never the upstream body: PostgREST 401/403 -> 401
 * `not_authenticated`; 5xx, network failure or the 10 s timeout -> 503
 * `upstream_unavailable`; any other non-2xx or an unreadable body -> 502 `upstream_rejected`.
 */
import { VaultHttpError } from "./errors.ts";

export const POSTGREST_TIMEOUT_MS = 10_000;

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

export interface PostgrestOptions {
  readonly supabaseUrl: string;
  readonly anonKey: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

export type QueryParams = ReadonlyArray<readonly [string, string]>;

function assertIdentifier(name: string): void {
  if (!IDENTIFIER.test(name)) throw new Error("postgrest: refusing a non-identifier table or function name");
}

export class PostgrestClient {
  readonly #base: string;
  readonly #anonKey: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: PostgrestOptions) {
    this.#base = `${options.supabaseUrl}/rest/v1`;
    this.#anonKey = options.anonKey;
    this.#fetch = options.fetch ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? POSTGREST_TIMEOUT_MS;
  }

  /** GET rows from a table. The answer must be a JSON array. */
  async select(token: string, table: string, params: QueryParams): Promise<unknown[]> {
    assertIdentifier(table);
    const url = new URL(`${this.#base}/${table}`);
    for (const [key, value] of params) url.searchParams.append(key, value);
    const body = await this.#request(url, { method: "GET", headers: this.#headers(token) });
    if (!Array.isArray(body)) throw new VaultHttpError(502, "upstream_rejected");
    return body;
  }

  /** POST to an RPC with JSON arguments. */
  async rpc(
    token: string,
    fn: string,
    args: Readonly<Record<string, unknown>>,
    extraHeaders: Readonly<Record<string, string>> = {},
  ): Promise<unknown> {
    assertIdentifier(fn);
    const url = new URL(`${this.#base}/rpc/${fn}`);
    return this.#request(url, {
      method: "POST",
      headers: { ...extraHeaders, ...this.#headers(token), "content-type": "application/json" },
      body: JSON.stringify(args),
    });
  }

  #headers(token: string): Record<string, string> {
    return { apikey: this.#anonKey, authorization: `Bearer ${token}`, accept: "application/json" };
  }

  async #request(url: URL, init: RequestInit): Promise<unknown> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(url, { ...init, signal: controller.signal });
      text = await response.text();
    } catch {
      throw new VaultHttpError(503, "upstream_unavailable");
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 401 || response.status === 403) throw new VaultHttpError(401, "not_authenticated");
    if (response.status >= 500) throw new VaultHttpError(503, "upstream_unavailable");
    if (response.status < 200 || response.status >= 300) throw new VaultHttpError(502, "upstream_rejected");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new VaultHttpError(502, "upstream_rejected");
    }
  }
}
