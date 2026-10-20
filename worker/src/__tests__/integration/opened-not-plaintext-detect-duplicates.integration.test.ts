import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model calls and the process keyring are stubbed; every statement reaches the database.
const keys = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  // No embedding: the stage degrades to its name + role heuristic, which this pair passes.
  embed: vi.fn(async () => {
    throw new Error("no embeddings in this test");
  }),
}));
vi.mock("../../sealing/shared-keyring.ts", () => ({
  sharedKeyring: () => keys.current,
  resetSharedKeyringForTests: () => {},
}));
vi.mock("../../sentry.ts", () => ({ captureError: vi.fn() }));

import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { detectDuplicatesStage } from "../../stages/detect-duplicates.ts";
import type { StageContext } from "../../stages/types.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 (GOO-1120): detect-duplicates never copies an OPENED part name into the plaintext
 * prompts.text or prompts.payload. The model reads the opened names; the merge question and its
 * fallback suggestedName carry the parts' STORED names.
 *
 * As in the sealed-reads-9b suites, a value's `_enc` is rewritten under `app.seal_only` to a
 * decoy its plaintext does not hold. The stage runs with sealing on and the test's keyring.
 * Synthetic names only.
 */

const DECOY = "Decoyed";

describeDb("opened values never reach a plaintext column: detect-duplicates", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let entryId: string;
  let modelInput: string[];

  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const current = await keyring.currentKeys(fx.userId);
    const sealed = sealText(current, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      // parts_preserve_user_corrections puts back a part's sealed aliases otherwise (columns.ts).
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  async function insertPart(name: string): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency)
      values (${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', 1)
      returning id
    `;
    return (row as { id: string }).id;
  }

  const ctx = (): StageContext => ({ entryId, userId: fx.userId, transcript: "a transcript", cleanedTranscript: null });

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    keys.current = keyring;
    vi.stubEnv("CONTENT_SEALING_ENABLED", "true");
    entryId = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript)
      values (${entryId}, ${fx.userId}, 'enriched', 'a transcript')
    `;
    modelInput = [];
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.mocked(chat).mockReset();
    await teardown(fx);
  });

  it("writes the merge question and the fallback suggestedName from the stored names", async () => {
    const a = await insertPart("Plain Planner");
    const b = await insertPart("Plain Planner Voice");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", a, `${DECOY} Planner`);
    await sealOnly("parts", "name", b, `${DECOY} Planner Voice`);
    // The model confirms the pair and proposes no name, so the stage falls back to the first part's.
    vi.mocked(chat).mockImplementation(async (opts: { user: string }) => {
      modelInput.push(opts.user);
      return JSON.stringify({ results: [{ pair: 0, isDuplicate: true, confidence: 0.9, suggestedName: "", reason: "same" }] });
    });

    await detectDuplicatesStage.run(ctx());

    // The model read the opened names.
    expect(modelInput.join("\n")).toContain(DECOY);
    const prompts = await sql<{ text: string; payload: string }[]>`
      select text, payload::text as payload from public.prompts
      where user_id = ${fx.userId} and type = 'disambiguate' and target_kind = 'part'
    `;
    expect(prompts).toHaveLength(1);
    const [prompt] = prompts;
    expect(prompt?.text).not.toContain(DECOY);
    expect(prompt?.payload).not.toContain(DECOY);
    expect([prompt?.text]).toContainEqual(
      expect.stringMatching(/^"Plain Planner( Voice)?" and "Plain Planner( Voice)?" seem like the same part\. Merge them\?$/),
    );
    expect(JSON.parse(prompt?.payload ?? "{}").suggestedName).toMatch(/^Plain Planner( Voice)?$/);
    // A tainted run: the model's reason is withheld (GOO-1146 B3).
    expect(JSON.parse(prompt?.payload ?? "{}")).not.toHaveProperty("reason");
  });

  // GOO-1139: the model is shown the opened names and may echo one back as its suggestion.
  it.each([
    ["an opened name", `${DECOY} Planner Voice`],
    ["an opened alias", `${DECOY} Alias`],
  ])("writes the stored name for a suggestedName echoing %s", async (_label, echo) => {
    const a = await insertPart("Plain Planner");
    const b = await insertPart("Plain Planner Voice");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", a, `${DECOY} Planner`);
    await sealOnly("parts", "name", b, `${DECOY} Planner Voice`);
    await sealOnly("parts", "name_aliases", b, JSON.stringify([`${DECOY} Alias`]));
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({ results: [{ pair: 0, isDuplicate: true, confidence: 0.9, suggestedName: echo, reason: "same" }] }),
    );

    await detectDuplicatesStage.run(ctx());

    const prompts = await sql<{ text: string; payload: string }[]>`
      select text, payload::text as payload from public.prompts
      where user_id = ${fx.userId} and type = 'disambiguate' and target_kind = 'part'
    `;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).not.toContain(DECOY);
    expect(prompts[0]?.payload).not.toContain(DECOY);
    expect(JSON.parse(prompts[0]?.payload ?? "{}").suggestedName).toBe("Plain Planner Voice");
  });

  // GOO-1139: delete_part does not advance the content epoch, so the write fence lets the write
  // through; the prompt snapshot read before the model call still holds the deleted part.
  it("falls back for a suggestedName echoing a third part's opened alias, deleted while the model answers", async () => {
    const a = await insertPart("Plain Planner");
    const b = await insertPart("Plain Planner Voice");
    const third = await insertPart("Plain Mender");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name_aliases", third, JSON.stringify([`${DECOY} Mender`]));
    vi.mocked(chat).mockImplementation(async () => {
      await sql`delete from public.parts where id = ${third}`;
      return JSON.stringify({
        results: [{ pair: 0, isDuplicate: true, confidence: 0.9, suggestedName: `${DECOY} Mender`, reason: "same" }],
      });
    });

    await detectDuplicatesStage.run(ctx());

    const prompts = await sql<{ payload: string }[]>`
      select payload::text as payload from public.prompts
      where user_id = ${fx.userId} and type = 'disambiguate' and target_kind = 'part' and target_id in (${a}, ${b}) and target_id_2 in (${a}, ${b})
    `;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.payload).not.toContain(DECOY);
    expect(JSON.parse(prompts[0]?.payload ?? "{}").suggestedName).toMatch(/^Plain Planner( Voice)?$/);
  });
});
