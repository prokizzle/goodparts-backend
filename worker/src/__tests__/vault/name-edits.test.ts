import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nameBlindIndex } from "../../crypto/blind-index.ts";
import { KeyNotFoundError } from "../../crypto/errors.ts";
import { openText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import { loadNameKeys, type NameKeyring, type NameKeys, resetNameKeysReportsForTests } from "../../sealing/name-keys.ts";
import { createVaultLimiters } from "../../vault/limits.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import { createVaultHandler, type VaultResponse } from "../../vault/routes.ts";
import { ANON_KEY, type FakeAnswer, fakeFetch, NOW_MS, type RecordedRequest, SESSION_A, SUPABASE_URL, USER_A } from "./helpers.ts";

/**
 * The vault's name-edit routes (GOO-1145 PR4c). Each sends the plaintext and the sealed forms under
 * the row's own version; a stale refusal is read and tried once more, then refused. Since step 15's
 * P4 (goodparts-b7f) there is no plaintext twin, and the rows are read from their sealed values: the
 * rig's codec passes the fixture's plaintext through where a sealed codec would open `name_enc`.
 * Synthetic names only.
 */

const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln";
const PART = "44444444-4444-4444-8444-444444444444";
const OTHER = "77777777-7777-4777-8777-777777777777";
const PERSON = "55555555-5555-4555-8555-555555555555";
const SUGGESTION = "88888888-8888-4888-8888-888888888888";
const MERGE = "99999999-9999-4999-8999-999999999999";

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

interface RigOptions {
  readonly keys?: "on" | "off";
  readonly answer?: Answer;
}

function rig({ keys = "on", answer }: RigOptions = {}) {
  const loaded: NameKeys[] = [];
  const fake = fakeFetch((req) => answer?.(req) ?? { status: 200, body: [] });
  const logs: Array<Record<string, unknown>> = [];
  const reports: Array<Record<string, unknown>> = [];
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
    report: (code) => reports.push({ code }),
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
const rpcs = (requests: RecordedRequest[]) => requests.filter((r) => r.url.pathname.startsWith("/rest/v1/rpc/"));
const rpcName = (req: RecordedRequest) => req.url.pathname.replace("/rest/v1/rpc/", "");
const args = (req: RecordedRequest) => JSON.parse(req.body ?? "null") as Record<string, unknown>;
const bytes = (value: unknown) => Buffer.from(String(value).slice(2), "hex");
const hex = (b: Buffer | null) => (b === null ? null : `\\x${b.toString("hex")}`);
const isRpc = (req: RecordedRequest, fn: string) => req.url.pathname === `/rest/v1/rpc/${fn}`;
const isTable = (req: RecordedRequest, table: string) => req.url.pathname === `/rest/v1/${table}`;

const part = (id: string, name: string, aliases: string[] = [], key_version: number | null = null) => ({
  id,
  name,
  name_enc: null,
  name_aliases: aliases,
  name_aliases_enc: null,
  key_version,
});
const renamed = (id: string, collisionKey: string) => [{ id, canonical_name: "x", collision: false, [collisionKey]: null }];
const refusal = (code: string): FakeAnswer => ({ status: 500, body: { code: "40001", message: code } });

describe("POST /vault/v1/parts/:id/rename", () => {
  it("with keys, sends the sealed name, indexes and alias list under the current version for an unsealed part", async () => {
    const { post, requests, loaded } = rig({
      answer: (req) => {
        if (isTable(req, "parts")) return { status: 200, body: [part(PART, "Plain Rowan", ["Plain Vale"])] };
        if (isRpc(req, "rename_part_sealed")) return { status: 200, body: renamed(PART, "collision_part_id") };
        return undefined;
      },
    });
    const res = await post(`/vault/v1/parts/${PART}/rename`, { name: "  Plain Rowan Two " });
    expect(res.status).toBe(200);
    expect(json(res)).toEqual({ id: PART, canonical_name: "x", collision: false, collision_part_id: null });
    const [call] = rpcs(requests);
    expect(rpcName(call as RecordedRequest)).toBe("rename_part_sealed");
    const a = args(call as RecordedRequest);
    expect(a.p_part_id).toBe(PART);
    expect(a.p_name).toBe("  Plain Rowan Two ");
    expect(a.p_key_version).toBe(2);
    expect(openText(v2, { table: "parts", column: "name" }, bytes(a.p_name_enc))).toBe("Plain Rowan Two");
    expect(a.p_name_bidx).toBe(hex(nameBlindIndex(v2, "parts.name", "Plain Rowan Two")));
    expect(a.p_name_bidxs).toEqual([
      hex(nameBlindIndex(v2, "parts.name", "Plain Rowan Two")),
      hex(nameBlindIndex(v1, "parts.name", "Plain Rowan Two")),
    ]);
    expect(a.p_name_aliases).toEqual(["Plain Rowan", "Plain Vale"]);
    expect(JSON.parse(openText(v2, { table: "parts", column: "name_aliases" }, bytes(a.p_name_aliases_enc)))).toEqual([
      "Plain Rowan",
      "Plain Vale",
    ]);
    expect(a.p_alias_bidx).toEqual([
      hex(nameBlindIndex(v2, "parts.name", "Plain Rowan")),
      hex(nameBlindIndex(v2, "parts.name", "Plain Vale")),
    ]);
    expect(call?.headers["x-goodparts-expected-uid"]).toBe(USER_A);
    expect(loaded[0]?.at(2)).toBeNull();
  });

  it("seals under the part's own version when it is sealed under an older one", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isTable(req, "parts")) return { status: 200, body: [part(PART, "Plain Rowan", [], 1)] };
        if (isRpc(req, "rename_part_sealed")) return { status: 200, body: renamed(PART, "collision_part_id") };
        return undefined;
      },
    });
    await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain Rowan Two" });
    const a = args(rpcs(requests)[0] as RecordedRequest);
    expect(a.p_key_version).toBe(1);
    expect(openText(v1, { table: "parts", column: "name" }, bytes(a.p_name_enc))).toBe("Plain Rowan Two");
    expect(a.p_name_bidx).toBe(hex(nameBlindIndex(v1, "parts.name", "Plain Rowan Two")));
  });

  it("refuses 503 for a row under a version the keyring cannot give, logged and reported (Copilot on #1253)", async () => {
    const { post, requests, logs, reports } = rig({
      answer: (req) => (isTable(req, "parts") ? { status: 200, body: [part(PART, "Plain Rowan", [], 3)] } : undefined),
    });
    const res = await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain Rowan Two" });
    expect(res.status).toBe(503);
    expect(json(res)).toEqual({ error: "upstream_unavailable" });
    expect(rpcs(requests)).toEqual([]);
    expect(logs).toContainEqual({ event: "name_edit_sealed_refused", uid: USER_A, code: "keys_unavailable" });
    expect(reports).toEqual([{ code: "keys_unavailable" }]);
  });

  it("passes on a transport 503 from PostgREST as it is, not as a key failure", async () => {
    const { post, logs, reports } = rig({
      answer: (req) => (isTable(req, "parts") ? { status: 503, body: { message: "upstream" } } : undefined),
    });
    const res = await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain Rowan Two" });
    expect(res.status).toBe(503);
    expect(logs.filter((l) => l.code === "keys_unavailable")).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("without keys, refuses 503 and reads nothing: no plaintext twin (step 15, P4)", async () => {
    const { post, requests, logs, reports } = rig({ keys: "off" });
    const res = await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain Rowan Two" });
    expect(res.status).toBe(503);
    expect(json(res)).toEqual({ error: "upstream_unavailable" });
    expect(requests).toEqual([]);
    expect(logs).toContainEqual({ event: "name_edit_sealed_refused", uid: USER_A, code: "keys_unavailable" });
    expect(reports).toEqual([{ code: "keys_unavailable" }]);
  });

  it("reads again after a stale refusal, and succeeds sealed", async () => {
    let calls = 0;
    const { post, requests, logs, reports } = rig({
      answer: (req) => {
        if (isTable(req, "parts")) return { status: 200, body: [part(PART, "Plain Rowan")] };
        if (isRpc(req, "rename_part_sealed")) {
          calls += 1;
          return calls === 1 ? refusal("stale_aliases") : { status: 200, body: renamed(PART, "collision_part_id") };
        }
        return undefined;
      },
    });
    expect((await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain Rowan Two" })).status).toBe(200);
    expect(requests.map((r) => r.url.pathname)).toEqual([
      "/rest/v1/parts",
      "/rest/v1/rpc/rename_part_sealed",
      "/rest/v1/parts",
      "/rest/v1/rpc/rename_part_sealed",
    ]);
    expect(logs).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("refuses with the second stale after two sealed attempts, logged and reported by code only; no twin", async () => {
    const { post, requests, logs, reports, loaded } = rig({
      answer: (req) => {
        if (isTable(req, "parts")) return { status: 200, body: [part(PART, "Plain Rowan", [], 2)] };
        if (isRpc(req, "rename_part_sealed")) return refusal("stale_key_version");
        return undefined;
      },
    });
    const res = await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain Rowan Two" });
    expect(res.status).toBe(409);
    expect(json(res)).toEqual({ error: "stale_key_version" });
    expect(rpcs(requests).map(rpcName)).toEqual(["rename_part_sealed", "rename_part_sealed"]);
    expect(logs).toEqual([{ event: "name_edit_sealed_refused", uid: USER_A, code: "stale_key_version" }]);
    expect(reports).toEqual([{ code: "stale_key_version" }]);
    expect(loaded[0]?.at(1)).toBeNull();
  });

  it("passes any other refusal on, without the plaintext fallback", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isTable(req, "parts")) return { status: 200, body: [part(PART, "Plain Rowan")] };
        if (isRpc(req, "rename_part_sealed")) return { status: 500, body: { code: "P0002", message: "part_not_found" } };
        return undefined;
      },
    });
    const res = await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain Rowan Two" });
    expect(res.status).toBe(404);
    expect(json(res)).toEqual({ error: "part_not_found" });
    expect(rpcs(requests).map(rpcName)).toEqual(["rename_part_sealed"]);
  });

  it("a part it cannot read is refused part_not_found, as the RPC would; no twin", async () => {
    const { post, requests } = rig();
    const res = await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain Rowan Two" });
    expect(res.status).toBe(404);
    expect(json(res)).toEqual({ error: "part_not_found" });
    expect(rpcs(requests)).toEqual([]);
  });

  it("refuses an empty or uncanonicalizable name with the RPC's codes, before any call", async () => {
    const { post, requests } = rig();
    expect(json(await post(`/vault/v1/parts/${PART}/rename`, { name: "   " }))).toEqual({ error: "empty_part_name" });
    expect(json(await post(`/vault/v1/parts/${PART}/rename`, {}))).toEqual({ error: "empty_part_name" });
    expect(json(await post(`/vault/v1/parts/${PART}/rename`, { name: "!!" }))).toEqual({ error: "invalid_part_name" });
    expect((await post(`/vault/v1/parts/${PART}/rename`, { name: 5 })).status).toBe(400);
    expect((await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain", extra: 1 })).status).toBe(400);
    expect((await post(`/vault/v1/parts/not-a-uuid/rename`, { name: "Plain" })).status).toBe(400);
    expect(requests).toEqual([]);
  });
});

describe("POST /vault/v1/parts/:id/merge", () => {
  it("seals the merged name, alias list, given description and the moved mentions' name", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isTable(req, "parts")) {
          return { status: 200, body: [part(PART, "Plain Aster", [], 1), part(OTHER, "Plain Basil", ["Plain Vale"])] };
        }
        if (isRpc(req, "merge_parts_sealed")) return { status: 200, body: PART };
        return undefined;
      },
    });
    const res = await post(`/vault/v1/parts/${PART}/merge`, {
      secondary_id: OTHER,
      name: "Plain Aster Merged",
      description: "  A given text. ",
    });
    expect(json(res)).toEqual({ id: PART });
    const a = args(rpcs(requests)[0] as RecordedRequest);
    expect(a).toMatchObject({
      p_primary_part_id: PART,
      p_secondary_part_id: OTHER,
      p_name: "Plain Aster Merged",
      p_description: "  A given text. ",
      p_key_version: 1,
      p_name_aliases: ["Plain Aster", "Plain Basil", "Plain Vale"],
    });
    expect(openText(v1, { table: "parts", column: "name" }, bytes(a.p_name_enc))).toBe("Plain Aster Merged");
    expect(openText(v1, { table: "parts", column: "description" }, bytes(a.p_description_enc))).toBe("A given text.");
    expect(openText(v1, { table: "entry_parts", column: "name" }, bytes(a.p_entry_part_name_enc))).toBe("Plain Aster Merged");
    // The survivor's name as read, for the RPC's stale_name check.
    expect(a.p_survivor_name).toBe("Plain Aster");
  });

  it("reads the survivor again after stale_name and reseals the kept name from the new spelling", async () => {
    let reads = 0;
    const { post, requests, logs, reports } = rig({
      answer: (req) => {
        if (isTable(req, "parts")) {
          reads += 1;
          return { status: 200, body: [part(PART, reads === 1 ? "Plain Aster" : "plain aster"), part(OTHER, "Plain Basil")] };
        }
        if (isRpc(req, "merge_parts_sealed")) {
          return args(req).p_survivor_name === "Plain Aster" ? refusal("stale_name") : { status: 200, body: PART };
        }
        return undefined;
      },
    });
    expect(json(await post(`/vault/v1/parts/${PART}/merge`, { secondary_id: OTHER }))).toEqual({ id: PART });
    const sent = rpcs(requests).map((r) => args(r));
    expect(sent.map((a) => a.p_survivor_name)).toEqual(["Plain Aster", "plain aster"]);
    expect(openText(v2, { table: "entry_parts", column: "name" }, bytes(sent[1]?.p_entry_part_name_enc))).toBe("plain aster");
    expect(logs).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("keeps the survivor's name when none is given, and seals no description", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isTable(req, "parts")) return { status: 200, body: [part(PART, "Plain Aster"), part(OTHER, "Plain Basil")] };
        if (isRpc(req, "merge_parts_sealed")) return { status: 200, body: PART };
        return undefined;
      },
    });
    await post(`/vault/v1/parts/${PART}/merge`, { secondary_id: OTHER });
    const a = args(rpcs(requests)[0] as RecordedRequest);
    expect(openText(v2, { table: "parts", column: "name" }, bytes(a.p_name_enc))).toBe("Plain Aster");
    expect(a.p_description_enc).toBeNull();
    expect(a.p_name_aliases).toEqual(["Plain Basil"]);
  });

  it("refuses a merge with itself and a missing secondary before any call", async () => {
    const { post, requests } = rig();
    expect(json(await post(`/vault/v1/parts/${PART}/merge`, { secondary_id: PART.toUpperCase() }))).toEqual({
      error: "cannot_merge_self",
    });
    expect((await post(`/vault/v1/parts/${PART}/merge`, {})).status).toBe(400);
    expect(requests).toEqual([]);
  });

  it("without keys, refuses 503 and calls nothing", async () => {
    const { post, requests } = rig({ keys: "off" });
    const res = await post(`/vault/v1/parts/${PART}/merge`, { secondary_id: OTHER, description: "d" });
    expect(json(res)).toEqual({ error: "upstream_unavailable" });
    expect(requests).toEqual([]);
  });
});

describe("POST /vault/v1/part-suggestions/:id/confirm", () => {
  it("seals the suggestion's own name and description when no name is given", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isTable(req, "part_suggestions")) {
          return { status: 200, body: [{ id: SUGGESTION, name: "Plain Fern", description: "A suggested text.", key_version: null }] };
        }
        if (isRpc(req, "confirm_part_suggestion_sealed")) return { status: 200, body: PART };
        return undefined;
      },
    });
    expect(json(await post(`/vault/v1/part-suggestions/${SUGGESTION}/confirm`, {}))).toEqual({ id: PART });
    const a = args(rpcs(requests)[0] as RecordedRequest);
    expect(a).toMatchObject({ p_suggestion_id: SUGGESTION, p_name: null, p_key_version: 2 });
    expect(openText(v2, { table: "parts", column: "name" }, bytes(a.p_name_enc))).toBe("Plain Fern");
    expect(openText(v2, { table: "parts", column: "description" }, bytes(a.p_description_enc))).toBe("A suggested text.");
    expect(a.p_name_bidxs).toHaveLength(2);
  });

  it("seals the name the user gave instead", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isTable(req, "part_suggestions")) return { status: 200, body: [{ id: SUGGESTION, name: "Plain Fern", description: null }] };
        if (isRpc(req, "confirm_part_suggestion_sealed")) return { status: 200, body: PART };
        return undefined;
      },
    });
    await post(`/vault/v1/part-suggestions/${SUGGESTION}/confirm`, { name: " Plain Gorse " });
    const a = args(rpcs(requests)[0] as RecordedRequest);
    expect(openText(v2, { table: "parts", column: "name" }, bytes(a.p_name_enc))).toBe("Plain Gorse");
    expect(a.p_description_enc).toBeNull();
  });

  const suggestionRow = { status: 200, body: [{ id: SUGGESTION, name: "Plain Fern", description: null }] };

  it("tries the older live version when the part it lands on was sealed before a rotation", async () => {
    const { post, requests, logs } = rig({
      answer: (req) => {
        if (isTable(req, "part_suggestions")) return suggestionRow;
        if (isRpc(req, "confirm_part_suggestion_sealed")) {
          return args(req).p_key_version === 1 ? { status: 200, body: PART } : refusal("stale_key_version");
        }
        return undefined;
      },
    });
    expect(json(await post(`/vault/v1/part-suggestions/${SUGGESTION}/confirm`, {}))).toEqual({ id: PART });
    const versions = rpcs(requests).map((r) => args(r).p_key_version);
    expect(versions).toEqual([2, 1]);
    const underV1 = args(rpcs(requests)[1] as RecordedRequest);
    expect(openText(v1, { table: "parts", column: "name" }, bytes(underV1.p_name_enc))).toBe("Plain Fern");
    expect(underV1.p_name_bidx).toBe(hex(nameBlindIndex(v1, "parts.name", "Plain Fern")));
    expect(logs).toEqual([]);
  });

  it("passes on stale_key_version when every live version is stale twice: a race, retried once", async () => {
    const { post, requests, logs } = rig({
      answer: (req) => {
        if (isTable(req, "part_suggestions")) return suggestionRow;
        if (isRpc(req, "confirm_part_suggestion_sealed")) return refusal("stale_key_version");
        return undefined;
      },
    });
    const res = await post(`/vault/v1/part-suggestions/${SUGGESTION}/confirm`, {});
    expect(json(res)).toEqual({ error: "stale_key_version" });
    expect(rpcs(requests).map((r) => args(r).p_key_version)).toEqual([2, 1, 2, 1]);
    expect(logs).toEqual([{ event: "name_edit_sealed_refused", uid: USER_A, code: "stale_key_version" }]);
  });

  it("stops at a refusal that is not a stale version, without trying the older one", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isTable(req, "part_suggestions")) return suggestionRow;
        if (isRpc(req, "confirm_part_suggestion_sealed")) return refusal("suggestion_not_open");
        return undefined;
      },
    });
    expect(json(await post(`/vault/v1/part-suggestions/${SUGGESTION}/confirm`, {}))).toEqual({ error: "suggestion_not_open" });
    expect(rpcs(requests).map((r) => args(r).p_key_version)).toEqual([2]);
  });

  it("a suggestion it cannot read is refused suggestion_not_found; no twin", async () => {
    const { post, requests } = rig();
    const res = await post(`/vault/v1/part-suggestions/${SUGGESTION}/confirm`, { name: "Plain Gorse" });
    expect(json(res)).toEqual({ error: "suggestion_not_found" });
    expect(res.status).toBe(404);
    expect(rpcs(requests)).toEqual([]);
  });

  it("refuses a blank given name", async () => {
    const { post, requests } = rig();
    expect(json(await post(`/vault/v1/part-suggestions/${SUGGESTION}/confirm`, { name: " " }))).toEqual({ error: "empty_part_name" });
    expect(requests).toEqual([]);
  });
});

describe("POST /vault/v1/persons/:id/rename", () => {
  it("seals under persons' domain and seals the mentions' new name", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isTable(req, "persons")) return { status: 200, body: [{ ...part(PERSON, "Plain Ansel"), relationship: null }] };
        if (isRpc(req, "rename_person_sealed")) return { status: 200, body: renamed(PERSON, "collision_person_id") };
        return undefined;
      },
    });
    const res = await post(`/vault/v1/persons/${PERSON}/rename`, { name: "Plain Ansel Two" });
    expect(json(res)).toEqual({ id: PERSON, canonical_name: "x", collision: false, collision_person_id: null });
    const a = args(rpcs(requests)[0] as RecordedRequest);
    expect(a.p_person_id).toBe(PERSON);
    expect(a.p_name_bidx).toBe(hex(nameBlindIndex(v2, "persons.name", "Plain Ansel Two")));
    expect(a.p_name_aliases).toEqual(["Plain Ansel"]);
    expect(openText(v2, { table: "entry_persons", column: "name" }, bytes(a.p_entry_person_name_enc))).toBe("Plain Ansel Two");
    expect(openText(v2, { table: "persons", column: "name" }, bytes(a.p_name_enc))).toBe("Plain Ansel Two");
  });

  it("refuses an empty name with the person code", async () => {
    const { post } = rig();
    expect(json(await post(`/vault/v1/persons/${PERSON}/rename`, { name: "" }))).toEqual({ error: "empty_person_name" });
    expect(json(await post(`/vault/v1/persons/${PERSON}/rename`, { name: "!!" }))).toEqual({ error: "invalid_person_name" });
  });
});

describe("POST /vault/v1/persons/:id/merge", () => {
  it("seals the merged aliases (relationship qualifiers too), the given summary and the survivor's name on the mentions", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isTable(req, "persons")) {
          return {
            status: 200,
            body: [
              { ...part(PERSON, "Plain Sam"), relationship: "friend" },
              { ...part(OTHER, "Plain Sam Two", ["Plain Wren"]), relationship: "coworker" },
            ],
          };
        }
        if (isRpc(req, "merge_persons_sealed")) return { status: 200, body: PERSON };
        return undefined;
      },
    });
    expect(json(await post(`/vault/v1/persons/${PERSON}/merge`, { secondary_id: OTHER, summary: " a summary " }))).toEqual({
      id: PERSON,
    });
    const a = args(rpcs(requests)[0] as RecordedRequest);
    expect(a).toMatchObject({ p_primary_person_id: PERSON, p_secondary_person_id: OTHER, p_summary: " a summary ", p_key_version: 2 });
    expect([...(a.p_name_aliases as string[])].sort()).toEqual(
      ["Plain Sam (friend)", "Plain Sam Two", "Plain Sam Two (coworker)", "Plain Wren"].sort(),
    );
    expect(openText(v2, { table: "persons", column: "summary" }, bytes(a.p_summary_enc))).toBe("a summary");
    expect(openText(v2, { table: "entry_persons", column: "name" }, bytes(a.p_entry_person_name_enc))).toBe("Plain Sam");
    // The plaintext the mentions' ciphertext is of, for the RPC's stale_name check.
    expect(a.p_survivor_name).toBe("Plain Sam");
  });

  it("reads the survivor again after stale_name and reseals the mentions' name from the new spelling", async () => {
    let reads = 0;
    const { post, requests, logs, reports } = rig({
      answer: (req) => {
        if (isTable(req, "persons")) {
          reads += 1;
          const survivor = reads === 1 ? "Plain Sam" : "plain sam";
          return {
            status: 200,
            body: [
              { ...part(PERSON, survivor), relationship: null },
              { ...part(OTHER, "Plain Sam Two"), relationship: null },
            ],
          };
        }
        if (isRpc(req, "merge_persons_sealed")) {
          return args(req).p_survivor_name === "Plain Sam" ? refusal("stale_name") : { status: 200, body: PERSON };
        }
        return undefined;
      },
    });
    expect(json(await post(`/vault/v1/persons/${PERSON}/merge`, { secondary_id: OTHER }))).toEqual({ id: PERSON });
    const sent = rpcs(requests).map((r) => args(r));
    expect(sent.map((a) => a.p_survivor_name)).toEqual(["Plain Sam", "plain sam"]);
    expect(openText(v2, { table: "entry_persons", column: "name" }, bytes(sent[1]?.p_entry_person_name_enc))).toBe("plain sam");
    expect(logs).toEqual([]);
    expect(reports).toEqual([]);
  });

  it("without keys, refuses 503 and calls nothing", async () => {
    const { post, requests } = rig({ keys: "off" });
    const res = await post(`/vault/v1/persons/${PERSON}/merge`, { secondary_id: OTHER });
    expect(json(res)).toEqual({ error: "upstream_unavailable" });
    expect(requests).toEqual([]);
  });
});

describe("the pass-through name edits", () => {
  it("delete_part, delete_person and undo_merge go straight to their RPC", async () => {
    const { post, requests } = rig({
      answer: (req) => {
        if (isRpc(req, "delete_part") || isRpc(req, "delete_person")) return { status: 200, rawBody: "null" };
        if (isRpc(req, "undo_merge")) return { status: 200, body: PART };
        return undefined;
      },
    });
    expect(json(await post(`/vault/v1/parts/${PART}/delete`, {}))).toEqual({});
    expect(json(await post(`/vault/v1/persons/${PERSON}/delete`, {}))).toEqual({});
    expect(json(await post(`/vault/v1/part-merges/${MERGE}/undo`, {}))).toEqual({ id: PART });
    expect(requests.map((r) => [rpcName(r), args(r)])).toEqual([
      ["delete_part", { p_part_id: PART }],
      ["delete_person", { p_person_id: PERSON }],
      ["undo_merge", { p_merge_id: MERGE }],
    ]);
    expect((await post(`/vault/v1/parts/${PART}/delete`, { why: 1 })).status).toBe(400);
  });
});

describe("keys", () => {
  it("are released after the edit, sealed or not", async () => {
    const { post, loaded } = rig({
      answer: (req) => {
        if (isTable(req, "parts")) return { status: 200, body: [part(PART, "Plain Rowan")] };
        return { status: 500, body: { code: "P0001", message: "boom" } };
      },
    });
    await post(`/vault/v1/parts/${PART}/rename`, { name: "Plain Rowan Two" });
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.at(2)).toBeNull();
  });
});
