import { describe, expect, it } from "vitest";
import { openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";
import { insertPromptSealed, type PromptInsert } from "../../sealing/prompt-insert.ts";
import { markTainted, withTaintScope } from "../../sealing/taint.ts";
import { FakeKeyStore, FakeKms, USER_A } from "../crypto/fakes.ts";

/**
 * goodparts-cje: a prompt is written with its sealed text (and payload) in the insert itself, so no
 * reader ever meets a row the sealer has not reached. The sealer's predicate skips such a row
 * (sealer.integration.test.ts). Synthetic text only.
 */

type Call = { query: string; values: unknown[] };

/** A transaction handle recording each statement's text and values, answering `rows`. */
function fakeTx(rows: unknown[] = []) {
  const calls: Call[] = [];
  const tx = (strings: TemplateStringsArray | unknown[], ...values: unknown[]) => {
    if (!("raw" in strings)) return strings;
    calls.push({ query: strings.join("?"), values });
    return Promise.resolve(rows);
  };
  const inserts = () => calls.filter((c) => c.query.includes("insert into public.prompts"));
  return { tx, calls, inserts };
}

const TEXT_FIELD = { table: "prompts", column: "text" } as const;
const PAYLOAD_FIELD = { table: "prompts", column: "payload" } as const;

const prompt: PromptInsert = {
  userId: USER_A,
  type: "disambiguate",
  text: '"Plain Planner" and "Plain Voice" seem like the same part. Merge them?',
  targetKind: "part",
  targetId: "00000000-0000-4000-8000-000000000001",
  targetId2: "00000000-0000-4000-8000-000000000002",
  payload: { confidence: 0.9, reason: "synthetic" },
  priority: 4,
  sourceEntryId: "00000000-0000-4000-8000-000000000003",
};

const ring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
const onKeys = async () => loadNameKeys(USER_A, { enabled: true, keyring: ring });
const offKeys = async () => loadNameKeys(USER_A, { enabled: false });
const current = async () => ring.currentKeys(USER_A);

/** The column a statement's value lands in, by the insert's column list. */
function columnOf(insert: Call, column: string): unknown {
  const list = /insert into public\.prompts \(([^)]*)\)/.exec(insert.query)?.[1] ?? "";
  const index = list.split(",").map((c) => c.trim()).indexOf(column);
  expect(index, `column ${column} in ${list}`).toBeGreaterThanOrEqual(0);
  return insert.values[index];
}

describe("insertPromptSealed", () => {
  it("writes the text and payload beside their sealed copies and the key version (dual write)", async () => {
    const keys = await onKeys();
    const { tx, inserts } = fakeTx([{ id: "p1" }]);

    const id = await insertPromptSealed(tx, keys, prompt);

    expect(id).toBe("p1");
    const [insert] = inserts();
    expect(insert).toBeDefined();
    expect(columnOf(insert!, "text")).toBe(prompt.text);
    expect(openText(await current(), TEXT_FIELD, columnOf(insert!, "text_enc") as Buffer)).toBe(prompt.text);
    expect(JSON.parse(columnOf(insert!, "payload") as string)).toEqual(prompt.payload);
    expect(JSON.parse(openText(await current(), PAYLOAD_FIELD, columnOf(insert!, "payload_enc") as Buffer) as string)).toEqual(
      prompt.payload,
    );
    expect(columnOf(insert!, "key_version")).toBe(1);
    expect(columnOf(insert!, "type")).toBe("disambiguate");
    expect(columnOf(insert!, "target_id_2")).toBe(prompt.targetId2);
    expect(columnOf(insert!, "source_entry_id")).toBe(prompt.sourceEntryId);
    expect(columnOf(insert!, "source")).toBeNull();
    keys.release();
  });

  it("keeps the text as the statement's second value, where the stage tests read it", async () => {
    const { tx, inserts } = fakeTx();
    await insertPromptSealed(tx, await offKeys(), prompt);
    expect(inserts()[0]?.values[1]).toBe(prompt.text);
  });

  it("seals no payload when there is none, and sets no payload_enc", async () => {
    const keys = await onKeys();
    const { tx, inserts } = fakeTx();
    await insertPromptSealed(tx, keys, { ...prompt, payload: undefined });
    const [insert] = inserts();
    expect(columnOf(insert!, "payload")).toBeNull();
    expect(columnOf(insert!, "payload_enc")).toBeNull();
    expect(columnOf(insert!, "key_version")).toBe(1);
    keys.release();
  });

  it("writes plaintext only, with no key version, while sealing is off", async () => {
    const { tx, inserts } = fakeTx();
    await insertPromptSealed(tx, await offKeys(), prompt);
    const [insert] = inserts();
    expect(columnOf(insert!, "text")).toBe(prompt.text);
    expect(columnOf(insert!, "text_enc")).toBeNull();
    expect(columnOf(insert!, "payload_enc")).toBeNull();
    expect(columnOf(insert!, "key_version")).toBeNull();
  });

  it("dual-writes under taint too: the taint rule is the site's, and the text is built from stored names", async () => {
    const keys = await onKeys();
    const { tx, inserts } = fakeTx();
    await withTaintScope(async () => {
      markTainted();
      await insertPromptSealed(tx, keys, prompt);
    });
    const [insert] = inserts();
    expect(columnOf(insert!, "text")).toBe(prompt.text);
    expect(openText(await current(), TEXT_FIELD, columnOf(insert!, "text_enc") as Buffer)).toBe(prompt.text);
    expect(columnOf(insert!, "key_version")).toBe(1);
    keys.release();
  });

  it("adds the caller's not-exists guard to the one statement", async () => {
    const { tx, calls, inserts } = fakeTx();
    await insertPromptSealed(tx, await offKeys(), prompt, {
      unless: (db) => db`select 1 from public.prompts where user_id = ${USER_A}::uuid and type = 'disambiguate'`,
    });
    // The guard is a nested fragment; the fake records it as its own call, after the statement.
    const [insert] = inserts();
    expect(insert?.query).toContain("where ?");
    expect(calls.some((c) => c.query.startsWith("not exists ("))).toBe(true);
    expect(calls.some((c) => c.query.includes("type = 'disambiguate'") && c.values[0] === USER_A)).toBe(true);
  });

  it("stores an empty source entry id as null", async () => {
    const { tx, inserts } = fakeTx();
    await insertPromptSealed(tx, await offKeys(), { ...prompt, sourceEntryId: "" });
    expect(columnOf(inserts()[0]!, "source_entry_id")).toBeNull();
  });
});
