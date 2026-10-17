import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call and the process keyring are stubbed; every statement reaches the database.
const keys = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
}));
vi.mock("../../sealing/shared-keyring.ts", () => ({
  sharedKeyring: () => keys.current,
  resetSharedKeyringForTests: () => {},
}));

import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { analyzeStage } from "../../stages/analyze.ts";
import type { StageContext } from "../../stages/types.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * Decision 031 (GOO-1120): analyze never copies an OPENED part name into a plaintext column.
 * The roster's opened names steer the model and the user-label logic; reconcile_part's p_name
 * (which it may insert into parts.name) and the label prompt's text carry STORED names only.
 *
 * As in the sealed-reads-9b suites, a value's `_enc` is rewritten under `app.seal_only` to a
 * decoy its plaintext does not hold. The stage runs with sealing on and the test's keyring, so
 * it reads the decoy; no plaintext column it writes may contain it. Synthetic names only.
 */

const DECOY = "Decoyed";

describeDb("opened values never reach a plaintext column: analyze", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let entryId: string;

  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const current = await keyring.currentKeys(fx.userId);
    const sealed = sealText(current, { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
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

  const ctx = (): StageContext => ({
    entryId,
    userId: fx.userId,
    transcript: "Synthetic entry: the critic kept telling me the draft was not good enough.",
    cleanedTranscript: null,
  });

  /** The model folds the user's "the critic" into the roster name it was shown: the opened one. */
  function modelAnswers(name: string): void {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        title: "A Long Evening",
        mood: { primary: "tense", score: 4 },
        themes: ["work"],
        summary: "You noticed a voice pushing you.",
        parts: [{ name, userLabel: "the critic", roleCategory: "MANAGER", description: "pushes" }],
      }),
    );
  }

  const partNames = async () =>
    (await sql<{ name: string }[]>`select name from public.parts where user_id = ${fx.userId} order by name`).map(
      (r) => r.name,
    );

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    keys.current = keyring;
    vi.stubEnv("CONTENT_SEALING_ENABLED", "true");
    entryId = randomUUID();
    await sql`
      insert into public.entries (id, user_id, status, transcript)
      values (${entryId}, ${fx.userId}, 'analyzing', 'a transcript')
    `;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.mocked(chat).mockReset();
    await teardown(fx);
  });

  it("reconciles a label that names a roster part under the part's stored name, not the opened one", async () => {
    const editor = await insertPart("Plain Vigilant Editor");
    const critic = await insertPart("Plain Critic");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", editor, `${DECOY} Vigilant Editor`);
    await sealOnly("parts", "name", critic, `${DECOY} Critic`);
    modelAnswers(`${DECOY} Vigilant Editor`);

    await analyzeStage.run(ctx());

    // reconcile_part found the critic by its stored name; no part was created from the decoy.
    expect(await partNames()).toEqual(["Plain Critic", "Plain Vigilant Editor"]);
    const links = await sql<{ part_id: string; name: string }[]>`
      select part_id, name from public.entry_parts where entry_id = ${entryId}
    `;
    expect(links).toEqual([{ part_id: critic, name: "Plain Critic" }]);
  });

  it("asks the label question with the folded part's stored name, not the opened one", async () => {
    const editor = await insertPart("Plain Vigilant Editor");
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", editor, `${DECOY} Vigilant Editor`);
    modelAnswers(`${DECOY} Vigilant Editor`);

    await analyzeStage.run(ctx());

    expect(await partNames()).toEqual(["Plain Vigilant Editor", "The Critic"]);
    const prompts = await sql<{ text: string; target_id: string }[]>`
      select text, target_id from public.prompts where user_id = ${fx.userId} and type = 'disambiguate'
    `;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.target_id).toBe(editor);
    expect(prompts[0]?.text).toBe('"The Critic" and "Plain Vigilant Editor" might be the same part. Merge them?');
    expect(prompts[0]?.text).not.toContain(DECOY);
  });
});
