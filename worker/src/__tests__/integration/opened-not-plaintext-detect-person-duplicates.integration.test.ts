import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model calls and the process keyring are stubbed; every statement reaches the database.
const keys = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  // No embedding: the stage degrades to its name + relationship heuristic, which this pair passes.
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
import { detectPersonDuplicatesStage } from "../../stages/detect-person-duplicates.ts";
import type { StageContext } from "../../stages/types.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 (GOO-1120): detect-person-duplicates never copies an OPENED person name into the
 * plaintext prompts.text or prompts.payload. The model reads the opened names; the merge
 * question and its fallback suggestedName carry the people's STORED names.
 *
 * As in the sealed-reads-9b suites, a value's `_enc` is rewritten under `app.seal_only` to a
 * decoy its plaintext does not hold. The stage runs with sealing on and the test's keyring.
 * Synthetic names only.
 */

const DECOY = "Decoyed";

describeDb("opened values never reach a plaintext column: detect-person-duplicates", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let entryId: string;
  let modelInput: string[];

  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const current = await keyring.currentKeys(fx.userId);
    const sealed = sealText(current, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  async function insertPerson(name: string): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, relationship, kind, frequency)
      values (${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'friend', 'person', 1)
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

  it("writes the merge question from the stored names, and no merged name", async () => {
    const a = await insertPerson("Plain Avery");
    const b = await insertPerson("Plain Avery Stone");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("persons", "name", a, `${DECOY} Avery`);
    await sealOnly("persons", "name", b, `${DECOY} Avery Stone`);
    // The model confirms the pair. A name it proposed would have nowhere to go (GOO-1134).
    vi.mocked(chat).mockImplementation(async (opts: { user: string }) => {
      modelInput.push(opts.user);
      return JSON.stringify({ results: [{ pair: 0, isDuplicate: true, confidence: 0.9, reason: "same" }] });
    });

    await detectPersonDuplicatesStage.run(ctx());

    // The model read the opened names.
    expect(modelInput.join("\n")).toContain(DECOY);
    const prompts = await sql<{ text: string; payload: string }[]>`
      select text, payload::text as payload from public.prompts
      where user_id = ${fx.userId} and type = 'disambiguate' and target_kind = 'person'
    `;
    expect(prompts).toHaveLength(1);
    const [prompt] = prompts;
    expect(prompt?.text).not.toContain(DECOY);
    expect(prompt?.payload).not.toContain(DECOY);
    expect([prompt?.text]).toContainEqual(
      expect.stringMatching(/^"Plain Avery( Stone)?" and "Plain Avery( Stone)?" might be the same person\. Merge them\?$/),
    );
    expect(JSON.parse(prompt?.payload ?? "{}")).not.toHaveProperty("suggestedName");
    // A tainted run: the model's reason is withheld (GOO-1146 B3).
    expect(JSON.parse(prompt?.payload ?? "{}")).not.toHaveProperty("reason");
  });
});
