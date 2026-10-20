import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model calls and the process keyring are stubbed; every statement reaches the database.
const keys = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
  // No embedding: archetype grounding is skipped for the part, which the stage tolerates.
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
import { detectRenameCandidatesStage } from "../../stages/detect-rename-candidates.ts";
import type { StageContext } from "../../stages/types.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 (GOO-1120): detect-rename-candidates never copies an OPENED part name into the
 * plaintext prompts.text. The gate and the model read the opened name; the rename question names
 * the part by its STORED name. The suggested name is the model's own output, a plaintext source.
 *
 * As in the sealed-reads-9b suites, a value's `_enc` is rewritten under `app.seal_only` to a
 * decoy its plaintext does not hold. The stage runs with sealing on and the test's keyring.
 * Synthetic names only.
 */

// The opened name passes the gate on its own ("Part N"), since the gate reads the opened name
// (GOO-1129); the stored plaintext "Voice" passes it too, as a stock word.
const OPENED = "Part 42";

describeDb("opened values never reach a plaintext column: detect-rename-candidates", () => {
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

  it("writes no rename prompt when the prompt showed an opened name the plaintext lacks (GOO-1146 B3)", async () => {
    const [row] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency, description)
      values (${fx.userId}, 'Voice', public.canonicalize_part_name('Voice'), 'MANAGER', 1, 'keeps lists')
      returning id
    `;
    const id = (row as { id: string }).id;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", id, OPENED);
    vi.mocked(chat).mockImplementation(async (opts: { user: string }) => {
      modelInput.push(opts.user);
      return JSON.stringify({
        results: [{ index: 0, shouldRename: true, suggestedName: "The List Keeper", confidence: 0.9, reason: "keeps lists" }],
      });
    });

    await detectRenameCandidatesStage.run(ctx());

    // The model read the opened name.
    expect(modelInput.join("\n")).toContain(OPENED);
    // A tainted run: the suggested name is model output from that prompt, and the app shows no
    // rename without it, so none is asked this run.
    const prompts = await sql<{ text: string }[]>`
      select text from public.prompts where user_id = ${fx.userId} and type = 'rename'
    `;
    expect(prompts).toHaveLength(0);
  });

  it("names the part in the rename question by its stored name when nothing read was tainted", async () => {
    await sql`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency, description)
      values (${fx.userId}, 'Voice', public.canonicalize_part_name('Voice'), 'MANAGER', 1, 'keeps lists')
    `;
    await sealUser(sql, keyring, fx.userId);
    vi.mocked(chat).mockImplementation(async () =>
      JSON.stringify({
        results: [{ index: 0, shouldRename: true, suggestedName: "The List Keeper", confidence: 0.9, reason: "keeps lists" }],
      }),
    );

    await detectRenameCandidatesStage.run(ctx());

    const prompts = await sql<{ text: string; payload: string }[]>`
      select text, payload::text as payload from public.prompts where user_id = ${fx.userId} and type = 'rename'
    `;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.text).toBe(
      'Your part "Voice" could use a clearer name. Does "The List Keeper" fit — or what would you call it?',
    );
    expect(JSON.parse(prompts[0]?.payload ?? "{}")).toMatchObject({ suggestedName: "The List Keeper", reason: "keeps lists" });
  });

  // GOO-1139: the roster block shows the model every part's opened aliases. Renaming onto one
  // that no stored value holds is no new output, so no rename prompt is written.
  it("writes no rename prompt for a suggestion echoing another part's opened alias", async () => {
    const parts = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency, description)
      values (${fx.userId}, 'Voice', public.canonicalize_part_name('Voice'), 'MANAGER', 1, 'keeps lists'),
             (${fx.userId}, 'Quiet Keeper', public.canonicalize_part_name('Quiet Keeper'), 'EXILE', 1, null)
      returning id
    `;
    const [voice, keeper] = parts.map((r) => r.id);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", voice!, OPENED);
    await sealOnly("parts", "name_aliases", keeper!, JSON.stringify(["Decoyed Keeper"]));
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        results: [{ index: 0, shouldRename: true, suggestedName: "Decoyed Keeper", confidence: 0.9, reason: "keeps lists" }],
      }),
    );

    await detectRenameCandidatesStage.run(ctx());

    const prompts = await sql<{ text: string; payload: string }[]>`
      select text, payload::text as payload from public.prompts where user_id = ${fx.userId} and type = 'rename'
    `;
    expect(prompts).toEqual([]);
  });

  it("writes no rename prompt for a suggestion echoing an opened alias of a part deleted while the model answers", async () => {
    const parts = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency, description)
      values (${fx.userId}, 'Voice', public.canonicalize_part_name('Voice'), 'MANAGER', 1, 'keeps lists'),
             (${fx.userId}, 'Quiet Keeper', public.canonicalize_part_name('Quiet Keeper'), 'EXILE', 1, null)
      returning id
    `;
    const [voice, keeper] = parts.map((r) => r.id);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", voice!, OPENED);
    await sealOnly("parts", "name_aliases", keeper!, JSON.stringify(["Decoyed Keeper"]));
    // delete_part's effect: the content epoch the write fence reads is not advanced.
    vi.mocked(chat).mockImplementation(async () => {
      await sql`delete from public.parts where id = ${keeper!}`;
      return JSON.stringify({
        results: [{ index: 0, shouldRename: true, suggestedName: "Decoyed Keeper", confidence: 0.9, reason: "keeps lists" }],
      });
    });

    await detectRenameCandidatesStage.run(ctx());

    const prompts = await sql`select 1 from public.prompts where user_id = ${fx.userId} and type = 'rename'`;
    expect(prompts).toHaveLength(0);
  });
});
