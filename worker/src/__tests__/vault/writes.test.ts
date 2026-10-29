import { describe, expect, it } from "vitest";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { loadNameKeys, type NameKeyring } from "../../sealing/name-keys.ts";
import type { FieldCodec } from "../../vault/codec.ts";
import { plaintextCodec } from "../../vault/codec.ts";
import {
  bodyClassFor,
  createVaultLimiters,
  maxBodyBytesFor,
  TokenBucketLimiter,
  VAULT_LIMITS,
  vaultPathname,
} from "../../vault/limits.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import { type Admission, createVaultHandler, type VaultRequest, type VaultResponse } from "../../vault/routes.ts";
import { assertTranscript, assertVisitText, normalizeRelationship } from "../../vault/writes.ts";
import { ANON_KEY, type FakeAnswer, fakeFetch, NOW_MS, type RecordedRequest, SESSION_A, SUPABASE_URL, USER_A, USER_B } from "./helpers.ts";

const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln";
const ID = "33333333-3333-4333-8333-333333333333";
const PART = "44444444-4444-4444-8444-444444444444";
const PERSON = "55555555-5555-4555-8555-555555555555";
const NEW_ID = "66666666-6666-4666-8666-666666666666";
const TRANSCRIPT = "a synthetic morning walk by the river";

/**
 * The write routes' plumbing and ported checks: bodies, codes, headers, buckets and the account pin.
 * Every write is sealed since step 15's P4 (goodparts-b7f), so the rig carries one live key version;
 * writes-sealed.test.ts covers the sealed forms themselves. Synthetic text only.
 */
const ring = (): NameKeyring => {
  const v2 = KeySet.fromDek(Buffer.alloc(32, 7), USER_A, 2);
  return {
    currentKeys: async () => v2,
    liveVersions: async () => [2],
    keysFor: async (_user, version) => {
      if (version === 2) return v2;
      throw new KeyNotFoundError(version);
    },
  };
};

type Answer = (req: RecordedRequest) => FakeAnswer | Promise<FakeAnswer>;

/** Answers every RPC with a new uuid and every select with no rows, unless told otherwise. */
const defaultAnswer: Answer = (req) =>
  req.url.pathname.startsWith("/rest/v1/rpc/") ? { status: 200, body: NEW_ID } : { status: 200, body: [] };

function rig(answer: Answer = defaultAnswer, codec: FieldCodec = plaintextCodec) {
  const fake = fakeFetch(answer);
  const logs: unknown[] = [];
  const handler = createVaultHandler({
    verify: async () => ({ ok: true, user: { sub: USER_A, sessionId: SESSION_A } }),
    postgrest: new PostgrestClient({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, fetch: fake.fetch }),
    codec,
    nameKeys: (userId) => loadNameKeys(userId, { enabled: true, keyring: ring() }),
    limiters: createVaultLimiters(() => NOW_MS),
    now: () => NOW_MS,
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  const post = (url: string, body: unknown, req: Partial<VaultRequest> = {}): Promise<VaultResponse> =>
    handler({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-goodparts-expected-uid": USER_A },
      body: typeof body === "string" ? body : JSON.stringify(body),
      ip: "198.51.100.7",
      ...req,
    });
  return { post, handler, requests: fake.requests, logs };
}

const json = (res: VaultResponse) => JSON.parse(res.body) as Record<string, unknown>;
const rpcName = (req: RecordedRequest) => req.url.pathname.replace("/rest/v1/rpc/", "");
const rpcArgs = (req: RecordedRequest) => JSON.parse(req.body ?? "null") as Record<string, unknown>;

function onlyRpc(requests: RecordedRequest[]): RecordedRequest {
  const rpcs = requests.filter((r) => r.url.pathname.startsWith("/rest/v1/rpc/"));
  expect(rpcs).toHaveLength(1);
  return rpcs[0] as RecordedRequest;
}

describe("POST /vault/v1/entries", () => {
  it("calls submit_entry_sealed with the caller's JWT and expected-caller header, and returns the id", async () => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT, prompt_id: ID.toUpperCase(), client_key: "k1" });
    expect(res.status).toBe(200);
    expect(json(res)).toEqual({ id: NEW_ID });
    const req = onlyRpc(requests);
    expect(rpcName(req)).toBe("submit_entry_sealed");
    expect(rpcArgs(req)).toMatchObject({
      p_transcript: TRANSCRIPT,
      p_audio_duration: null,
      p_prompt_id: ID,
      p_client_key: "k1",
      p_subject_kind: null,
      p_subject_id: null,
      p_key_version: 2,
    });
    expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(req.headers.apikey).toBe(ANON_KEY);
    expect(req.headers["x-goodparts-expected-uid"]).toBe(USER_A);
  });

  it.each([
    ["a blank transcript", "   ", "empty_transcript"],
    ["four words", "one two three four", "transcript_too_short"],
  ])("refuses %s with the RPC's code and never calls PostgREST", async (_label, transcript, code) => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/entries", { transcript });
    expect(res.status).toBe(422);
    expect(json(res)).toEqual({ error: code });
    expect(requests).toHaveLength(0);
  });

  it.each([
    ["an unknown key", { transcript: TRANSCRIPT, user_id: USER_A }],
    ["a non-string transcript", { transcript: 5 }],
    ["a non-uuid prompt", { transcript: TRANSCRIPT, prompt_id: "nope" }],
    ["a non-finite duration", { transcript: TRANSCRIPT, audio_duration: "12" }],
    ["an array body", [TRANSCRIPT]],
  ])("refuses %s with 400", async (_label, body) => {
    const { post, requests } = rig();
    expect((await post("/vault/v1/entries", body)).status).toBe(400);
    expect(requests).toHaveLength(0);
  });

  it("refuses an empty body and a non-JSON content type", async () => {
    const { post } = rig();
    expect((await post("/vault/v1/entries", "")).status).toBe(400);
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT }, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(400);
  });

  it("checks a letter's roster part under the caller, then calls submit_letter_entry_sealed", async () => {
    const { post, requests } = rig((req) =>
      req.url.pathname === "/rest/v1/parts" ? { status: 200, body: [{ name: "The Gardener" }] } : defaultAnswer(req),
    );
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT, letter_kind: "to_part", letter_part_id: PART });
    expect(json(res)).toEqual({ id: NEW_ID });
    const select = requests[0] as RecordedRequest;
    expect(select.url.pathname).toBe("/rest/v1/parts");
    expect([...select.url.searchParams.entries()]).toEqual([
      // The sealed name only (step 15, P4): opened, then resealed as the addressee. M1 revokes the plaintext.
      ["select", "name_enc,key_version"],
      ["id", `eq.${PART}`],
      ["user_id", `eq.${USER_A}`],
      ["limit", "1"],
    ]);
    const rpc = onlyRpc(requests);
    expect(rpcName(rpc)).toBe("submit_letter_entry_sealed");
    expect(rpcArgs(rpc)).toMatchObject({
      p_transcript: TRANSCRIPT,
      p_letter_kind: "to_part",
      p_letter_part_id: PART,
      p_letter_person_id: null,
      p_letter_name: null,
    });
  });

  it("reads only person-kind rows for a person letter", async () => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT, letter_kind: "to_person", letter_person_id: PERSON });
    expect(res.status).toBe(403);
    expect(json(res)).toEqual({ error: "letter_person_not_owned" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url.searchParams.get("kind")).toBe("eq.person");
  });

  it("refuses a part letter the caller does not own before any RPC", async () => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT, letter_kind: "from_part", letter_part_id: PART });
    expect(json(res)).toEqual({ error: "letter_part_not_owned" });
    expect(requests.filter((r) => r.url.pathname.startsWith("/rest/v1/rpc/"))).toHaveLength(0);
  });

  it("refuses a Self letter and addressee fields without a kind", async () => {
    const { post, requests } = rig();
    const self = await post("/vault/v1/entries", { transcript: TRANSCRIPT, letter_kind: "to_part", letter_name: " Myself " });
    expect(json(self)).toEqual({ error: "letter_self_is_not_a_part" });
    const orphan = await post("/vault/v1/entries", { transcript: TRANSCRIPT, letter_name: "The Gardener" });
    expect(json(orphan)).toEqual({ error: "letter_kind_unknown" });
    expect(requests).toHaveLength(0);
  });

  it("reads a missing or null transcript as blank, as submit_entry does", async () => {
    const { post, requests } = rig();
    expect(json(await post("/vault/v1/entries", { prompt_id: ID }))).toEqual({ error: "empty_transcript" });
    expect(json(await post("/vault/v1/entries", { transcript: null }))).toEqual({ error: "empty_transcript" });
    expect(requests).toHaveLength(0);
  });

  it("skips the addressee check on a replay the RPC would return untouched", async () => {
    const { post, requests } = rig((req) =>
      req.url.pathname === "/rest/v1/entries" ? { status: 200, body: [{ status: "complete", letter_kind: null }] } : defaultAnswer(req),
    );
    const res = await post("/vault/v1/entries", {
      transcript: TRANSCRIPT,
      client_key: " k1 ",
      letter_kind: "to_part",
      letter_part_id: PART,
    });
    expect(json(res)).toEqual({ id: NEW_ID });
    const probe = requests[0] as RecordedRequest;
    expect(probe.url.pathname).toBe("/rest/v1/entries");
    expect([...probe.url.searchParams.entries()]).toEqual([
      ["select", "status,letter_kind,key_version"],
      ["user_id", `eq.${USER_A}`],
      ["client_submit_key", "eq.k1"],
      ["limit", "1"],
    ]);
    // No parts lookup: the deleted part would have refused a retry of an admitted letter.
    expect(requests.map((r) => r.url.pathname)).toEqual(["/rest/v1/entries", "/rest/v1/rpc/submit_letter_entry_sealed"]);
  });

  it.each([
    ["a failed entry with no letter, which the RPC admits again", [{ status: "failed", letter_kind: null }]],
    ["no entry under the key", []],
  ])("checks the addressee for %s", async (_label, rows) => {
    const { post, requests } = rig((req) =>
      req.url.pathname === "/rest/v1/entries" ? { status: 200, body: rows } : defaultAnswer(req),
    );
    const res = await post("/vault/v1/entries", {
      transcript: TRANSCRIPT,
      client_key: "k1",
      letter_kind: "to_part",
      letter_part_id: PART,
    });
    expect(json(res)).toEqual({ error: "letter_part_not_owned" });
    expect(requests.map((r) => r.url.pathname)).toEqual(["/rest/v1/entries", "/rest/v1/parts"]);
  });

  it("skips the addressee check on a failed 'mcp:' entry, which submit_entry never admits again", async () => {
    // 20261010003000_kill_switches.sql: a connector key's existing row is returned untouched,
    // whatever its status, so the letter wrapper never checks the addressee.
    const { post, requests } = rig((req) =>
      req.url.pathname === "/rest/v1/entries" ? { status: 200, body: [{ status: "failed", letter_kind: null }] } : defaultAnswer(req),
    );
    const res = await post("/vault/v1/entries", {
      transcript: TRANSCRIPT,
      client_key: "  mcp:k1 ",
      letter_kind: "to_part",
      letter_part_id: PART,
    });
    expect(json(res)).toEqual({ id: NEW_ID });
    expect(requests.map((r) => r.url.pathname)).toEqual(["/rest/v1/entries", "/rest/v1/rpc/submit_letter_entry_sealed"]);
  });

  it.each([
    ["an 'mcp:' key with no entry yet", "mcp:k1", []],
    ["a key that only contains 'mcp:' later", "k-mcp:1", [{ status: "failed", letter_kind: null }]],
  ])("still checks the addressee for %s", async (_label, clientKey, rows) => {
    const { post, requests } = rig((req) =>
      req.url.pathname === "/rest/v1/entries" ? { status: 200, body: rows } : defaultAnswer(req),
    );
    const res = await post("/vault/v1/entries", {
      transcript: TRANSCRIPT,
      client_key: clientKey,
      letter_kind: "to_part",
      letter_part_id: PART,
    });
    expect(json(res)).toEqual({ error: "letter_part_not_owned" });
    expect(requests.map((r) => r.url.pathname)).toEqual(["/rest/v1/entries", "/rest/v1/parts"]);
  });

  it("skips the addressee check when the failed entry already carries a letter", async () => {
    const { post, requests } = rig((req) =>
      req.url.pathname === "/rest/v1/entries" ? { status: 200, body: [{ status: "failed", letter_kind: "to_part" }] } : defaultAnswer(req),
    );
    await post("/vault/v1/entries", { transcript: TRANSCRIPT, client_key: "k1", letter_kind: "to_part", letter_part_id: PART });
    expect(requests.map((r) => r.url.pathname)).toEqual(["/rest/v1/entries", "/rest/v1/rpc/submit_letter_entry_sealed"]);
  });

  it("runs the transcript checks before the letter lookup", async () => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/entries", { transcript: "too short", letter_kind: "to_part", letter_part_id: PART });
    expect(json(res)).toEqual({ error: "transcript_too_short" });
    expect(requests).toHaveLength(0);
  });
});

describe("POST /vault/v1/entries/audio", () => {
  it("calls submit_audio_entry", async () => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/entries/audio", { storage_path: `${USER_A}/a.m4a`, audio_duration: 12.5 });
    expect(json(res)).toEqual({ id: NEW_ID });
    const req = onlyRpc(requests);
    expect(rpcName(req)).toBe("submit_audio_entry");
    expect(rpcArgs(req)).toEqual({
      p_storage_path: `${USER_A}/a.m4a`,
      p_audio_duration: 12.5,
      p_prompt_id: null,
      p_subject_kind: null,
      p_subject_id: null,
    });
  });

  it("calls submit_audio_letter_entry_sealed for a letter, with no transcript", async () => {
    const { post, requests } = rig();
    await post("/vault/v1/entries/audio", { storage_path: `${USER_A}/a.m4a`, letter_kind: "to_self_future" });
    expect(rpcName(onlyRpc(requests))).toBe("submit_audio_letter_entry_sealed");
  });

  it("probes an audio letter's replay by its trimmed storage path", async () => {
    const { post, requests } = rig((req) =>
      req.url.pathname === "/rest/v1/entries" ? { status: 200, body: [{ status: "processing", letter_kind: null }] } : defaultAnswer(req),
    );
    await post("/vault/v1/entries/audio", { storage_path: ` ${USER_A}/a.m4a `, letter_kind: "to_part", letter_part_id: PART });
    expect(requests[0]?.url.searchParams.get("audio_object_key")).toBe(`eq.${USER_A}/a.m4a`);
    expect(requests.map((r) => r.url.pathname)).toEqual(["/rest/v1/entries", "/rest/v1/rpc/submit_audio_letter_entry_sealed"]);
  });

  it("leaves a null storage path to the RPC's empty_storage_path", async () => {
    const { post, requests } = rig();
    await post("/vault/v1/entries/audio", {});
    expect(rpcArgs(onlyRpc(requests)).p_storage_path).toBeNull();
  });

  it("takes no transcript key", async () => {
    const { post } = rig();
    expect((await post("/vault/v1/entries/audio", { storage_path: "p", transcript: TRANSCRIPT })).status).toBe(400);
  });

  it("answers 405 to GET, with Allow: POST", async () => {
    const { handler } = rig();
    const res = await handler({ method: "GET", url: "/vault/v1/entries/audio", headers: {}, body: "", ip: "198.51.100.7" });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("POST");
  });
});

describe("POST /vault/v1/visits", () => {
  const visit = {
    kind: "part",
    part_id: PART,
    prompt_id: "notice-it",
    started_at: "2026-10-08T11:00:00Z",
    completed_at: "2026-10-08T11:05:00Z",
    stance: "curious",
    note: "a synthetic note",
  };

  it("calls create_visit_sealed with every argument named", async () => {
    const { post, requests } = rig();
    expect(json(await post("/vault/v1/visits", visit))).toEqual({ id: NEW_ID });
    const req = onlyRpc(requests);
    expect(rpcName(req)).toBe("create_visit_sealed");
    expect(rpcArgs(req)).toMatchObject({
      p_kind: "part",
      p_part_id: PART,
      p_prompt_id: "notice-it",
      p_started_at: "2026-10-08T11:00:00Z",
      p_completed_at: "2026-10-08T11:05:00Z",
      p_stance: "curious",
      p_label: null,
      p_note: "a synthetic note",
      p_client_key: null,
      p_edge_id: null,
    });
  });

  it("refuses an over-long note and a labelled part Visit before the RPC", async () => {
    const { post, requests } = rig();
    expect(json(await post("/vault/v1/visits", { ...visit, note: "n".repeat(2001) }))).toEqual({
      error: "visit_field_too_long",
    });
    expect(json(await post("/vault/v1/visits", { ...visit, label: "a label" }))).toEqual({ error: "invalid_visit_shape" });
    expect(requests).toHaveLength(0);
  });

  it("leaves null kind, prompt and times to create_visit's own codes", async () => {
    const { post, requests } = rig();
    await post("/vault/v1/visits", {});
    expect(rpcArgs(onlyRpc(requests))).toMatchObject({ p_kind: null, p_prompt_id: null, p_started_at: null });
  });

  it("answers a malformed timestamp (a data exception) with 400, not upstream_rejected", async () => {
    const { post } = rig(() => ({ status: 400, body: { code: "22007", message: "invalid input syntax for type timestamp" } }));
    const res = await post("/vault/v1/visits", { ...visit, started_at: "soon" });
    expect(res.status).toBe(400);
    expect(json(res)).toEqual({ error: "invalid_request" });
  });

  it("still lists visits on GET", async () => {
    const { handler, requests } = rig(() => ({ status: 200, body: [] }));
    const res = await handler({
      method: "GET",
      url: "/vault/v1/visits",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: "",
      ip: "198.51.100.7",
    });
    expect(res.status).toBe(200);
    expect(rpcName(onlyRpc(requests))).toBe("vault_list_visits");
  });
});

describe("POST /vault/v1/prompts/:id/resolve", () => {
  it("calls resolve_prompt with the path id, lowercased", async () => {
    const { post, requests } = rig(() => ({ status: 200, body: 1 }));
    const res = await post(`/vault/v1/prompts/${ID.toUpperCase()}/resolve`, { status: "dismissed" });
    expect(json(res)).toEqual({ updated: 1 });
    expect(rpcArgs(onlyRpc(requests))).toEqual({ p_prompt_id: ID, p_status: "dismissed" });
  });

  it("refuses a non-uuid id with 400 and an unknown status with the RPC's code", async () => {
    const { post, requests } = rig(() => ({ status: 200, body: 1 }));
    expect((await post("/vault/v1/prompts/nope/resolve", { status: "answered" })).status).toBe(400);
    expect(json(await post(`/vault/v1/prompts/${ID}/resolve`, { status: "open" }))).toEqual({
      error: "invalid_prompt_status",
    });
    expect(json(await post(`/vault/v1/prompts/${ID}/resolve`, {}))).toEqual({ error: "invalid_prompt_status" });
    expect(requests).toHaveLength(0);
  });

  it("treats an answer other than 0 or 1 as upstream_rejected", async () => {
    const { post } = rig(() => ({ status: 200, body: 2 }));
    expect(json(await post(`/vault/v1/prompts/${ID}/resolve`, { status: "answered" }))).toEqual({ error: "upstream_rejected" });
  });
});

describe("POST /vault/v1/persons/:id/relationship", () => {
  const row = { id: PERSON, relationship: "neighbour", relationship_set_by: "user" };

  it("sends the stored form and returns the row through the codec", async () => {
    const opened: string[] = [];
    const codec: FieldCodec = {
      openField: async ({ table, column, plaintext }) => {
        opened.push(`${table}.${column}`);
        return plaintext;
      },
    };
    const { post, requests } = rig(() => ({ status: 200, body: [row] }), codec);
    const res = await post(`/vault/v1/persons/${PERSON}/relationship`, { relationship: "  neighbour  " });
    expect(json(res)).toEqual({ person: row });
    expect(rpcArgs(onlyRpc(requests))).toMatchObject({ p_person_id: PERSON, p_relationship: "neighbour" });
    expect(opened).toEqual(["persons.relationship"]);
  });

  it("clears with null and requires the key", async () => {
    const { post, requests } = rig(() => ({ status: 200, body: [{ ...row, relationship: null }] }));
    await post(`/vault/v1/persons/${PERSON}/relationship`, { relationship: null });
    expect(rpcArgs(onlyRpc(requests)).p_relationship).toBeNull();
    expect((await post(`/vault/v1/persons/${PERSON}/relationship`, {})).status).toBe(400);
  });

  it("passes person_not_found through, which PostgREST answers with a 5xx", async () => {
    const { post } = rig(() => ({ status: 500, body: { code: "P0002", message: "person_not_found" } }));
    const res = await post(`/vault/v1/persons/${PERSON}/relationship`, { relationship: "friend" });
    expect(res.status).toBe(404);
    expect(json(res)).toEqual({ error: "person_not_found" });
  });
});

describe("POST /vault/v1/imports", () => {
  const entries = [{ text: "first synthetic imported entry text here" }, { text: "second synthetic imported entry text here" }];
  const EXISTING = "77777777-7777-4777-8777-777777777777";

  /** import_entries_sealed as the database answers it: a known key's batch first, then the kind check. */
  function importRpc(known: readonly string[]): Answer {
    return (req) => {
      if (rpcName(req) !== "import_entries_sealed") return defaultAnswer(req);
      const args = rpcArgs(req);
      if (typeof args.p_client_key === "string" && known.includes(args.p_client_key.trim())) {
        return { status: 200, body: EXISTING };
      }
      if (args.p_source_kind === null) return { status: 400, body: { code: "22023", message: "invalid_import_kind" } };
      return { status: 200, body: NEW_ID };
    };
  }

  it("parses the batch, then calls import_entries_sealed with the entries as sent", async () => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/imports", { source_kind: "text", entries, client_key: "import-1" });
    expect(json(res)).toEqual({ batch_id: NEW_ID });
    expect(rpcArgs(onlyRpc(requests))).toMatchObject({ p_source_kind: "text", p_entries: entries, p_client_key: "import-1" });
  });

  it("names the refused entry, zero-based, as import_entries does", async () => {
    const { post, requests } = rig(importRpc([]));
    const res = await post("/vault/v1/imports", {
      source_kind: "text",
      entries: [entries[0], { text: "too short" }],
      client_key: "import-1",
    });
    expect(res.status).toBe(422);
    expect(json(res)).toEqual({ error: "import_entry_too_short", detail: "entry 1" });
    // Only the replay probe, which writes nothing: a null kind is refused before any insert. It asks
    // import_entries_sealed in its plaintext form (no key version, nothing sealed); the twin is revoked.
    expect(requests.map(rpcArgs)).toEqual([
      { p_source_kind: null, p_entries: null, p_client_key: "import-1", p_key_version: null, p_transcripts_enc: null, p_transcripts: null },
    ]);
  });

  it("answers a replay of a landed import key-first, even with no payload, as import_entries does", async () => {
    const { post, requests } = rig(importRpc(["import-1"]));
    expect(json(await post("/vault/v1/imports", { client_key: "import-1" }))).toEqual({ batch_id: EXISTING });
    expect(json(await post("/vault/v1/imports", { client_key: " import-1 ", entries: "junk" }))).toEqual({
      batch_id: EXISTING,
    });
    expect(requests.map(rpcName)).toEqual(["import_entries_sealed", "import_entries_sealed"]);
  });

  it("does not probe for a replay when the client key itself is refused, as import_entries checks it first", async () => {
    const { post, requests } = rig(importRpc(["import-1"]));
    expect(json(await post("/vault/v1/imports", { client_key: "   " }))).toEqual({ error: "invalid_import_client_key" });
    expect(requests).toHaveLength(0);
  });

  it("passes on a refusal the probe meets before the replay lookup", async () => {
    const { post } = rig(() => ({ status: 400, body: { code: "P0001", message: "processing_withdrawn" } }));
    expect(json(await post("/vault/v1/imports", { client_key: "import-1" }))).toEqual({ error: "processing_withdrawn" });
  });

  it.each([
    ["source_kind", "invalid_import_kind"],
    ["entries", "invalid_import_entries"],
    ["client_key", "invalid_import_client_key"],
  ])("answers a missing %s with import_entries' code", async (key, code) => {
    const { post } = rig(importRpc([]));
    const body: Record<string, unknown> = { source_kind: "text", entries, client_key: "import-1" };
    delete body[key];
    expect(json(await post("/vault/v1/imports", body))).toEqual({ error: code });
  });

  it("spends the import bucket: the fourth import in a burst is 429", async () => {
    const { post } = rig();
    const body = { source_kind: "text", entries, client_key: "import-1" };
    for (let i = 0; i < VAULT_LIMITS.import.capacity; i++) expect((await post("/vault/v1/imports", body)).status).toBe(200);
    const res = await post("/vault/v1/imports", body);
    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBeDefined();
  });

  it("takes a body over the write cap", async () => {
    const { post } = rig();
    // 180,000 characters (under import_too_large's 200,000), but about 420 KB of UTF-8.
    const big = Array.from({ length: 12 }, () => ({ text: "日本 ".repeat(5_000) }));
    const body = JSON.stringify({ source_kind: "text", entries: big, client_key: "import-1" });
    expect(Buffer.byteLength(body)).toBeGreaterThan(VAULT_LIMITS.maxWriteBodyBytes);
    expect((await post("/vault/v1/imports", body)).status).toBe(200);
  });
});

describe("refusals from the RPCs", () => {
  it.each([
    [{ status: 400, body: { code: "P0001", message: "trial_exhausted" } }, 409, { error: "trial_exhausted" }],
    [{ status: 400, body: { code: "P0001", message: "collection_grant_missing" } }, 409, { error: "collection_grant_missing" }],
    [{ status: 400, body: { code: "22023", message: "subject_not_owned_no_entry" } }, 403, { error: "subject_not_owned_no_entry" }],
    [{ status: 403, body: { code: "42501", message: "letter_part_not_owned" } }, 403, { error: "letter_part_not_owned" }],
    [{ status: 500, body: { code: "40001", message: "entry_conflict_unresolved" } }, 409, { error: "entry_conflict_unresolved" }],
    [
      { status: 400, body: { code: "22023", message: "invalid_import_entry", details: "entry 3" } },
      422,
      { error: "invalid_import_entry", detail: "entry 3" },
    ],
    [
      { status: 400, body: { code: "22023", message: "invalid_import_entry", details: `entry 3 ${TRANSCRIPT}` } },
      422,
      { error: "invalid_import_entry" },
    ],
    [{ status: 400, body: { code: "P0001", message: TRANSCRIPT } }, 502, { error: "upstream_rejected" }],
    [{ status: 403, body: { code: "42501", message: "permission denied" } }, 403, { error: "forbidden" }],
    [{ status: 403, body: { code: "28000", message: "not_authenticated" } }, 401, { error: "not_authenticated" }],
    [{ status: 401, body: { code: "PGRST301", message: "JWT expired" } }, 401, { error: "not_authenticated" }],
  ] as const)("maps %j to %i", async (answer, status, body) => {
    const { post } = rig(() => answer);
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT });
    expect(res.status).toBe(status);
    expect(json(res)).toEqual(body);
    expect(res.body).not.toContain(TRANSCRIPT);
  });
});

describe("methods", () => {
  it.each(["constructor", "__proto__", "toString"])("answers 405 to method %s, never 500", async (method) => {
    const { post, logs } = rig();
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT }, { method });
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("GET, POST");
    expect(logs).toEqual([]);
  });
});

describe("admit", () => {
  function counting() {
    const verified: string[] = [];
    const handler = createVaultHandler({
      verify: async (token) => {
        verified.push(token);
        return token === TOKEN ? { ok: true, user: { sub: USER_A, sessionId: SESSION_A } } : { ok: false, status: 401, error: "not_authenticated" };
      },
      postgrest: new PostgrestClient({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, fetch: fakeFetch(defaultAnswer).fetch }),
      codec: plaintextCodec,
      nameKeys: (userId) => loadNameKeys(userId, { enabled: true, keyring: ring() }),
      limiters: createVaultLimiters(() => NOW_MS),
      now: () => NOW_MS,
      log: () => {},
    });
    return { handler, verified };
  }
  const head = { method: "POST", url: "/vault/v1/entries", headers: { authorization: `Bearer ${TOKEN}`, "x-goodparts-expected-uid": USER_A }, ip: "198.51.100.7" };
  const body = JSON.stringify({ transcript: TRANSCRIPT });
  const withBody = { ...head, headers: { ...head.headers, "content-type": "application/json" }, body };

  it("verifies on the head alone, and the handler then skips verification", async () => {
    const { handler, verified } = counting();
    const admitted = await handler.admit(head);
    if (!admitted.ok) throw new Error("expected admission");
    expect(json(await handler(withBody, admitted.admission))).toEqual({ id: NEW_ID });
    expect(verified).toEqual([TOKEN]);
  });

  it("refuses a bad token, an unknown path and a wrong method on the head", async () => {
    const { handler } = counting();
    const bad = await handler.admit({ ...head, headers: { authorization: "Bearer forged" } });
    expect(bad.ok ? 0 : bad.response.status).toBe(401);
    const unknown = await handler.admit({ ...head, url: "/vault/v1/nope" });
    expect(unknown.ok ? 0 : unknown.response.status).toBe(404);
    const method = await handler.admit({ ...head, method: "PUT" });
    expect(method.ok ? 0 : method.response.status).toBe(405);
  });

  it("spends the per-sub bucket in admit, and the handler does not spend it again", async () => {
    const limiters = createVaultLimiters(() => NOW_MS);
    const handler = createVaultHandler({
      verify: async () => ({ ok: true, user: { sub: USER_A, sessionId: SESSION_A } }),
      postgrest: new PostgrestClient({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, fetch: fakeFetch(defaultAnswer).fetch }),
      codec: plaintextCodec,
      nameKeys: (userId) => loadNameKeys(userId, { enabled: true, keyring: ring() }),
      limiters: { ...limiters, perSub: new TokenBucketLimiter({ capacity: 1, refillPerHour: 1, maxKeys: 10, now: () => NOW_MS }) },
      now: () => NOW_MS,
      log: () => {},
    });
    const admitted = await handler.admit(head);
    if (!admitted.ok) throw new Error("expected admission");
    // The only per-sub token went to admit; a second spend would make this 429.
    expect((await handler(withBody, admitted.admission)).status).toBe(200);
    const again = await handler.admit(head);
    expect(again.ok ? 0 : again.response.status).toBe(429);
  });

  it("takes the import bucket only when asked, once, and gives it back on refund", async () => {
    const { handler } = counting();
    const importHead = { ...head, url: "/vault/v1/imports" };
    const admissions = [];
    for (let i = 0; i < 4; i++) {
      const r = await handler.admit(importHead);
      if (!r.ok) throw new Error("admit spends no import token");
      admissions.push(r.admission);
    }
    const [a0, a1, a2, a3] = admissions as [Admission, Admission, Admission, Admission];
    expect(handler.takeRouteBucket(a0)).toBeNull();
    expect(handler.takeRouteBucket(a0)).toBeNull(); // the same admission never pays twice
    expect(handler.takeRouteBucket(a1)).toBeNull();
    expect(handler.takeRouteBucket(a2)).toBeNull();
    expect(handler.takeRouteBucket(a3)?.status).toBe(429);
    handler.refundRouteBucket(a2);
    handler.refundRouteBucket(a2); // a refund is given once
    expect(handler.takeRouteBucket(a3)).toBeNull();
    expect(handler.takeRouteBucket(a2)?.status).toBe(429);
  });

  it("a route with no bucket of its own spends nothing at takeRouteBucket", async () => {
    const { handler } = counting();
    const admitted = await handler.admit(head);
    if (!admitted.ok) throw new Error("expected admission");
    for (let i = 0; i < 10; i++) expect(handler.takeRouteBucket(admitted.admission)).toBeNull();
  });

  it("ignores an admission it did not issue, or one for another request", async () => {
    const { handler, verified } = counting();
    const forged = { caller: { sub: USER_A, token: TOKEN }, method: "POST", url: "/vault/v1/entries" };
    const noToken = { ...withBody, headers: { "content-type": "application/json" } };
    expect((await handler(noToken, forged)).status).toBe(401);
    const admitted = await handler.admit({ ...head, url: "/vault/v1/visits" });
    if (!admitted.ok) throw new Error("expected admission");
    expect((await handler(noToken, admitted.admission)).status).toBe(401);
    expect(verified).toEqual([TOKEN]);
  });
});

describe("the account pin (GOO-1168)", () => {
  const PIN = "x-goodparts-expected-uid";
  const visit = { kind: "self_finding", prompt_id: "q1", started_at: "s", completed_at: "c", client_key: "k1" };

  it("refuses a write whose expected uid is another account's with 409 account_mismatch, before any upstream call", async () => {
    const { post, requests, logs } = rig();
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT }, {
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", [PIN]: USER_B },
    });
    expect(res.status).toBe(409);
    expect(json(res)).toEqual({ error: "account_mismatch" });
    expect(requests).toEqual([]);
    expect(logs).toContainEqual({ event: "vault_account_mismatch", uid: USER_A });
  });

  it.each([
    ["an empty header", ""],
    ["a header sent twice", [USER_A, USER_A]],
    ["a value that is no uuid", "not-a-uuid"],
  ])("refuses %s", async (_label, value) => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/visits", visit, {
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", [PIN]: value },
    });
    expect(res.status).toBe(409);
    expect(requests).toEqual([]);
  });

  it("lets through the caller's own uid, in any case and with stray whitespace", async () => {
    const { post } = rig();
    const own = await post("/vault/v1/entries", { transcript: TRANSCRIPT }, {
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", [PIN]: ` ${USER_A.toUpperCase()} ` },
    });
    expect(own.status).toBe(200);
  });

  it("refuses a write without the header like a wrong one", async () => {
    const { post, requests, logs } = rig();
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT }, {
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    });
    expect(res.status).toBe(409);
    expect(json(res)).toEqual({ error: "account_mismatch" });
    expect(requests).toEqual([]);
    expect(logs).toContainEqual({ event: "vault_account_mismatch", uid: USER_A });
  });

  it("pins the name edits and the export too: every POST", async () => {
    const { post } = rig();
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", [PIN]: USER_B };
    expect((await post(`/vault/v1/parts/${PART}/delete`, {}, { headers })).status).toBe(409);
    expect((await post("/vault/v1/export", {}, { headers })).status).toBe(409);
  });

  it("leaves the reads alone: a GET is not a write", async () => {
    const { handler } = rig();
    const res = await handler({
      method: "GET",
      url: "/vault/v1/entries",
      headers: { authorization: `Bearer ${TOKEN}`, [PIN]: USER_B },
      body: "",
      ip: "198.51.100.7",
    });
    expect(res.status).toBe(200);
  });

  it("refuses on the head in admit, spending no per-sub token, and again on the request an admission carries", async () => {
    const limiters = createVaultLimiters(() => NOW_MS);
    const handler = createVaultHandler({
      verify: async () => ({ ok: true, user: { sub: USER_A, sessionId: SESSION_A } }),
      postgrest: new PostgrestClient({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, fetch: fakeFetch(defaultAnswer).fetch }),
      codec: plaintextCodec,
      nameKeys: (userId) => loadNameKeys(userId, { enabled: true, keyring: ring() }),
      limiters: { ...limiters, perSub: new TokenBucketLimiter({ capacity: 1, refillPerHour: 1, maxKeys: 10, now: () => NOW_MS }) },
      now: () => NOW_MS,
      log: () => {},
    });
    const head = { method: "POST", url: "/vault/v1/entries", ip: "198.51.100.7" };
    const refused = await handler.admit({ ...head, headers: { authorization: `Bearer ${TOKEN}`, [PIN]: USER_B } });
    expect(refused.ok ? 0 : refused.response.status).toBe(409);
    // The one per-sub token is still there.
    const admitted = await handler.admit({ ...head, headers: { authorization: `Bearer ${TOKEN}`, [PIN]: USER_A } });
    if (!admitted.ok) throw new Error("expected admission");
    const swapped = {
      ...head,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", [PIN]: USER_B },
      body: JSON.stringify({ transcript: TRANSCRIPT }),
    };
    expect((await handler(swapped, admitted.admission)).status).toBe(409);
  });
});

describe("body caps", () => {
  it.each([
    ["/vault/v1/entries", VAULT_LIMITS.maxWriteBodyBytes],
    ["/vault/v1/entries/audio", VAULT_LIMITS.maxWriteBodyBytes],
    ["/vault/v1/visits?x=1", VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/prompts/${ID}/resolve`, VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/persons/${ID}/relationship`, VAULT_LIMITS.maxWriteBodyBytes],
    // GOO-1145: the name edits (a merge carries a 4000-character summary).
    [`/vault/v1/parts/${ID}/rename`, VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/parts/${ID}/merge`, VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/parts/${ID}/delete`, VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/part-merges/${ID}/undo`, VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/part-suggestions/${ID}/confirm`, VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/persons/${ID}/rename`, VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/persons/${ID}/merge`, VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/persons/${ID}/delete`, VAULT_LIMITS.maxWriteBodyBytes],
    [`/vault/v1/parts/${ID}`, VAULT_LIMITS.maxBodyBytes],
    ["/vault/v1/imports", VAULT_LIMITS.maxImportBodyBytes],
    ["/vault/v1/export", VAULT_LIMITS.maxBodyBytes],
    [`/vault/v1/entries/${ID}`, VAULT_LIMITS.maxBodyBytes],
    ["/vault/v1/unknown", VAULT_LIMITS.maxBodyBytes],
    // Classified on the path the router matches, dot segments resolved (new URL), not the raw one.
    ["/vault/v1/x/../imports", VAULT_LIMITS.maxImportBodyBytes],
    ["/vault/v1/%2e%2e/v1/imports?x=1", VAULT_LIMITS.maxImportBodyBytes],
    ["/vault/v1/./entries", VAULT_LIMITS.maxWriteBodyBytes],
    ["/vault/v1/imports/../export", VAULT_LIMITS.maxBodyBytes],
  ])("%s takes up to %i bytes", (url, cap) => {
    expect(maxBodyBytesFor(url)).toBe(cap);
  });

  it("classifies a dot-segment path as the route the router matches", () => {
    expect(bodyClassFor("/vault/v1/x/../imports")).toBe("import");
    expect(bodyClassFor("/vault/v1/imports/..")).toBe("read");
    expect(vaultPathname("/vault/v1/x/../imports?y=1")).toBe("/vault/v1/imports");
  });

  it("takes an import body above the read cap on a dot-segment import path", async () => {
    const { post, requests } = rig();
    // Six entries of 4,000 characters: above the 16 KB read cap, each under the entry limit.
    const entries = Array.from({ length: 6 }, () => ({ text: "w ".repeat(2_000) }));
    const res = await post("/vault/v1/x/../imports", { source_kind: "text", entries, client_key: "import-dots" });
    expect(json(res)).toEqual({ batch_id: NEW_ID });
    expect(requests.map(rpcName)).toContain("import_entries_sealed");
  });

  it("refuses a submit body over the write cap with 413", async () => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/entries", { transcript: "w ".repeat(VAULT_LIMITS.maxWriteBodyBytes) });
    expect(res.status).toBe(413);
    expect(requests).toHaveLength(0);
  });
});

describe("ported checks", () => {
  it("assertTranscript trims spaces only, as btrim(text) does", () => {
    expect(() => assertTranscript(" \t ")).toThrow(expect.objectContaining({ code: "transcript_too_short" }));
    expect(() => assertTranscript("    ")).toThrow(expect.objectContaining({ code: "empty_transcript" }));
    expect(() => assertTranscript("one two three four five")).not.toThrow();
  });

  it("assertVisitText counts code points and trims before measuring", () => {
    expect(() => assertVisitText("self_finding", "🌊".repeat(80), null, null)).not.toThrow();
    expect(() => assertVisitText("self_finding", `  ${"l".repeat(80)}  `, null, null)).not.toThrow();
    expect(() => assertVisitText("self_finding", "l".repeat(81), null, null)).toThrow(
      expect.objectContaining({ code: "visit_field_too_long" }),
    );
    expect(() => assertVisitText("self_finding", null, null, "k".repeat(201))).toThrow(
      expect.objectContaining({ code: "visit_field_too_long" }),
    );
    expect(() => assertVisitText("both_sides", "a label", null, null)).toThrow(
      expect.objectContaining({ code: "invalid_visit_shape" }),
    );
    expect(() => assertVisitText("part", "   ", null, null)).not.toThrow();
  });

  it("normalizeRelationship cuts to 200 code points, then trims, then blanks to null", () => {
    expect(normalizeRelationship(null)).toBeNull();
    expect(normalizeRelationship("   ")).toBeNull();
    expect(normalizeRelationship(" friend ")).toBe("friend");
    expect(normalizeRelationship(`${"r".repeat(199)} tail`)).toBe("r".repeat(199));
  });
});
