import { describe, expect, it } from "vitest";
import type { FieldCodec } from "../../vault/codec.ts";
import { plaintextCodec } from "../../vault/codec.ts";
import { createVaultLimiters } from "../../vault/limits.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import {
  APPEARANCES_SELECT,
  ENTRIES_SELECT,
  FINDINGS_SELECT,
  LETTERS_SELECT,
  PARTS_SELECT,
  PERSON_APPEARANCES_SELECT,
  PERSONS_SELECT,
  REVIEW_PARTS_SELECT,
  REVIEW_PERSONS_SELECT,
  SUGGESTION_RUNS_SELECT,
  SUGGESTIONS_SELECT,
} from "../../vault/queries.ts";
import { selectColumns } from "../../vault/select-columns.ts";
import { createVaultHandler, type VaultRequest, type VaultResponse } from "../../vault/routes.ts";
import { ANON_KEY, type FakeAnswer, fakeFetch, NOW_MS, type RecordedRequest, SESSION_A, SUPABASE_URL, USER_A } from "./helpers.ts";

/**
 * The reads reads.ts added (GOO-1034 PR1): each mirrors one app query with a fixed select and fixed
 * filters, scoped to the caller, and runs content through the codec. Synthetic text only.
 */

const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln";
const ID = "33333333-3333-4333-8333-333333333333";
const ID2 = "44444444-4444-4444-8444-444444444444";

type Answer = (req: RecordedRequest) => FakeAnswer | undefined;

/** A codec that marks every content value it opened, so a test sees which columns went through it. */
const markingCodec: FieldCodec = {
  async openField({ column, plaintext, sealed }) {
    return sealed !== undefined && sealed !== null ? `opened:${column}` : plaintext;
  },
};

function rig(answer?: Answer, codec: FieldCodec = plaintextCodec) {
  const fake = fakeFetch((req) => answer?.(req) ?? { status: 200, body: [] });
  const handler = createVaultHandler({
    verify: async () => ({ ok: true, user: { sub: USER_A, sessionId: SESSION_A } }),
    postgrest: new PostgrestClient({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, fetch: fake.fetch }),
    codec,
    limiters: createVaultLimiters(() => NOW_MS),
    now: () => NOW_MS,
    log: () => {},
  });
  const get = (url: string, req: Partial<VaultRequest> = {}): Promise<VaultResponse> =>
    handler({ method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` }, body: "", ip: "198.51.100.7", ...req });
  return { get, requests: fake.requests };
}

const json = (res: VaultResponse) => JSON.parse(res.body) as Record<string, unknown>;
const only = (requests: RecordedRequest[]) => {
  expect(requests).toHaveLength(1);
  return requests[0] as RecordedRequest;
};
const params = (req: RecordedRequest) => [...req.url.searchParams.entries()];
const rpcArgs = (req: RecordedRequest) => JSON.parse(req.body ?? "null") as Record<string, unknown>;

describe("GET /vault/v1/parts/:id", () => {
  it("reads one part by id and sub with the sealed siblings, 404 when none", async () => {
    const { get, requests } = rig((req) => (req.url.pathname === "/rest/v1/parts" ? { status: 200, body: [{ id: ID, name: "Plain Rowan" }] } : undefined));
    const res = await get(`/vault/v1/parts/${ID.toUpperCase()}`);
    // canonical_name is derived from the opened name: the stored column is revoked with the plaintext (M1).
    expect(json(res)).toEqual({ part: { id: ID, name: "Plain Rowan", canonical_name: "plain_rowan" } });
    expect(params(only(requests))).toEqual([
      ["select", PARTS_SELECT],
      ["id", `eq.${ID}`],
      ["user_id", `eq.${USER_A}`],
      ["limit", "1"],
    ]);
    const empty = rig();
    expect((await empty.get(`/vault/v1/parts/${ID}`)).status).toBe(404);
    expect((await empty.get("/vault/v1/parts/not-a-uuid")).status).toBe(400);
  });
});

describe("GET /vault/v1/parts/:id/appearances", () => {
  it("lived: newest first by the link's created_at, imports excluded (journalLibrary.ts readAppearances)", async () => {
    const { get, requests } = rig();
    await get(`/vault/v1/parts/${ID}/appearances?limit=5`);
    expect(params(only(requests))).toEqual([
      ["select", APPEARANCES_SELECT],
      ["part_id", `eq.${ID}`],
      ["user_id", `eq.${USER_A}`],
      ["entries.source", "neq.import"],
      ["order", "created_at.desc.nullslast"],
      ["limit", "5"],
    ]);
  });

  it("imported: by the entry's occurred_at, undated last", async () => {
    const { get, requests } = rig();
    await get(`/vault/v1/parts/${ID}/appearances?provenance=imported`);
    const p = params(only(requests));
    expect(p).toContainEqual(["entries.source", "eq.import"]);
    expect(p).toContainEqual(["order", "entries(occurred_at).desc.nullslast"]);
    expect(p).toContainEqual(["limit", "50"]);
  });

  it("embeds the entry's own created_at beside source and occurred_at, plaintext timestamps (goodparts-izw)", () => {
    expect(selectColumns("entry_parts", APPEARANCES_SELECT).filter((c) => c.table === "entries")).toEqual([
      { table: "entries", column: "source" },
      { table: "entries", column: "occurred_at" },
      { table: "entries", column: "created_at" },
    ]);
  });

  it("passes the entry embed through as read, created_at included", async () => {
    const entries = { source: "take", occurred_at: null, created_at: "2026-08-03T10:00:00.123456+00:00" };
    const { get } = rig(() => ({ status: 200, body: [{ entry_id: ID, quote: null, quote_enc: "\\x01", key_version: 1, entries }] }), markingCodec);
    expect(json(await get(`/vault/v1/parts/${ID}/appearances`))).toEqual({
      items: [{ entry_id: ID, quote: "opened:quote", entries }],
      next_cursor: null,
    });
  });

  it("opens the quote, and refuses an unknown provenance", async () => {
    const { get } = rig(
      () => ({ status: 200, body: [{ entry_id: ID, quote: null, quote_enc: "\\x01", key_version: 1, entries: { source: "take" } }] }),
      markingCodec,
    );
    expect(json(await get(`/vault/v1/parts/${ID}/appearances`))).toEqual({
      items: [{ entry_id: ID, quote: "opened:quote", entries: { source: "take" } }],
      next_cursor: null,
    });
    expect((await get(`/vault/v1/parts/${ID}/appearances?provenance=all`)).status).toBe(400);
  });
});

describe("GET /vault/v1/entries/:id/findings", () => {
  const row = {
    id: ID,
    reflection: null,
    reflection_enc: "\\x01",
    key_version: 1,
    entry_parts: [{ part_id: ID2, parts: { name: null, name_enc: "\\x01", key_version: 1, first_seen: null } }],
    entry_persons: [{ person_id: ID2, persons: { name: "Plain Dana", name_enc: null, key_version: null, first_mentioned: null } }],
  };
  const isRefs = (req: RecordedRequest) => req.url.pathname.endsWith("/rpc/vault_entry_insight_refs");

  it("reads the findings select and opens the reflection and the embedded names", async () => {
    const { get, requests } = rig((req) => ({ status: 200, body: isRefs(req) ? [] : [row] }), markingCodec);
    const res = await get(`/vault/v1/entries/${ID}/findings`);
    expect(requests).toHaveLength(2);
    expect(params(requests[0] as RecordedRequest)).toEqual([
      ["select", FINDINGS_SELECT],
      ["id", `eq.${ID}`],
      ["user_id", `eq.${USER_A}`],
      ["limit", "1"],
    ]);
    expect(FINDINGS_SELECT).not.toContain("insight_entries");
    expect(json(res)).toEqual({
      entry: {
        id: ID,
        reflection: "opened:reflection",
        entry_parts: [{ part_id: ID2, parts: { name: "opened:name", first_seen: null } }],
        entry_persons: [{ person_id: ID2, persons: { name: "Plain Dana", first_mentioned: null } }],
        insight_entries: [],
      },
    });
  });

  it("attaches the insights vault_entry_insight_refs names, a sealed-only one included, in the embed's shape (GOO-1165)", async () => {
    // The RPC answers ids and expiry past insights_select_own; the embed would have dropped the sealed-only row.
    const refs = [
      { id: ID2, expires_at: null },
      { id: ID, expires_at: "2027-01-01T00:00:00+00:00" },
    ];
    const { get, requests } = rig((req) => ({ status: 200, body: isRefs(req) ? refs : [row] }));
    const res = await get(`/vault/v1/entries/${ID}/findings`);
    const rpcReq = requests.find(isRefs) as RecordedRequest;
    expect(rpcArgs(rpcReq)).toEqual({ p_entry_id: ID });
    expect(rpcReq.headers["x-goodparts-expected-uid"]).toBe(USER_A);
    expect((json(res).entry as Record<string, unknown>).insight_entries).toEqual([
      { insights: { id: ID2, expires_at: null } },
      { insights: { id: ID, expires_at: "2027-01-01T00:00:00+00:00" } },
    ]);
  });

  it("answers 502 when the references are not rows", async () => {
    const { get } = rig((req) => ({ status: 200, body: isRefs(req) ? [{ expires_at: null }] : [row] }));
    expect((await get(`/vault/v1/entries/${ID}/findings`)).status).toBe(502);
  });

  it("answers 404 when the entry is not the caller's, before any reference is read", async () => {
    const { get, requests } = rig();
    expect((await get(`/vault/v1/entries/${ID}/findings`)).status).toBe(404);
    expect(requests).toHaveLength(1);
  });
});

describe("GET /vault/v1/letters", () => {
  it("lists the letters to a part, newest first (journalLetters.ts)", async () => {
    const { get, requests } = rig();
    await get(`/vault/v1/letters?part_id=${ID}&limit=3`);
    expect(params(only(requests))).toEqual([
      ["select", LETTERS_SELECT],
      ["letter_part_id", `eq.${ID}`],
      ["user_id", `eq.${USER_A}`],
      ["order", "created_at.desc"],
      ["limit", "3"],
    ]);
  });

  it("or to a person, and needs exactly one of the two", async () => {
    const { get, requests } = rig();
    await get(`/vault/v1/letters?person_id=${ID}`);
    expect(params(only(requests))).toContainEqual(["letter_person_id", `eq.${ID}`]);
    expect((await get("/vault/v1/letters")).status).toBe(400);
    expect((await get(`/vault/v1/letters?part_id=${ID}&person_id=${ID2}`)).status).toBe(400);
  });
});

describe("GET /vault/v1/part-suggestions and /part-suggestion-runs", () => {
  it("reads a run's open and confirmed suggestions by confidence (journalImports.ts)", async () => {
    const { get, requests } = rig();
    await get(`/vault/v1/part-suggestions?run_id=${ID}`);
    expect(params(only(requests))).toEqual([
      ["select", SUGGESTIONS_SELECT],
      ["run_id", `eq.${ID}`],
      ["user_id", `eq.${USER_A}`],
      ["status", "in.(open,confirmed)"],
      ["order", "confidence.desc"],
    ]);
    expect((await get("/vault/v1/part-suggestions")).status).toBe(400);
  });

  it("reads the runs' state for a source kind, no content", async () => {
    const { get, requests } = rig();
    await get("/vault/v1/part-suggestion-runs?source_kind=journal_export");
    expect(only(requests).url.pathname).toBe("/rest/v1/part_suggestion_run_status");
    expect(params(requests[0] as RecordedRequest)).toEqual([
      ["select", SUGGESTION_RUNS_SELECT],
      ["source_kind", "eq.journal_export"],
      ["user_id", `eq.${USER_A}`],
      ["order", "created_at.desc"],
    ]);
    expect((await get("/vault/v1/part-suggestion-runs?source_kind=chatgpt")).status).toBe(400);
    expect((await get("/vault/v1/part-suggestion-runs")).status).toBe(400);
  });
});

describe("GET /vault/v1/system/edges", () => {
  const candidate = {
    relationship_id: ID,
    relationship_type: "supportive",
    source_part_id: ID,
    source_name: "Plain Guard",
    source_description: null,
    source_summary: "Guards.",
    source_name_aliases: [],
    source_beliefs: [],
    source_triggers: [],
    source_sealed: { description_enc: "\\x01", key_version: 1 },
    target_part_id: ID2,
    target_name: "Plain Small",
    target_sealed: {},
    evidence: [],
  };

  it("calls vault_system_edges, opens each endpoint's sealed values into its plaintext fields and drops the sealed ones", async () => {
    const { get, requests } = rig(() => ({ status: 200, body: [candidate] }), markingCodec);
    const res = await get(`/vault/v1/system/edges?part_id=${ID}`);
    const req = only(requests);
    expect(req.url.pathname).toBe("/rest/v1/rpc/vault_system_edges");
    expect(rpcArgs(req)).toEqual({ p_part_id: ID });
    const [edge] = json(res).items as Record<string, unknown>[];
    expect(edge?.source_description).toBe("opened:description");
    expect(edge?.source_summary).toBe("Guards.");
    expect(edge?.target_name).toBe("Plain Small");
    expect(edge).not.toHaveProperty("source_sealed");
    expect(edge).not.toHaveProperty("target_sealed");
  });

  it("without a part id asks for every edge", async () => {
    const { get, requests } = rig();
    await get("/vault/v1/system/edges");
    expect(rpcArgs(only(requests))).toEqual({ p_part_id: null });
  });
});

describe("GET /vault/v1/parts/:id/undoable-merge and /persons/:id/related-parts", () => {
  it("opens the undoable merge's secondary name from the snapshot, null when there is none", async () => {
    const { get, requests } = rig(
      () => ({ status: 200, body: { merge_id: ID2, merged_at: "2026-10-08T11:00:00Z", secondary_name: null, secondary_name_enc: "\\x01", key_version: 1 } }),
      markingCodec,
    );
    expect(json(await get(`/vault/v1/parts/${ID}/undoable-merge`))).toEqual({
      merge: { merge_id: ID2, merged_at: "2026-10-08T11:00:00Z", secondary_name: "opened:name" },
    });
    expect(rpcArgs(only(requests))).toEqual({ p_primary_part_id: ID });
    const none = rig(() => ({ status: 200, body: null }));
    expect(json(await none.get(`/vault/v1/parts/${ID}/undoable-merge`))).toEqual({ merge: null });
  });

  it("opens the related parts' names", async () => {
    const { get, requests } = rig(
      () => ({ status: 200, body: [{ part_id: ID2, name: null, name_enc: "\\x01", key_version: 1, co_occurrences: 2 }] }),
      markingCodec,
    );
    expect(json(await get(`/vault/v1/persons/${ID}/related-parts?limit=8`))).toEqual({
      items: [{ part_id: ID2, name: "opened:name", co_occurrences: 2 }],
      next_cursor: null,
    });
    expect(rpcArgs(only(requests))).toEqual({ p_person_id: ID, p_limit: 8 });
  });
});

describe("GET /vault/v1/insights, opened", () => {
  it("runs each listed insight and its embeds through the codec", async () => {
    const row = {
      id: ID,
      created_at: "2026-10-08T11:00:00+00:00",
      title: null,
      title_enc: "\\x01",
      key_version: 1,
      insight_entries: [{ entries: { id: ID2, title: null, title_enc: "\\x01", key_version: 1 } }],
      insight_parts: [{ parts: { id: ID2, name: null, name_enc: "\\x01", key_version: 1 } }],
    };
    const { get } = rig(() => ({ status: 200, body: [row] }), markingCodec);
    expect(json(await get("/vault/v1/insights"))).toEqual({
      items: [
        {
          id: ID,
          created_at: "2026-10-08T11:00:00+00:00",
          title: "opened:title",
          insight_entries: [{ entries: { id: ID2, title: "opened:title" } }],
          insight_parts: [{ parts: { id: ID2, name: "opened:name" } }],
        },
      ],
      next_cursor: null,
    });
  });
});

describe("GET /vault/v1/insights/:id", () => {
  it("reads one insight through vault_insight and opens it, 404 for null", async () => {
    const { get, requests } = rig(
      () => ({ status: 200, body: { id: ID, title: null, title_enc: "\\x01", key_version: 1, insight_entries: [], insight_parts: [] } }),
      markingCodec,
    );
    expect(json(await get(`/vault/v1/insights/${ID}`))).toEqual({
      insight: { id: ID, title: "opened:title", insight_entries: [], insight_parts: [] },
    });
    expect(rpcArgs(only(requests))).toEqual({ p_id: ID });
    const none = rig(() => ({ status: 200, body: null }));
    expect((await none.get(`/vault/v1/insights/${ID}`)).status).toBe(404);
  });
});

describe("GET /vault/v1/review-facts (GOO-1034 PR5a)", () => {
  const P1 = ID;
  const P2 = ID2;
  const M1 = "55555555-5555-4555-8555-555555555555";
  const answers: Answer = (req) => {
    if (req.url.pathname === "/rest/v1/parts") {
      return {
        status: 200,
        body: [
          { id: P1, name: "Plain Rowan", description: "a synthetic description", description_set_by: "user", description_model_written_at: null },
          { id: P2, name: "Plain Ash", description: "   ", description_set_by: null, description_model_written_at: "2026-10-01T00:00:00Z" },
        ],
      };
    }
    if (req.url.pathname === "/rest/v1/persons") {
      return { status: 200, body: [{ id: M1, name: "Plain Kit", name_aliases: ["Kit"], kind: "person", relationship_set_by: "model" }] };
    }
    return undefined;
  };

  it("reads each list by id and sub, and answers whether a part has a description, never the text", async () => {
    const { get, requests } = rig(answers);
    const res = await get(`/vault/v1/review-facts?part_ids=${P1.toUpperCase()},${P2},${P1}&person_ids=${M1}`);
    expect(res.status).toBe(200);
    expect(json(res)).toEqual({
      parts: [
        { id: P1, name: "Plain Rowan", description_set_by: "user", description_model_written_at: null, has_description: true },
        { id: P2, name: "Plain Ash", description_set_by: null, description_model_written_at: "2026-10-01T00:00:00Z", has_description: false },
      ],
      persons: [{ id: M1, name: "Plain Kit", name_aliases: ["Kit"], kind: "person", relationship_set_by: "model" }],
    });
    expect(res.body).not.toContain("synthetic description");
    const byTable = new Map(requests.map((r) => [r.url.pathname, params(r)]));
    expect(byTable.get("/rest/v1/parts")).toEqual([
      ["select", REVIEW_PARTS_SELECT],
      ["id", `in.(${P1},${P2})`],
      ["user_id", `eq.${USER_A}`],
      ["order", "id"],
    ]);
    expect(byTable.get("/rest/v1/persons")).toEqual([
      ["select", REVIEW_PERSONS_SELECT],
      ["id", `in.(${M1})`],
      ["user_id", `eq.${USER_A}`],
      ["order", "id"],
    ]);
  });

  it("opens sealed-only names, descriptions and aliases, and drops the sealed fields", async () => {
    const sealed = "\\x00";
    const { get } = rig((req) => {
      if (req.url.pathname === "/rest/v1/parts") {
        return {
          status: 200,
          body: [{ id: P1, name: null, name_enc: sealed, description: null, description_enc: sealed, key_version: 1,
            description_set_by: null, description_model_written_at: null }],
        };
      }
      return { status: 200, body: [{ id: M1, name: null, name_enc: sealed, name_aliases: null, name_aliases_enc: sealed,
        key_version: 1, kind: null, relationship_set_by: null }] };
    }, markingCodec);
    expect(json(await get(`/vault/v1/review-facts?part_ids=${P1}&person_ids=${M1}`))).toEqual({
      parts: [{ id: P1, name: "opened:name", description_set_by: null, description_model_written_at: null, has_description: true }],
      persons: [{ id: M1, name: "opened:name", name_aliases: "opened:name_aliases", kind: null, relationship_set_by: null }],
    });
  });

  it("asks nothing for a list it was not given, and another account's ids are simply absent", async () => {
    const { get, requests } = rig();
    expect(json(await get("/vault/v1/review-facts"))).toEqual({ parts: [], persons: [] });
    expect(json(await get("/vault/v1/review-facts?part_ids=&person_ids="))).toEqual({ parts: [], persons: [] });
    expect(requests).toHaveLength(0);
    // RLS and the sub filter answer an id that is not the caller's with no row.
    expect(json(await get(`/vault/v1/review-facts?person_ids=${M1}`))).toEqual({ parts: [], persons: [] });
    expect(requests.map((r) => r.url.pathname)).toEqual(["/rest/v1/persons"]);
  });

  it.each([
    ["a member that is not a uuid", `part_ids=${P1},not-a-uuid`],
    ["an empty member", `part_ids=${P1},`],
    ["a list named twice", `person_ids=${M1}&person_ids=${M1}`],
    ["more ids than one review names", `part_ids=${Array.from({ length: 101 }, () => P1).join(",")}`],
    ["a parameter the route does not take", `part_ids=${P1}&select=*`],
  ])("%s is 400 and calls nothing", async (_label, query) => {
    const { get, requests } = rig();
    expect((await get(`/vault/v1/review-facts?${query}`)).status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it("takes as many ids as one review may name", async () => {
    const { get } = rig();
    expect((await get(`/vault/v1/review-facts?part_ids=${Array.from({ length: 100 }, () => P1).join(",")}`)).status).toBe(200);
  });
});

describe("the new reads take no client-controlled query", () => {
  it.each([
    `/vault/v1/letters?part_id=${ID}&select=*`,
    `/vault/v1/part-suggestions?run_id=${ID}&order=name.asc`,
    "/vault/v1/system/edges?user_id=eq.x",
    `/vault/v1/parts/${ID}/appearances?offset=10`,
    `/vault/v1/persons/${ID}/related-parts?p_limit=5`,
  ])("%s is 400 and calls nothing", async (url) => {
    const { get, requests } = rig();
    expect((await get(url)).status).toBe(400);
    expect(requests).toHaveLength(0);
  });
});

describe("GET /vault/v1/persons/:id and /persons/:id/appearances", () => {
  it("reads one person by id and sub with the sealed siblings, 404 when none", async () => {
    const { get, requests } = rig((req) => (req.url.pathname === "/rest/v1/persons" ? { status: 200, body: [{ id: ID, name: "Plain Dana" }] } : undefined));
    expect(json(await get(`/vault/v1/persons/${ID}`))).toEqual({ person: { id: ID, name: "Plain Dana", canonical_name: "plain_dana" } });
    expect(params(only(requests))).toEqual([
      ["select", PERSONS_SELECT],
      ["id", `eq.${ID}`],
      ["user_id", `eq.${USER_A}`],
      ["limit", "1"],
    ]);
    expect((await rig().get(`/vault/v1/persons/${ID}`)).status).toBe(404);
  });

  it("lists where a person was mentioned, newest first, the context opened (journalLibrary.ts loadMentionAppearances)", async () => {
    const { get, requests } = rig(
      () => ({ status: 200, body: [{ entry_id: ID2, context: null, context_enc: "\\x01", key_version: 1, created_at: null }] }),
      markingCodec,
    );
    expect(json(await get(`/vault/v1/persons/${ID}/appearances?limit=7`))).toEqual({
      items: [{ entry_id: ID2, context: "opened:context", created_at: null }],
      next_cursor: null,
    });
    expect(params(only(requests))).toEqual([
      ["select", PERSON_APPEARANCES_SELECT],
      ["person_id", `eq.${ID}`],
      ["user_id", `eq.${USER_A}`],
      ["order", "created_at.desc.nullslast"],
      ["limit", "7"],
    ]);
  });
});

describe("GET /vault/v1/entries/written", () => {
  const FROM = "2026-10-01T00:00:00.000Z";
  const TO = "2026-10-08T00:00:00.000Z";

  it("takes by created_at, imports by occurred_at, enriched only (the definition since GOO-1034 PR4 removed the app's)", async () => {
    const { get, requests } = rig();
    await get(`/vault/v1/entries/written?from=${FROM}&to=${TO}&limit=20`);
    expect(params(only(requests))).toEqual([
      ["select", ENTRIES_SELECT],
      ["user_id", `eq.${USER_A}`],
      [
        "or",
        `(and(source.eq.take,created_at.gte."${FROM}",created_at.lt."${TO}"),and(source.eq.import,occurred_at.gte."${FROM}",occurred_at.lt."${TO}"))`,
      ],
      ["status", "eq.enriched"],
      ["order", "created_at.desc"],
      ["limit", "20"],
    ]);
  });

  it("opens the entries, and refuses a missing or malformed instant before any call", async () => {
    const { get } = rig(() => ({ status: 200, body: [{ id: ID, title: null, title_enc: "\\x01", key_version: 1 }] }), markingCodec);
    expect(json(await get(`/vault/v1/entries/written?from=${FROM}&to=${TO}`))).toEqual({
      items: [{ id: ID, title: "opened:title" }],
      next_cursor: null,
    });
    const bare = rig();
    for (const query of ["", `from=${FROM}`, `from=${FROM}&to=next-week`, `from=2026-10-01&to=${TO}`, `from=${FROM}&to=${TO}&offset=1`]) {
      expect((await bare.get(`/vault/v1/entries/written?${query}`)).status).toBe(400);
    }
    expect(bare.requests).toHaveLength(0);
  });
});
