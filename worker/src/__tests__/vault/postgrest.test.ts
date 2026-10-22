import { describe, expect, it } from "vitest";
import { VaultHttpError } from "../../vault/errors.ts";
import { PostgrestClient, POSTGREST_TIMEOUT_MS } from "../../vault/postgrest.ts";
import { ANON_KEY, fakeFetch, SUPABASE_URL } from "./helpers.ts";

const TOKEN = "header.payload.signature";

function client(answer: Parameters<typeof fakeFetch>[0], timeoutMs?: number) {
  const fake = fakeFetch(answer);
  const pg = new PostgrestClient({
    supabaseUrl: SUPABASE_URL,
    anonKey: ANON_KEY,
    fetch: fake.fetch,
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  return { pg, requests: fake.requests };
}

async function caught(promise: Promise<unknown>): Promise<VaultHttpError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof VaultHttpError) return err;
    throw err;
  }
  throw new Error("expected a VaultHttpError");
}

describe("PostgrestClient.select", () => {
  it("GETs /rest/v1/<table> with the anon apikey and the caller's own bearer", async () => {
    const { pg, requests } = client(() => ({ status: 200, body: [{ id: "x" }] }));
    const rows = await pg.select(TOKEN, "entries", [
      ["select", "id,title"],
      ["user_id", "eq.u"],
    ]);
    expect(rows).toEqual([{ id: "x" }]);
    expect(requests).toHaveLength(1);
    const [req] = requests;
    expect(req.method).toBe("GET");
    expect(req.url.origin + req.url.pathname).toBe(`${SUPABASE_URL}/rest/v1/entries`);
    expect(req.url.searchParams.get("select")).toBe("id,title");
    expect(req.url.searchParams.get("user_id")).toBe("eq.u");
    expect(req.headers.apikey).toBe(ANON_KEY);
    expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(req.headers.accept).toBe("application/json");
  });

  it("refuses a table name that is not a plain identifier", async () => {
    const { pg, requests } = client(() => ({ status: 200, body: [] }));
    for (const table of ["entries?select=*", "../auth/v1", "Entries", "rpc/x", ""]) {
      await expect(pg.select(TOKEN, table, [])).rejects.toThrow();
    }
    expect(requests).toHaveLength(0);
  });

  it("refuses a non-array answer", async () => {
    const { pg } = client(() => ({ status: 200, body: { id: "x" } }));
    expect((await caught(pg.select(TOKEN, "entries", []))).status).toBe(502);
  });
});

describe("PostgrestClient.rpc", () => {
  it("POSTs JSON args to /rest/v1/rpc/<fn> with the same two credentials and extra headers", async () => {
    const { pg, requests } = client(() => ({ status: 200, body: { format: "doc" } }));
    const result = await pg.rpc(TOKEN, "export_account_data", {}, { "x-goodparts-expected-uid": "u" });
    expect(result).toEqual({ format: "doc" });
    const [req] = requests;
    expect(req.method).toBe("POST");
    expect(req.url.pathname).toBe("/rest/v1/rpc/export_account_data");
    expect(req.url.search).toBe("");
    expect(req.headers.apikey).toBe(ANON_KEY);
    expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers["x-goodparts-expected-uid"]).toBe("u");
    expect(req.body).toBe("{}");
  });

  it("refuses a function name that is not a plain identifier", async () => {
    const { pg } = client(() => ({ status: 200, body: {} }));
    await expect(pg.rpc(TOKEN, "x/../y", {})).rejects.toThrow();
  });
});

describe("error mapping", () => {
  it("maps PostgREST 401 (the token) to 401 not_authenticated", async () => {
    const { pg } = client(() => ({ status: 401, body: { code: "PGRST303", message: "JWT expired" } }));
    const err = await caught(pg.select(TOKEN, "entries", []));
    expect([err.status, err.code]).toEqual([401, "not_authenticated"]);
  });

  it("keeps an RPC's own not_authenticated (28000, answered 403) as 401", async () => {
    const { pg } = client(() => ({ status: 403, body: { code: "28000", message: "not_authenticated" } }));
    const err = await caught(pg.rpc(TOKEN, "vault_system_edges", {}));
    expect([err.status, err.code]).toEqual([401, "not_authenticated"]);
  });

  it.each(["app_scope_required", "vault_read_refused_for_connector", "permission denied for table entries"])(
    "passes a 403 scope or row refusal (%s) through as 403 forbidden, never echoing it",
    async (message) => {
      const { pg } = client(() => ({ status: 403, body: { code: "42501", message } }));
      const err = await caught(pg.rpc(TOKEN, "vault_system_edges", {}));
      expect([err.status, err.code]).toEqual([403, "forbidden"]);
      expect(err.message).toBe("forbidden");
    },
  );

  it("maps a 403 with an unreadable body to 403 forbidden", async () => {
    const { pg } = client(() => ({ status: 403 }));
    const err = await caught(pg.select(TOKEN, "entries", []));
    expect([err.status, err.code]).toEqual([403, "forbidden"]);
  });

  it.each([500, 502, 503, 504])("maps PostgREST %i to 503 upstream_unavailable", async (status) => {
    const { pg } = client(() => ({ status }));
    const err = await caught(pg.select(TOKEN, "entries", []));
    expect([err.status, err.code]).toEqual([503, "upstream_unavailable"]);
  });

  it("maps a network failure to 503", async () => {
    const { pg } = client(() => new TypeError("fetch failed"));
    expect((await caught(pg.rpc(TOKEN, "export_account_data", {}))).status).toBe(503);
  });

  it("maps a timeout to 503 and aborts the request", async () => {
    let signal: AbortSignal | undefined;
    const slow = (async (_input: unknown, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }) as typeof fetch;
    const pg = new PostgrestClient({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, fetch: slow, timeoutMs: 20 });
    const err = await caught(pg.select(TOKEN, "entries", []));
    expect([err.status, err.code]).toEqual([503, "upstream_unavailable"]);
    expect(signal?.aborted).toBe(true);
  });

  it("defaults the timeout to 10 s", () => {
    expect(POSTGREST_TIMEOUT_MS).toBe(10_000);
  });

  it.each([400, 404, 409])("maps PostgREST %i to 502 upstream_rejected", async (status) => {
    const { pg } = client(() => ({ status, body: { code: "PGRST", message: "row data here" } }));
    const err = await caught(pg.select(TOKEN, "entries", []));
    expect([err.status, err.code]).toEqual([502, "upstream_rejected"]);
  });

  it("maps a non-JSON 200 to 502", async () => {
    const { pg } = client(() => ({ status: 200, rawBody: "<html>" }));
    expect((await caught(pg.select(TOKEN, "entries", []))).status).toBe(502);
  });

  it("never puts the upstream body, the token or the key in the error", async () => {
    const secretish = "transcript text that must not leak";
    const { pg } = client(() => ({ status: 400, body: { message: secretish } }));
    const err = await caught(pg.select(TOKEN, "entries", []));
    const dump = `${err.message} ${err.stack} ${JSON.stringify(err)}`;
    expect(dump).not.toContain(secretish);
    expect(dump).not.toContain(TOKEN);
    expect(dump).not.toContain(ANON_KEY);
  });
});
