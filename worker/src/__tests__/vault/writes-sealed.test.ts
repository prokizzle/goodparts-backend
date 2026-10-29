import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { openText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { loadNameKeys, type NameKeyring, type NameKeys, resetNameKeysReportsForTests } from "../../sealing/name-keys.ts";
import { createVaultLimiters } from "../../vault/limits.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import { createVaultHandler, type VaultResponse } from "../../vault/routes.ts";
import { ANON_KEY, type FakeAnswer, fakeFetch, NOW_MS, type RecordedRequest, SESSION_A, SUPABASE_URL, USER_A } from "./helpers.ts";

/**
 * The write routes with the caller's keys (GOO-1121 11b-4): each sends its RPC's sealed form with
 * the content sealed under the row's key version. Since step 15's P4 (goodparts-b7f) there is no
 * plaintext twin: what the RPC refuses, or keys that are off, is refused as sealed-call.ts says.
 * writes.test.ts covers the routes' plumbing. Synthetic text only.
 */

const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln";
const PART = "44444444-4444-4444-8444-444444444444";
const PERSON = "55555555-5555-4555-8555-555555555555";
const NEW_ID = "66666666-6666-4666-8666-666666666666";
const TRANSCRIPT = "a synthetic morning walk by the river";

let v1: KeySet;
let v2: KeySet;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  v1 = KeySet.fromDek(Uint8Array.from({ length: 32 }, (_, i) => i), USER_A, 1);
  v2 = KeySet.fromDek(Buffer.alloc(32, 7), USER_A, 2);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetNameKeysReportsForTests();
});
afterEach(() => warn.mockRestore());

const ring = (): NameKeyring => ({
  currentKeys: async () => v2,
  liveVersions: async () => [2, 1],
  keysFor: async (_user, version) => {
    if (version === 1) return v1;
    if (version === 2) return v2;
    throw new KeyNotFoundError(version);
  },
});

type Answer = (req: RecordedRequest) => FakeAnswer | undefined;

function rig(answer?: Answer, keys: "on" | "off" = "on") {
  const loaded: NameKeys[] = [];
  const fake = fakeFetch((req) => answer?.(req) ?? (isRpc(req) ? { status: 200, body: NEW_ID } : { status: 200, body: [] }));
  const logs: Array<Record<string, unknown>> = [];
  const reports: string[] = [];
  const handler = createVaultHandler({
    verify: async () => ({ ok: true, user: { sub: USER_A, sessionId: SESSION_A } }),
    postgrest: new PostgrestClient({ supabaseUrl: SUPABASE_URL, anonKey: ANON_KEY, fetch: fake.fetch }),
    codec: { openField: async ({ plaintext }) => plaintext },
    nameKeys: async (userId) => {
      const k = await loadNameKeys(userId, { enabled: keys === "on", keyring: ring() });
      loaded.push(k);
      return k;
    },
    limiters: createVaultLimiters(() => NOW_MS),
    now: () => NOW_MS,
    log: (event, fields) => logs.push({ event, ...fields }),
    report: (code) => reports.push(code),
  });
  const post = (url: string, body: unknown): Promise<VaultResponse> =>
    handler({
      method: "POST",
      url,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-goodparts-expected-uid": USER_A },
      body: JSON.stringify(body),
      ip: "198.51.100.7",
    });
  return { post, requests: fake.requests, logs, reports, loaded };
}

const json = (res: VaultResponse) => JSON.parse(res.body) as Record<string, unknown>;
const isRpc = (req: RecordedRequest, fn?: string) =>
  fn === undefined ? req.url.pathname.startsWith("/rest/v1/rpc/") : req.url.pathname === `/rest/v1/rpc/${fn}`;
const isTable = (req: RecordedRequest, table: string) => req.url.pathname === `/rest/v1/${table}`;
const rpcs = (requests: RecordedRequest[]) => requests.filter((r) => isRpc(r)).map((r) => r.url.pathname.replace("/rest/v1/rpc/", ""));
const args = (requests: RecordedRequest[], fn: string) =>
  JSON.parse(requests.find((r) => isRpc(r, fn))?.body ?? "null") as Record<string, unknown>;
const bytes = (value: unknown) => Buffer.from(String(value).slice(2), "hex");
const open = (keys: KeySet, table: string, column: string, value: unknown) => openText(keys, { table, column }, bytes(value));
const refusal = (code: string, sqlstate = "40001"): FakeAnswer => ({ status: 500, body: { code: sqlstate, message: code } });

describe("POST /vault/v1/entries, sealed", () => {
  it("calls submit_entry_sealed with the trimmed transcript sealed under the current version", async () => {
    const { post, requests, loaded } = rig();
    const res = await post("/vault/v1/entries", { transcript: `  ${TRANSCRIPT} `, client_key: "k1" });
    expect(json(res)).toEqual({ id: NEW_ID });
    expect(rpcs(requests)).toEqual(["submit_entry_sealed"]);
    const a = args(requests, "submit_entry_sealed");
    expect(a).toMatchObject({ p_transcript: `  ${TRANSCRIPT} `, p_client_key: "k1", p_key_version: 2 });
    expect(open(v2, "entries", "transcript", a.p_transcript_enc)).toBe(TRANSCRIPT);
    expect(loaded[0]?.at(2)).toBeNull();
  });

  it("seals a failed take's re-admit under that row's own version", async () => {
    const { post, requests } = rig((req) =>
      isTable(req, "entries") ? { status: 200, body: [{ status: "failed", key_version: 1 }] } : undefined,
    );
    await post("/vault/v1/entries", { transcript: TRANSCRIPT, client_key: "k1" });
    const a = args(requests, "submit_entry_sealed");
    expect(a.p_key_version).toBe(1);
    expect(open(v1, "entries", "transcript", a.p_transcript_enc)).toBe(TRANSCRIPT);
  });

  it("uses the current version for a key that names a settled take: the RPC returns it untouched", async () => {
    const { post, requests } = rig((req) =>
      isTable(req, "entries") ? { status: 200, body: [{ status: "received", key_version: 1 }] } : undefined,
    );
    await post("/vault/v1/entries", { transcript: TRANSCRIPT, client_key: "k1" });
    expect(args(requests, "submit_entry_sealed").p_key_version).toBe(2);
  });

  it("seals a letter's addressee from the roster under entries.letter_addressee_name, with the echo", async () => {
    const { post, requests } = rig((req) => {
      if (isTable(req, "parts")) return { status: 200, body: [{ name: " Plain Caretaker ", name_enc: null, key_version: null }] };
      return undefined;
    });
    await post("/vault/v1/entries", {
      transcript: TRANSCRIPT,
      client_key: "k2",
      letter_kind: "to_part",
      letter_part_id: PART,
    });
    expect(rpcs(requests)).toEqual(["submit_letter_entry_sealed"]);
    const a = args(requests, "submit_letter_entry_sealed");
    expect(a).toMatchObject({ p_letter_kind: "to_part", p_letter_part_id: PART, p_letter_addressee_name: "Plain Caretaker" });
    expect(open(v2, "entries", "letter_addressee_name", a.p_letter_addressee_name_enc)).toBe("Plain Caretaker");
    expect(open(v2, "entries", "transcript", a.p_transcript_enc)).toBe(TRANSCRIPT);
  });

  it("a self letter sends no addressee, sealed or plain", async () => {
    const { post, requests } = rig();
    await post("/vault/v1/entries", { transcript: TRANSCRIPT, client_key: "k3", letter_kind: "to_self_future" });
    const a = args(requests, "submit_letter_entry_sealed");
    expect(a.p_letter_addressee_name_enc).toBeNull();
    expect(a.p_letter_addressee_name).toBeNull();
  });

  it("a settled letter's replay sends no addressee: the RPC returns before it looks", async () => {
    const { post, requests } = rig((req) =>
      isTable(req, "entries") ? { status: 200, body: [{ status: "received", letter_kind: "to_part", key_version: null }] } : undefined,
    );
    await post("/vault/v1/entries", { transcript: TRANSCRIPT, client_key: "k2", letter_kind: "to_part", letter_part_id: PART });
    expect(requests.some((r) => isTable(r, "parts"))).toBe(false);
    expect(args(requests, "submit_letter_entry_sealed").p_letter_addressee_name).toBeNull();
  });

  it("retries a stale addressee once, then refuses with the second stale, logged and reported; no twin", async () => {
    const { post, requests, logs, reports } = rig((req) => {
      if (isTable(req, "parts")) return { status: 200, body: [{ name: "Plain Caretaker", name_enc: null, key_version: null }] };
      if (isRpc(req, "submit_letter_entry_sealed")) return refusal("stale_letter_addressee");
      return undefined;
    });
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT, client_key: "k2", letter_kind: "to_part", letter_part_id: PART });
    expect(res.status).toBe(409);
    expect(json(res)).toEqual({ error: "stale_letter_addressee" });
    expect(rpcs(requests)).toEqual(["submit_letter_entry_sealed", "submit_letter_entry_sealed"]);
    expect(logs).toEqual([{ event: "write_sealed_refused", uid: USER_A, code: "stale_letter_addressee" }]);
    expect(reports).toEqual(["stale_letter_addressee"]);
  });

  it("re-reads a renamed addressee for the second sealed attempt: no fallback, nothing reported", async () => {
    // The roster read answers the old name once, then the rename the RPC saw under its lock.
    const names = [" Plain Caretaker ", " Plain Carer "];
    const { post, requests, logs, reports } = rig((req) => {
      if (isTable(req, "parts")) return { status: 200, body: [{ name: names.shift() ?? " Plain Carer ", name_enc: null, key_version: null }] };
      if (isRpc(req, "submit_letter_entry_sealed")) {
        const sent = JSON.parse(req.body ?? "null") as { p_letter_addressee_name: string };
        return sent.p_letter_addressee_name === "Plain Carer" ? { status: 200, body: NEW_ID } : refusal("stale_letter_addressee");
      }
      return undefined;
    });
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT, client_key: "k2", letter_kind: "to_part", letter_part_id: PART });
    expect(json(res)).toEqual({ id: NEW_ID });
    expect(rpcs(requests)).toEqual(["submit_letter_entry_sealed", "submit_letter_entry_sealed"]);
    const sent = requests.filter((r) => isRpc(r, "submit_letter_entry_sealed")).map((r) => JSON.parse(r.body ?? "null") as Record<string, unknown>);
    expect(sent.map((a) => a.p_letter_addressee_name)).toEqual(["Plain Caretaker", "Plain Carer"]);
    expect(open(v2, "entries", "letter_addressee_name", sent[1]?.p_letter_addressee_name_enc)).toBe("Plain Carer");
    expect(logs).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("a bug-signal refusal is passed on at once, reported; no twin", async () => {
    const { post, requests, reports } = rig((req) =>
      isRpc(req, "submit_entry_sealed") ? refusal("sealed_form_incomplete", "22023") : undefined,
    );
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT });
    expect(json(res)).toEqual({ error: "sealed_form_incomplete" });
    expect(rpcs(requests)).toEqual(["submit_entry_sealed"]);
    expect(reports).toEqual(["sealed_form_incomplete"]);
  });

  it("passes the RPC's own refusals on, with no fallback", async () => {
    const { post, requests, reports } = rig((req) =>
      isRpc(req, "submit_entry_sealed") ? refusal("trial_exhausted", "P0001") : undefined,
    );
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT });
    expect(json(res)).toEqual({ error: "trial_exhausted" });
    expect(rpcs(requests)).toEqual(["submit_entry_sealed"]);
    expect(reports).toEqual([]);
  });

  it("with keys off, refuses 503 and calls nothing: the vault never writes plaintext (step 15, P4)", async () => {
    const { post, requests, logs, reports } = rig(undefined, "off");
    const res = await post("/vault/v1/entries", { transcript: TRANSCRIPT });
    expect(res.status).toBe(503);
    expect(json(res)).toEqual({ error: "upstream_unavailable" });
    expect(requests).toEqual([]);
    expect(logs).toContainEqual({ event: "write_sealed_refused", uid: USER_A, code: "keys_unavailable" });
    expect(reports).toEqual(["keys_unavailable"]);
  });
});

describe("POST /vault/v1/entries/audio, sealed", () => {
  it("a plain audio take stays on submit_audio_entry: nothing to seal", async () => {
    const { post, requests } = rig();
    await post("/vault/v1/entries/audio", { storage_path: `${USER_A}/a.m4a` });
    expect(rpcs(requests)).toEqual(["submit_audio_entry"]);
  });

  it("an audio letter calls submit_audio_letter_entry_sealed with the addressee sealed under the current version", async () => {
    const { post, requests } = rig((req) =>
      isTable(req, "persons") ? { status: 200, body: [{ name: "Plain Dana", name_enc: null, key_version: null }] } : undefined,
    );
    await post("/vault/v1/entries/audio", { storage_path: `${USER_A}/a.m4a`, letter_kind: "to_person", letter_person_id: PERSON });
    const a = args(requests, "submit_audio_letter_entry_sealed");
    expect(a).toMatchObject({ p_storage_path: `${USER_A}/a.m4a`, p_key_version: 2, p_letter_addressee_name: "Plain Dana" });
    expect(open(v2, "entries", "letter_addressee_name", a.p_letter_addressee_name_enc)).toBe("Plain Dana");
    expect(a).not.toHaveProperty("p_transcript_enc");
  });

  it("re-reads a renamed addressee for the second sealed attempt: no fallback, nothing reported", async () => {
    const names = ["Plain Dana", "Plain Dani"];
    const { post, requests, logs, reports } = rig((req) => {
      if (isTable(req, "persons")) return { status: 200, body: [{ name: names.shift() ?? "Plain Dani", name_enc: null, key_version: null }] };
      if (isRpc(req, "submit_audio_letter_entry_sealed")) {
        const sent = JSON.parse(req.body ?? "null") as { p_letter_addressee_name: string };
        return sent.p_letter_addressee_name === "Plain Dani" ? { status: 200, body: NEW_ID } : refusal("stale_letter_addressee");
      }
      return undefined;
    });
    const res = await post("/vault/v1/entries/audio", { storage_path: `${USER_A}/a.m4a`, letter_kind: "to_person", letter_person_id: PERSON });
    expect(json(res)).toEqual({ id: NEW_ID });
    expect(rpcs(requests)).toEqual(["submit_audio_letter_entry_sealed", "submit_audio_letter_entry_sealed"]);
    const sent = requests
      .filter((r) => isRpc(r, "submit_audio_letter_entry_sealed"))
      .map((r) => JSON.parse(r.body ?? "null") as Record<string, unknown>);
    expect(sent.map((a) => a.p_letter_addressee_name)).toEqual(["Plain Dana", "Plain Dani"]);
    expect(open(v2, "entries", "letter_addressee_name", sent[1]?.p_letter_addressee_name_enc)).toBe("Plain Dani");
    expect(logs).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("seals a failed take's re-admit under that row's own version, read by the audio path", async () => {
    const path = `${USER_A}/a.m4a`;
    const { post, requests } = rig((req) => {
      if (isTable(req, "entries")) {
        expect(req.url.searchParams.get("audio_object_key")).toBe(`eq.${path}`);
        return { status: 200, body: [{ status: "failed", letter_kind: null, key_version: 1 }] };
      }
      if (isTable(req, "persons")) return { status: 200, body: [{ name: "Plain Dana", name_enc: null, key_version: null }] };
      return undefined;
    });
    await post("/vault/v1/entries/audio", { storage_path: ` ${path} `, letter_kind: "to_person", letter_person_id: PERSON });
    const a = args(requests, "submit_audio_letter_entry_sealed");
    expect(a.p_key_version).toBe(1);
    expect(open(v1, "entries", "letter_addressee_name", a.p_letter_addressee_name_enc)).toBe("Plain Dana");
  });

  it("with keys off, an audio letter is refused 503 before any read", async () => {
    const { post, requests } = rig(undefined, "off");
    const res = await post("/vault/v1/entries/audio", { storage_path: `${USER_A}/a.m4a`, letter_kind: "to_person", letter_person_id: PERSON });
    expect(json(res)).toEqual({ error: "upstream_unavailable" });
    expect(requests).toEqual([]);
  });
});

describe("POST /vault/v1/visits, sealed", () => {
  const visit = { kind: "self_finding", prompt_id: "who-notices", started_at: "2026-10-08T11:50:00Z", completed_at: "2026-10-08T11:55:00Z" };

  it("calls create_visit_sealed with the trimmed label and note sealed under the current version", async () => {
    const { post, requests } = rig();
    await post("/vault/v1/visits", { ...visit, label: " A plain label ", note: " a plain note " });
    const a = args(requests, "create_visit_sealed");
    expect(a).toMatchObject({ p_kind: "self_finding", p_label: " A plain label ", p_note: " a plain note ", p_key_version: 2 });
    expect(open(v2, "part_visits", "label", a.p_label_enc)).toBe("A plain label");
    expect(open(v2, "part_visits", "note", a.p_note_enc)).toBe("a plain note");
  });

  it("seals nothing for a blank or absent label or note, as the RPC stores null", async () => {
    const { post, requests } = rig();
    await post("/vault/v1/visits", { ...visit, label: "   " });
    const a = args(requests, "create_visit_sealed");
    expect(a.p_label_enc).toBeNull();
    expect(a.p_note_enc).toBeNull();
    expect(a.p_key_version).toBe(2);
  });
});

describe("POST /vault/v1/persons/:id/relationship, sealed", () => {
  it("reads the person's version and seals the stored form under it", async () => {
    const { post, requests } = rig((req) => {
      if (isTable(req, "persons")) return { status: 200, body: [{ key_version: 1 }] };
      if (isRpc(req, "update_person_relationship_sealed")) {
        return { status: 200, body: [{ id: PERSON, relationship: "friend", relationship_set_by: "user" }] };
      }
      return undefined;
    });
    const res = await post(`/vault/v1/persons/${PERSON}/relationship`, { relationship: " friend " });
    expect(json(res)).toEqual({ person: { id: PERSON, relationship: "friend", relationship_set_by: "user" } });
    const a = args(requests, "update_person_relationship_sealed");
    expect(a).toMatchObject({ p_person_id: PERSON, p_relationship: "friend", p_key_version: 1 });
    expect(open(v1, "persons", "relationship", a.p_relationship_enc)).toBe("friend");
  });

  it("a clear sends no sealed copy", async () => {
    const { post, requests } = rig((req) => {
      if (isTable(req, "persons")) return { status: 200, body: [{ key_version: null }] };
      if (isRpc(req, "update_person_relationship_sealed")) {
        return { status: 200, body: [{ id: PERSON, relationship: null, relationship_set_by: "model" }] };
      }
      return undefined;
    });
    await post(`/vault/v1/persons/${PERSON}/relationship`, { relationship: null });
    const a = args(requests, "update_person_relationship_sealed");
    expect(a.p_relationship_enc).toBeNull();
    expect(a.p_key_version).toBe(2);
  });

  it("a person it cannot read is refused person_not_found, as the RPC would; no twin", async () => {
    const { post, requests } = rig();
    const res = await post(`/vault/v1/persons/${PERSON}/relationship`, { relationship: "friend" });
    expect(res.status).toBe(404);
    expect(json(res)).toEqual({ error: "person_not_found" });
    expect(rpcs(requests)).toEqual([]);
  });
});

describe("POST /vault/v1/imports, sealed", () => {
  const entries = [{ text: "  the first plain imported entry of the day " }, { text: "the second plain imported entry of the day" }];

  it("calls import_entries_sealed with one sealed transcript per entry and the parsed list", async () => {
    const { post, requests } = rig();
    const res = await post("/vault/v1/imports", { source_kind: "text", entries, client_key: "imp-1" });
    expect(json(res)).toEqual({ batch_id: NEW_ID });
    const a = args(requests, "import_entries_sealed");
    expect(a).toMatchObject({
      p_source_kind: "text",
      p_entries: entries,
      p_client_key: "imp-1",
      p_key_version: 2,
      p_transcripts: ["the first plain imported entry of the day", "the second plain imported entry of the day"],
    });
    expect((a.p_transcripts_enc as unknown[]).map((e) => open(v2, "entries", "transcript", e))).toEqual(a.p_transcripts);
  });

  it("a parse drift (sealed_transcript_mismatch) is refused at once, reported; no twin", async () => {
    const { post, requests, reports } = rig((req) =>
      isRpc(req, "import_entries_sealed") ? refusal("sealed_transcript_mismatch", "22023") : undefined,
    );
    expect(json(await post("/vault/v1/imports", { source_kind: "text", entries, client_key: "imp-1" }))).toEqual({
      error: "sealed_transcript_mismatch",
    });
    expect(rpcs(requests)).toEqual(["import_entries_sealed"]);
    expect(reports).toEqual(["sealed_transcript_mismatch"]);
  });

  it("a replay probe asks import_entries_sealed in its plaintext form, with no payload and nothing sealed", async () => {
    const { post, requests } = rig((req) => (isRpc(req, "import_entries_sealed") ? { status: 200, body: NEW_ID } : undefined));
    const res = await post("/vault/v1/imports", { source_kind: "nope", entries, client_key: "imp-1" });
    expect(json(res)).toEqual({ batch_id: NEW_ID });
    expect(rpcs(requests)).toEqual(["import_entries_sealed"]);
    expect(args(requests, "import_entries_sealed")).toEqual({
      p_source_kind: null,
      p_entries: null,
      p_client_key: "imp-1",
      p_key_version: null,
      p_transcripts_enc: null,
      p_transcripts: null,
    });
  });
});
