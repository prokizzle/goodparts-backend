import { describe, expect, it } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";
import { sealPendingPrompts } from "../../sealing/seal-pending-prompts.ts";
import { FakeKeyStore, FakeKms, USER_A } from "../crypto/fakes.ts";

/**
 * goodparts-fkq: a prompt left with plaintext and no sealed copy inside a worker transaction (the
 * relationship-guard prompt reconcile_person (v1) and reconcile_person_sealed raise in SQL; a prompt
 * whose text the rename drain rewrote) is sealed before commit, so no reader meets it without its
 * sealed copy. Synthetic text only.
 */

type Call = { query: string; values: unknown[] };

function fakeTx(rows: unknown[] = []) {
  const calls: Call[] = [];
  const tx = (strings: TemplateStringsArray | unknown[], ...values: unknown[]) => {
    if (!("raw" in strings)) return strings;
    calls.push({ query: strings.join("?"), values });
    return Promise.resolve(calls.length === 1 ? rows : []);
  };
  const updates = () => calls.filter((c) => c.query.includes("update public.prompts"));
  return { tx, calls, updates };
}

const ring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
const onKeys = async () => loadNameKeys(USER_A, { enabled: true, keyring: ring });
const offKeys = async () => loadNameKeys(USER_A, { enabled: false });

const TEXT = '"Plain Planner" and "Plain Planner (coworker)" might be the same person. Merge them?';
const PAYLOAD = '{"reason": "synthetic", "source": "relationship_guard"}';
const ROW = { id: "00000000-0000-4000-8000-000000000001", text: TEXT, payload: PAYLOAD };
const PENDING = /\(\(text is not null and text_enc is null\) or \(payload is not null and payload_enc is null\)\)\s+and \(key_version is null or key_version = \?::int\)\s+for update/;

describe("sealPendingPrompts", () => {
  it("reads the owner's pending prompts under the lock and writes each one's missing sealed copies", async () => {
    const keys = await onKeys();
    const { tx, calls, updates } = fakeTx([ROW]);
    try {
      expect(await sealPendingPrompts(tx, USER_A, keys)).toBe(1);
    } finally {
      keys.release();
    }
    expect(calls[0]?.query).toMatch(/select id, text, payload::text as payload from public\.prompts/);
    expect(calls[0]?.query).not.toMatch(/source =/);
    expect(calls[0]?.query).toMatch(PENDING);
    expect(calls[0]?.values).toEqual([USER_A, 1]);
    const [update] = updates();
    expect(updates()).toHaveLength(1);
    // A copy already present is kept: the rename drain rewrites text alone, so its payload_enc stays.
    expect(update?.query).toMatch(/text_enc = coalesce\(text_enc, \?::bytea\)/);
    expect(update?.query).toMatch(/payload_enc = coalesce\(payload_enc, \?::bytea\)/);
    const current = await ring.currentKeys(USER_A);
    const [textEnc, payloadEnc, version, id, owner] = update?.values ?? [];
    expect(openText(current, { table: "prompts", column: "text" }, textEnc as Buffer)).toBe(TEXT);
    expect(openText(current, { table: "prompts", column: "payload" }, payloadEnc as Buffer)).toBe(PAYLOAD);
    expect(version).toBe(1);
    expect(id).toBe(ROW.id);
    expect(owner).toBe(USER_A);
  });

  it("narrows the read to one source when asked, as upsertPersons does for the guard prompt", async () => {
    const keys = await onKeys();
    const { tx, calls } = fakeTx([ROW]);
    try {
      expect(await sealPendingPrompts(tx, USER_A, keys, { source: "relationship_guard" })).toBe(1);
    } finally {
      keys.release();
    }
    expect(calls[0]?.query).toMatch(/where user_id = \?::uuid and source = \?\s+and \(\(text is not null/);
    expect(calls[0]?.query).toMatch(PENDING);
    expect(calls[0]?.values).toEqual([USER_A, "relationship_guard", 1]);
  });

  it("seals a prompt whose payload is null to a null payload_enc, and one whose text is null to a null text_enc", async () => {
    const keys = await onKeys();
    const { tx, updates } = fakeTx([{ ...ROW, payload: null }, { ...ROW, id: "00000000-0000-4000-8000-000000000002", text: null }]);
    try {
      expect(await sealPendingPrompts(tx, USER_A, keys)).toBe(2);
    } finally {
      keys.release();
    }
    expect(updates()[0]?.values[1]).toBeNull();
    expect(updates()[1]?.values[0]).toBeNull();
  });

  it("writes nothing when no prompt is pending", async () => {
    const keys = await onKeys();
    const { tx, calls, updates } = fakeTx([]);
    try {
      expect(await sealPendingPrompts(tx, USER_A, keys)).toBe(0);
    } finally {
      keys.release();
    }
    expect(calls).toHaveLength(1);
    expect(updates()).toEqual([]);
  });

  it("reads nothing while sealing is off: the plaintext stays for the sweep, as every writer leaves it", async () => {
    const keys = await offKeys();
    const { tx, calls } = fakeTx([ROW]);
    try {
      expect(await sealPendingPrompts(tx, USER_A, keys)).toBe(0);
    } finally {
      keys.release();
    }
    expect(calls).toEqual([]);
  });
});
