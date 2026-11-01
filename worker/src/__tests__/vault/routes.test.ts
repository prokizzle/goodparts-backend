import { describe, expect, it } from "vitest";
import type { AuthResult } from "../../vault/auth.ts";
import { createSealedCodec, type FieldCodec, plaintextCodec } from "../../vault/codec.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { encodeCursor } from "../../vault/cursor.ts";
import { VaultHttpError } from "../../vault/errors.ts";
import { createVaultLimiters, TokenBucketLimiter } from "../../vault/limits.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import { ENTRIES_SELECT, PARTS_SELECT, PERSONS_SELECT, PROMPTS_SELECT } from "../../vault/queries.ts";
import { createVaultHandler, type VaultRequest, type VaultResponse } from "../../vault/routes.ts";
import { ANON_KEY, type FakeAnswer, fakeFetch, NOW_MS, type RecordedRequest, SESSION_A, SUPABASE_URL, USER_A } from "./helpers.ts";

const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln";
const ID = "33333333-3333-4333-8333-333333333333";
const ID2 = "44444444-4444-4444-8444-444444444444";
const TS = "2026-10-08T11:00:00.123456+00:00";

interface RigOptions {
  auth?: AuthResult;
  answer?: (req: RecordedRequest) => FakeAnswer | Promise<FakeAnswer>;
  codec?: FieldCodec;
  exportCodec?: FieldCodec;
  limiters?: ReturnType<typeof createVaultLimiters>;
}

function rig(options: RigOptions = {}) {
  const fake = fakeFetch(options.answer ?? (() => ({ status: 200, body: [] })));
  const verified: string[] = [];
  const logs: unknown[] = [];
  const handler = createVaultHandler({
    verify: async (token) => {
      verified.push(token);
      return options.auth ?? { ok: true, user: { sub: USER_A, sessionId: SESSION_A } };
    },
    postgrest: new PostgrestClient({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, fetch: fake.fetch }),
    codec: options.codec ?? plaintextCodec,
    ...(options.exportCodec ? { exportCodec: options.exportCodec } : {}),
    limiters: options.limiters ?? createVaultLimiters(() => NOW_MS),
    now: () => NOW_MS,
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  const call = (req: Partial<VaultRequest>): Promise<VaultResponse> =>
    handler({
      method: "GET",
      url: "/vault/v1/entries",
      headers: { authorization: `Bearer ${TOKEN}`, "x-goodparts-expected-uid": USER_A },
      body: "",
      ip: "198.51.100.7",
      ...req,
    });
  return { call, requests: fake.requests, verified, logs };
}

const json = (res: VaultResponse) => JSON.parse(res.body) as Record<string, unknown>;

function only(requests: RecordedRequest[]): RecordedRequest {
  expect(requests).toHaveLength(1);
  return requests[0] as RecordedRequest;
}

describe("response headers", () => {
  it("answers JSON with Cache-Control: no-store and no CORS headers", async () => {
    const { call } = rig();
    const res = await call({});
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["content-type"]).toBe("application/json");
    expect(Object.keys(res.headers).filter((h) => h.toLowerCase().startsWith("access-control"))).toEqual([]);
  });

  it("sends no-store on errors too", async () => {
    const { call } = rig({ auth: { ok: false, status: 401, error: "not_authenticated" } });
    const res = await call({});
    expect(res.status).toBe(401);
    expect(res.headers["cache-control"]).toBe("no-store");
  });
});

describe("GET /vault/v1/entries", () => {
  it("issues the fixed feed query, scoped to sub, with the caller's credentials", async () => {
    const { call, requests } = rig();
    await call({});
    const req = only(requests);
    expect(req.url.pathname).toBe("/rest/v1/entries");
    expect([...req.url.searchParams.entries()]).toEqual([
      ["select", ENTRIES_SELECT],
      ["user_id", `eq.${USER_A}`],
      ["order", "created_at.desc,id.desc"],
      ["limit", "51"],
    ]);
    expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(req.headers.apikey).toBe(ANON_KEY);
  });

  it("holds the feed's select list, with the sealed siblings: the only definition since GOO-1034 PR4 removed the app's", () => {
    expect(ENTRIES_SELECT).toBe(
      "id,transcript_enc,cleaned_transcript_enc,status,analysis_error,title_enc," +
        "mood_primary_enc,themes_enc,summary_enc,reflection_enc,key_version," +
        "created_at,updated_at,occurred_at,source,subject_kind,subject_id,client_submit_key,audio_object_key,deleting_at," +
        "entry_parts(parts(role_category,name_enc,key_version))," +
        "letter_kind,letter_part_id,letter_person_id,letter_addressee_name_enc",
    );
  });

  it("returns items and a next_cursor when there are more rows than the limit", async () => {
    const rows = [
      { id: ID, created_at: TS, title: "a" },
      { id: ID2, created_at: TS, title: "b" },
      { id: "55555555-5555-4555-8555-555555555555", created_at: TS, title: "c" },
    ];
    const { call } = rig({ answer: () => ({ status: 200, body: rows }) });
    const body = json(await call({ url: "/vault/v1/entries?limit=2" }));
    expect(body.items).toEqual(rows.slice(0, 2));
    expect(body.next_cursor).toBe(encodeCursor("created", { c: TS, i: ID2 }));
  });

  it("returns next_cursor null on the last page", async () => {
    const { call } = rig({ answer: () => ({ status: 200, body: [{ id: ID, created_at: TS }] }) });
    expect(json(await call({ url: "/vault/v1/entries?limit=2" })).next_cursor).toBeNull();
  });

  it("turns a cursor into a fixed keyset filter", async () => {
    const { call, requests } = rig();
    const cursor = encodeCursor("created", { c: TS, i: ID });
    await call({ url: `/vault/v1/entries?limit=10&cursor=${cursor}` });
    const req = only(requests);
    expect(req.url.searchParams.get("and")).toBe(`(or(created_at.lt."${TS}",and(created_at.eq."${TS}",id.lt.${ID})))`);
    expect(req.url.searchParams.get("limit")).toBe("11");
  });

  it.each([
    ["an unknown parameter", "?select=*"],
    ["a filter", "?user_id=eq.someone"],
    ["an order", "?order=title"],
    ["a duplicated limit", "?limit=1&limit=2"],
    ["a limit above 100", "?limit=101"],
    ["a malformed cursor", "?cursor=abc"],
    ["a cursor for another list", `?cursor=${encodeCursor("frequency", { f: 1, i: ID })}`],
  ])("refuses %s with 400 and never calls PostgREST", async (_label, query) => {
    const { call, requests } = rig();
    const res = await call({ url: `/vault/v1/entries${query}` });
    expect(res.status).toBe(400);
    expect(json(res)).toEqual({ error: "invalid_request" });
    expect(requests).toHaveLength(0);
  });

  it("runs content through the codec", async () => {
    const marker: FieldCodec = {
      async openField({ table, column, plaintext }) {
        return typeof plaintext === "string" ? `${table}.${column}:${plaintext}` : plaintext;
      },
    };
    const row = { id: ID, created_at: TS, title: "t", status: "done", entry_parts: [{ parts: { name: "n", role_category: "x" } }] };
    const { call } = rig({ codec: marker, answer: () => ({ status: 200, body: [row] }) });
    const body = json(await call({}));
    expect(body.items).toEqual([
      { ...row, title: "entries.title:t", entry_parts: [{ parts: { name: "parts.name:n", role_category: "x" } }] },
    ]);
  });
});

describe("no client-controlled select, filter or order on any list route", () => {
  const LIST_ROUTES = ["entries", "parts", "persons", "insights", "prompts", "visits"] as const;
  const SMUGGLED = [
    ["a select", "select=*"],
    ["an order", "order=title.asc"],
    ["a user_id filter", "user_id=eq.00000000-0000-4000-8000-00000000000b"],
    ["an arbitrary filter", "status=eq.archived"],
    ["an or tree", "or=(id.not.is.null)"],
    ["an and tree", "and=(id.not.is.null)"],
    ["an offset", "offset=10"],
    ["an RPC argument", "p_limit=5"],
    ["an empty key", "=x"],
  ] as const;
  const cases = LIST_ROUTES.flatMap((route) => SMUGGLED.map(([label, query]) => [route, label, query] as const));

  it.each(cases)("/vault/v1/%s refuses %s with 400 and never calls PostgREST", async (route, _label, query) => {
    const { call, requests } = rig();
    for (const url of [`/vault/v1/${route}?${query}`, `/vault/v1/${route}?limit=5&${query}`]) {
      const res = await call({ url });
      expect(res.status, url).toBe(400);
      expect(json(res)).toEqual({ error: "invalid_request" });
    }
    expect(requests).toHaveLength(0);
  });

  it.each([
    ["entries", ["limit", "order", "select", "user_id"]],
    ["parts", ["limit", "order", "select", "user_id"]],
    ["persons", ["limit", "order", "select", "user_id"]],
    ["prompts", ["limit", "order", "select", "status", "user_id"]],
  ])("/vault/v1/%s sends exactly its fixed PostgREST query keys", async (route, keys) => {
    const { call, requests } = rig();
    expect((await call({ url: `/vault/v1/${route}?limit=5` })).status).toBe(200);
    const req = only(requests);
    expect(req.method).toBe("GET");
    expect(req.url.pathname).toBe(`/rest/v1/${route}`);
    expect([...req.url.searchParams.keys()].sort()).toEqual(keys);
    expect(req.url.searchParams.get("user_id")).toBe(`eq.${USER_A}`);
  });

  it("/vault/v1/visits sends no query string and exactly its fixed RPC arguments", async () => {
    const { call, requests } = rig();
    expect((await call({ url: `/vault/v1/visits?limit=5&kind=part&part_id=${ID}` })).status).toBe(200);
    const req = only(requests);
    expect(req.url.search).toBe("");
    expect(Object.keys(JSON.parse(req.body as string)).sort()).toEqual(["p_kind", "p_limit", "p_part_id"]);
  });

  it("/vault/v1/insights sends no query string and exactly its fixed RPC arguments", async () => {
    const { call, requests } = rig();
    expect((await call({ url: "/vault/v1/insights?limit=5" })).status).toBe(200);
    const req = only(requests);
    expect(req.url.search).toBe("");
    expect(Object.keys(JSON.parse(req.body as string)).sort()).toEqual(["p_before_created_at", "p_before_id", "p_limit"]);
  });
});

describe("GET /vault/v1/entries/:id", () => {
  it("fetches one entry by id and sub, with its parts and persons", async () => {
    const { call, requests } = rig({ answer: () => ({ status: 200, body: [{ id: ID, title: "t" }] }) });
    const res = await call({ url: `/vault/v1/entries/${ID}` });
    expect(res.status).toBe(200);
    expect(json(res)).toEqual({ entry: { id: ID, title: "t" } });
    const req = only(requests);
    expect(req.url.searchParams.get("select")).toBe(
      `${ENTRIES_SELECT},part_rows:entry_parts(part_id,name_enc,role_category,quote_enc,sentiment_enc,key_version),` +
        "person_rows:entry_persons(person_id,name_enc,context_enc,key_version,persons(name_enc,key_version))",
    );
    expect(req.url.searchParams.get("id")).toBe(`eq.${ID}`);
    expect(req.url.searchParams.get("user_id")).toBe(`eq.${USER_A}`);
    expect(req.url.searchParams.get("limit")).toBe("1");
  });

  it("lowercases an uppercase id", async () => {
    const { call, requests } = rig({ answer: () => ({ status: 200, body: [{ id: ID }] }) });
    await call({ url: `/vault/v1/entries/${ID.toUpperCase()}` });
    expect(only(requests).url.searchParams.get("id")).toBe(`eq.${ID}`);
  });

  it("answers 404 not_found when RLS or the id leaves nothing", async () => {
    const { call } = rig();
    const res = await call({ url: `/vault/v1/entries/${ID}` });
    expect(res.status).toBe(404);
    expect(json(res)).toEqual({ error: "not_found" });
  });

  it.each(["not-a-uuid", "1", `${ID}x`, "*", "%2A"])("refuses id %j with 400", async (id) => {
    const { call, requests } = rig();
    const res = await call({ url: `/vault/v1/entries/${id}` });
    expect(res.status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it("takes no query parameters", async () => {
    const { call } = rig();
    expect((await call({ url: `/vault/v1/entries/${ID}?select=*` })).status).toBe(400);
  });
});

describe("library and insight lists", () => {
  it("GET /vault/v1/parts mirrors journalLibrary.ts and pages by frequency then id", async () => {
    const { call, requests } = rig({
      answer: () => ({ status: 200, body: [{ id: ID, frequency: 3 }, { id: ID2, frequency: 2 }] }),
    });
    const body = json(await call({ url: "/vault/v1/parts?limit=1" }));
    const req = only(requests);
    expect(PARTS_SELECT).toBe(
      "id,name_enc,role_category,description_enc,summary_enc,key_version,frequency,color,first_seen,last_seen",
    );
    expect([...req.url.searchParams.entries()]).toEqual([
      ["select", PARTS_SELECT],
      ["user_id", `eq.${USER_A}`],
      ["order", "frequency.desc,id.asc"],
      ["limit", "2"],
    ]);
    expect(body.next_cursor).toBe(encodeCursor("frequency", { f: 3, i: ID }));
  });

  it("GET /vault/v1/parts with a cursor", async () => {
    const { call, requests } = rig();
    await call({ url: `/vault/v1/parts?cursor=${encodeCursor("frequency", { f: 3, i: ID })}` });
    expect(only(requests).url.searchParams.get("and")).toBe(`(or(frequency.lt.3,and(frequency.eq.3,id.gt.${ID})))`);
  });

  it("GET /vault/v1/persons mirrors journalLibrary.ts", async () => {
    const { call, requests } = rig();
    await call({ url: "/vault/v1/persons" });
    const req = only(requests);
    expect(PERSONS_SELECT).toBe(
      "id,name_enc,relationship_enc,kind,valence_enc,frequency,summary_enc,key_version,first_mentioned,last_mentioned",
    );
    expect(req.url.pathname).toBe("/rest/v1/persons");
    expect(req.url.searchParams.get("select")).toBe(PERSONS_SELECT);
    expect(req.url.searchParams.get("order")).toBe("frequency.desc,id.asc");
    expect(req.url.searchParams.get("user_id")).toBe(`eq.${USER_A}`);
  });

  it("GET /vault/v1/insights reads through vault_insights with limit + 1 and the cursor (GOO-1034 PR0)", async () => {
    const { call, requests } = rig({
      answer: () => ({ status: 200, body: [{ id: ID, created_at: TS, title: "a" }, { id: ID2, created_at: TS, title: "b" }] }),
    });
    const body = json(await call({ url: `/vault/v1/insights?limit=1&cursor=${encodeCursor("created", { c: TS, i: ID2 })}` }));
    const req = only(requests);
    expect(req.method).toBe("POST");
    expect(req.url.pathname).toBe("/rest/v1/rpc/vault_insights");
    expect(req.url.search).toBe("");
    expect(JSON.parse(req.body as string)).toEqual({ p_limit: 2, p_before_created_at: TS, p_before_id: ID2 });
    expect(req.headers["x-goodparts-expected-uid"]).toBe(USER_A);
    expect(body.items).toEqual([{ id: ID, created_at: TS, title: "a" }]);
    expect(body.next_cursor).toBe(encodeCursor("created", { c: TS, i: ID }));
  });

  it("GET /vault/v1/insights without a cursor sends nulls, and null next_cursor on the last page", async () => {
    const { call, requests } = rig({ answer: () => ({ status: 200, body: [{ id: ID, created_at: TS }] }) });
    const body = json(await call({ url: "/vault/v1/insights" }));
    expect(JSON.parse(only(requests).body as string)).toEqual({ p_limit: 51, p_before_created_at: null, p_before_id: null });
    expect(body.next_cursor).toBeNull();
  });

  it("GET /vault/v1/prompts mirrors journalPrompts.ts: open only, by priority", async () => {
    const { call, requests } = rig({
      answer: () => ({ status: 200, body: [{ id: ID, priority: 4, created_at: TS }, { id: ID2, priority: 2, created_at: TS }] }),
    });
    const body = json(await call({ url: "/vault/v1/prompts?limit=1" }));
    const req = only(requests);
    expect(PROMPTS_SELECT).toBe(
      "id,type,text_enc,target_kind,target_id,target_id_2,payload_enc,key_version,priority,created_at",
    );
    expect([...req.url.searchParams.entries()]).toEqual([
      ["select", PROMPTS_SELECT],
      ["user_id", `eq.${USER_A}`],
      ["status", "eq.open"],
      ["order", "priority.desc,created_at.desc,id.desc"],
      ["limit", "2"],
    ]);
    expect(body.next_cursor).toBe(encodeCursor("prompt", { p: 4, c: TS, i: ID }));
  });

  it("GET /vault/v1/prompts answers a prompt's text from text_enc alone, null when a row has none (goodparts-fkq)", async () => {
    // From goodparts-e6v to goodparts-fkq the select carried `text` as the fallback for a row the
    // sealer had not reached. Every writer now seals at commit (prompt-insert.ts; the SQL-raised
    // guard prompt and the rename drain's rewrite through seal-pending-prompts.ts), so the select
    // names no plaintext, like every
    // other list since goodparts-b7f, and a row without a sealed copy reads as null.
    const keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    const { call, requests } = rig({
      codec: createSealedCodec(keyring),
      // Answers only the columns the select names, as PostgREST would.
      answer: (req) => {
        const selected = new Set((req.url.searchParams.get("select") ?? "").split(","));
        const stored = { id: ID, type: "reflect", text: "a synthetic question", text_enc: null, payload: null, payload_enc: null, key_version: null, priority: 2, created_at: TS };
        return { status: 200, body: [Object.fromEntries(Object.entries(stored).filter(([k]) => selected.has(k)))] };
      },
    });
    const body = json(await call({ url: "/vault/v1/prompts?limit=1" }));
    expect(only(requests).url.searchParams.get("select")?.split(",")).not.toContain("text");
    expect(body.items).toEqual([{ id: ID, type: "reflect", text: null, payload: null, priority: 2, created_at: TS }]);
  });

  it("GET /vault/v1/prompts with a cursor", async () => {
    const { call, requests } = rig();
    await call({ url: `/vault/v1/prompts?cursor=${encodeCursor("prompt", { p: 4, c: TS, i: ID })}` });
    expect(only(requests).url.searchParams.get("and")).toBe(
      `(or(priority.lt.4,and(priority.eq.4,created_at.lt."${TS}"),` +
        `and(priority.eq.4,created_at.eq."${TS}",id.lt.${ID})))`,
    );
  });

  it("answers 502 when a row lacks the column its cursor needs", async () => {
    const { call } = rig({ answer: () => ({ status: 200, body: [{ id: ID }, { id: ID2 }] }) });
    const res = await call({ url: "/vault/v1/parts?limit=1" });
    expect(res.status).toBe(502);
  });
});

describe("GET /vault/v1/visits", () => {
  it("calls vault_list_visits with the caller's JWT and validated arguments (GOO-1034 PR0)", async () => {
    const { call, requests } = rig({ answer: () => ({ status: 200, body: [{ id: ID, note: "n" }] }) });
    const res = await call({ url: `/vault/v1/visits?part_id=${ID}&kind=part&limit=5` });
    expect(json(res)).toEqual({ items: [{ id: ID, note: "n" }], next_cursor: null });
    const req = only(requests);
    expect(req.method).toBe("POST");
    expect(req.url.pathname).toBe("/rest/v1/rpc/vault_list_visits");
    expect(JSON.parse(req.body as string)).toEqual({ p_part_id: ID, p_limit: 5, p_kind: "part" });
    expect(req.headers["x-goodparts-expected-uid"]).toBe(USER_A);
  });

  it("defaults to every visit, limit 50", async () => {
    const { call, requests } = rig();
    await call({ url: "/vault/v1/visits" });
    expect(JSON.parse(only(requests).body as string)).toEqual({ p_part_id: null, p_limit: 50, p_kind: null });
  });

  it.each(["?kind=other", "?part_id=x", "?cursor=abc", "?p_limit=5"])("refuses %s with 400", async (query) => {
    const { call, requests } = rig();
    expect((await call({ url: `/vault/v1/visits${query}` })).status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it("refuses a non-array answer", async () => {
    const { call } = rig({ answer: () => ({ status: 200, body: { id: ID } }) });
    expect((await call({ url: "/vault/v1/visits" })).status).toBe(502);
  });
});

describe("POST /vault/v1/export", () => {
  const exportCall = { method: "POST", url: "/vault/v1/export" } as const;

  it("calls export_account_data_sealed with the caller's JWT and expected uid, and returns the document", async () => {
    const doc = { format: "goodparts-account-export", format_version: 1, account: { id: USER_A }, entries: [] };
    const { call, requests } = rig({ answer: () => ({ status: 200, body: doc }) });
    const res = await call(exportCall);
    expect(res.status).toBe(200);
    expect(json(res)).toEqual(doc);
    const req = only(requests);
    expect(req.url.pathname).toBe("/rest/v1/rpc/export_account_data_sealed");
    expect(req.body).toBe("{}");
    expect(req.headers["x-goodparts-expected-uid"]).toBe(USER_A);
    expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("opens each sealed value through the export codec and drops the siblings (GOO-1153)", async () => {
    const doc = {
      format: "goodparts-account-export",
      entries: [{ id: ID, summary: null, summary_enc: "\\x01", title: "Plain title", key_version: 1 }],
    };
    const seen: unknown[] = [];
    const exportCodec: FieldCodec = {
      async openField(input) {
        seen.push([input.table, input.column, input.userId, input.sealed]);
        return input.column === "summary" ? "A sealed-only summary." : input.plaintext;
      },
    };
    const { call } = rig({ answer: () => ({ status: 200, body: doc }), exportCodec });
    const res = await call(exportCall);
    expect(res.status).toBe(200);
    expect(json(res)).toEqual({
      format: "goodparts-account-export",
      entries: [{ id: ID, summary: "A sealed-only summary.", title: "Plain title" }],
    });
    expect(seen).toContainEqual(["entries", "summary", USER_A, "\\x01"]);
  });

  it("names a value that did not open and has no plaintext, in `unreadable` (GOO-1153)", async () => {
    const doc = { entries: [{ id: ID, summary: null, summary_enc: "\\x01", key_version: 1 }] };
    const exportCodec: FieldCodec = {
      async openField(input) {
        if (input.sealed !== undefined) throw new VaultHttpError(500, "decrypt_failed");
        return input.plaintext;
      },
    };
    const { call } = rig({ answer: () => ({ status: 200, body: doc }), exportCodec });
    const res = await call(exportCall);
    expect(res.status).toBe(200);
    expect(json(res)).toEqual({
      entries: [{ id: ID, summary: null }],
      unreadable: [{ section: "entries", id: ID, column: "summary", reason: "does_not_open" }],
    });
  });

  it("answers 502 when the RPC returns something other than a document", async () => {
    const { call } = rig({ answer: () => ({ status: 200, body: [] }) });
    const res = await call(exportCall);
    expect([res.status, json(res)]).toEqual([502, { error: "upstream_rejected" }]);
  });

  it("accepts an empty JSON object body", async () => {
    const { call } = rig({ answer: () => ({ status: 200, body: {} }) });
    const res = await call({ ...exportCall, body: "{}", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-goodparts-expected-uid": USER_A } });
    expect(res.status).toBe(200);
  });

  it.each([
    ["non-JSON", "text/plain", "hello"],
    ["malformed JSON", "application/json", "{"],
    ["a JSON array", "application/json", "[]"],
    ["an object with fields", "application/json", '{"user_id":"x"}'],
    ["JSON without a content type", "", "{}"],
  ])("refuses %s with 400", async (_label, contentType, body) => {
    const { call, requests } = rig();
    const headers: Record<string, string> = { authorization: `Bearer ${TOKEN}`, "x-goodparts-expected-uid": USER_A };
    if (contentType) headers["content-type"] = contentType;
    expect((await call({ ...exportCall, body, headers })).status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it("refuses a body over 16 KB with 413", async () => {
    const { call } = rig();
    const body = JSON.stringify({ pad: "x".repeat(17 * 1024) });
    const res = await call({ ...exportCall, body, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-goodparts-expected-uid": USER_A } });
    expect(res.status).toBe(413);
  });

  it("is limited to 2 per hour per sub, with Retry-After", async () => {
    const { call } = rig({ answer: () => ({ status: 200, body: {} }) });
    expect((await call(exportCall)).status).toBe(200);
    expect((await call(exportCall)).status).toBe(200);
    const res = await call(exportCall);
    expect(res.status).toBe(429);
    expect(json(res)).toEqual({ error: "rate_limited" });
    expect(res.headers["retry-after"]).toBe("1800");
  });

  it("answers 405 to GET, with Allow", async () => {
    const { call } = rig();
    const res = await call({ url: "/vault/v1/export" });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("POST");
  });
});

describe("authentication and limits", () => {
  it("answers 401 without a bearer, and never verifies or queries", async () => {
    const { call, verified, requests } = rig();
    const res = await call({ headers: {} });
    expect(res.status).toBe(401);
    expect(json(res)).toEqual({ error: "not_authenticated" });
    expect(verified).toEqual([]);
    expect(requests).toEqual([]);
  });

  it.each([
    [{ ok: false, status: 401, error: "not_authenticated" }],
    [{ ok: false, status: 403, error: "auth_method_not_allowed" }],
    [{ ok: false, status: 503, error: "auth_unavailable" }],
  ] as const)("passes the verifier's refusal through: %o", async (auth) => {
    const { call, requests } = rig({ auth });
    const res = await call({});
    expect(res.status).toBe(auth.status);
    expect(json(res)).toEqual({ error: auth.error });
    expect(requests).toEqual([]);
  });

  it("applies the per-IP bucket before verifying anything", async () => {
    const limiters = { ...createVaultLimiters(() => NOW_MS), perIp: new TokenBucketLimiter({ capacity: 1, refillPerMinute: 1, maxKeys: 10, now: () => NOW_MS }) };
    const { call, verified } = rig({ limiters });
    expect((await call({})).status).toBe(200);
    const res = await call({});
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("60");
    expect(verified).toHaveLength(1);
    expect((await call({ ip: "203.0.113.9" })).status).toBe(200);
  });

  it("applies the per-sub bucket after auth: 60 burst", async () => {
    const { call } = rig();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i++) statuses.push((await call({ ip: `192.0.2.${i}` })).status);
    expect(statuses.slice(0, 60).every((s) => s === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });
});

describe("routing", () => {
  it.each(["/vault/v1/unknown", "/vault/v2/entries", "/vault/v1/entries/x/y", "/vault/", "/vault/v1/rpc/export_account_data"])(
    "answers an unknown vault path %s with a bare 404",
    async (url) => {
      const { call, verified } = rig();
      const res = await call({ url });
      expect(res.status).toBe(404);
      expect(res.body).toBe("");
      expect(verified).toEqual([]);
    },
  );

  it("answers 405 to POST on a read route", async () => {
    const { call } = rig();
    const res = await call({ method: "POST", url: "/vault/v1/parts" });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("GET");
  });

  it("refuses a GET with a body", async () => {
    const { call } = rig();
    expect((await call({ body: "{}" })).status).toBe(400);
  });
});

describe("upstream and codec failures", () => {
  it("passes upstream_unavailable through as 503", async () => {
    const { call } = rig({ answer: () => ({ status: 503 }) });
    const res = await call({});
    expect(res.status).toBe(503);
    expect(json(res)).toEqual({ error: "upstream_unavailable" });
  });

  it("maps a PostgREST 401 to 401", async () => {
    const { call } = rig({ answer: () => ({ status: 401, body: { message: "JWT expired" } }) });
    expect((await call({})).status).toBe(401);
  });

  it("answers 500 decrypt_failed from the codec", async () => {
    const codec: FieldCodec = {
      async openField() {
        throw new VaultHttpError(500, "decrypt_failed");
      },
    };
    const { call } = rig({ codec, answer: () => ({ status: 200, body: [{ id: ID, created_at: TS, title: "t" }] }) });
    const res = await call({});
    expect(res.status).toBe(500);
    expect(json(res)).toEqual({ error: "decrypt_failed" });
  });

  it("answers 410 gone for a shredded user", async () => {
    const codec: FieldCodec = {
      async openField() {
        throw new VaultHttpError(410, "gone");
      },
    };
    const { call } = rig({ codec, answer: () => ({ status: 200, body: [{ id: ID, created_at: TS, title: "t" }] }) });
    expect((await call({})).status).toBe(410);
  });

  it("answers 500 internal for anything unexpected, with no detail", async () => {
    const codec: FieldCodec = {
      async openField() {
        throw new Error("boom with details");
      },
    };
    const { call } = rig({ codec, answer: () => ({ status: 200, body: [{ id: ID, created_at: TS, title: "t" }] }) });
    const res = await call({});
    expect(res.status).toBe(500);
    expect(res.body).toBe('{"error":"internal"}');
  });
});
