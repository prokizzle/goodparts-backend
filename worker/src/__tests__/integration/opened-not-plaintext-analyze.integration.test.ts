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

  async function insertPart(name: string, aliases: string[] = [], frequency = 1): Promise<string> {
    const [row] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency, name_aliases)
      values (${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', ${frequency}, ${aliases}::text[])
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

  /**
   * The model folds the user's "the critic" into the roster name it was shown: the opened one.
   * With `userLabel` null it answers a roster name of its own accord (GOO-1139).
   */
  function modelAnswers(name: string, userLabel: string | null = "the critic"): void {
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        title: "A Long Evening",
        mood: { primary: "tense", score: 4 },
        themes: ["work"],
        summary: "You noticed a voice pushing you.",
        parts: [{ name, ...(userLabel === null ? {} : { userLabel }), roleCategory: "MANAGER", description: "pushes" }],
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

  /** Every plaintext name analyze may have written for this user: parts and entry_parts. */
  const plaintextNames = async () => [
    ...(await sql<{ name: string; name_aliases: string[] }[]>`
      select name, name_aliases from public.parts where user_id = ${fx.userId}
    `).flatMap((r) => [r.name, ...r.name_aliases]),
    ...(await sql<{ name: string }[]>`select name from public.entry_parts where user_id = ${fx.userId}`).map((r) => r.name),
  ];

  it("writes a copied opened description as its part's stored text, and new prose as it is (GOO-1146)", async () => {
    const guard = await insertPart("Plain Guard");
    const critic = await insertPart("Plain Critic");
    await sql`update public.parts set description = 'Keeps watch at night.' where id = ${guard}`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "description", guard, `${DECOY} guard of the gate.`);
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        title: "A Long Evening",
        mood: { primary: "tense", score: 4 },
        themes: ["work"],
        summary: "You noticed a voice pushing you.",
        parts: [
          { name: "Plain Critic", roleCategory: "MANAGER", description: `${DECOY} GUARD of the gate.` },
          { name: "Fresh Voice", roleCategory: "MANAGER", description: "Hums while it works." },
        ],
      }),
    );

    await analyzeStage.run(ctx());

    const rows = await sql<{ id: string; name: string; description: string | null }[]>`
      select id, name, description from public.parts where user_id = ${fx.userId} order by name
    `;
    expect(rows.map((r) => [r.name, r.description])).toEqual([
      ["Fresh Voice", "Hums while it works."],
      ["Plain Critic", "Keeps watch at night."],
      ["Plain Guard", "Keeps watch at night."],
    ]);
    expect(rows.find((r) => r.name === "Plain Critic")?.id).toBe(critic);
  });

  it("reconciles a no-label echo of an opened part name under the part's stored name (GOO-1139)", async () => {
    const editor = await insertPart("Plain Vigilant Editor");
    await sealUser(sql, keyring, fx.userId);
    // sealOnly keeps name_bidx on the stored plaintext, so only the stored name can find the row.
    await sealOnly("parts", "name", editor, `${DECOY} Vigilant Editor`);
    modelAnswers(`${DECOY} Vigilant Editor`, null);

    await analyzeStage.run(ctx());

    expect(await partNames()).toEqual(["Plain Vigilant Editor"]);
    const links = await sql<{ part_id: string; name: string }[]>`
      select part_id, name from public.entry_parts where entry_id = ${entryId}
    `;
    expect(links).toEqual([{ part_id: editor, name: "Plain Vigilant Editor" }]);
    expect((await plaintextNames()).join("\n")).not.toContain(DECOY);
  });

  it("reconciles a no-label echo of an opened alias under the part's stored name (GOO-1139)", async () => {
    const critic = await insertPart("Plain Critic", ["Plain Old Critic"]);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name_aliases", critic, JSON.stringify([`${DECOY} Old Critic`]));
    modelAnswers(`${DECOY} Old Critic`, null);

    await analyzeStage.run(ctx());

    expect(await partNames()).toEqual(["Plain Critic"]);
    const links = await sql<{ part_id: string; name: string }[]>`
      select part_id, name from public.entry_parts where entry_id = ${entryId}
    `;
    expect(links).toEqual([{ part_id: critic, name: "Plain Critic" }]);
    expect((await plaintextNames()).join("\n")).not.toContain(DECOY);
  });

  it("writes no part for a no-label echo of a person's opened name (GOO-1139)", async () => {
    // The persons roster is in the prompt too; a person's opened name names no part.
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, frequency)
      values (${fx.userId}, 'Plain Neighbor', 'plain neighbor', 'person', 1) returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("persons", "name", person!.id, `${DECOY} Neighbor`);
    modelAnswers(`${DECOY} Neighbor`, null);

    await analyzeStage.run(ctx());

    expect(await partNames()).toEqual([]);
    expect((await plaintextNames()).join("\n")).not.toContain(DECOY);
  });

  /**
   * Forty parts more frequent than any other, so loadExistingParts' top-40 roster holds "Plain
   * Critic" and these and nothing else: a part outside it reaches the model only through the
   * corrected parts block, and the label logic cannot find it by its roster names.
   */
  async function fillRoster(): Promise<string> {
    const critic = await insertPart("Plain Critic", [], 50);
    for (let i = 0; i < 39; i++) await insertPart(`Plain Filler ${i}`, [], 20);
    return critic;
  }

  /** The entry's links: which part and under which plaintext name. */
  const links = async () =>
    sql<{ part_id: string; name: string }[]>`select part_id, name from public.entry_parts where entry_id = ${entryId}`;

  it("maps a label naming another part's opened alias, outside the top-40 roster, to its stored name (GOO-1139)", async () => {
    await fillRoster();
    const mender = await insertPart("Plain Mender", ["Plain Old Mender"]);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name_aliases", mender, JSON.stringify([`${DECOY} Mender`]));
    // The model folds the mention into the critic and puts the mender's opened alias in userLabel.
    modelAnswers("Plain Critic", `${DECOY} Mender`);

    await analyzeStage.run(ctx());

    expect((await plaintextNames()).join("\n")).not.toContain(DECOY);
    expect(await links()).toEqual([{ part_id: mender, name: "Plain Mender" }]);
    const prompts = await sql<{ text: string }[]>`
      select text from public.prompts where user_id = ${fx.userId} and type = 'disambiguate'
    `;
    expect(prompts.map((r) => r.text).join("\n")).not.toContain(DECOY);
  });

  it("writes no part for a label naming a person's opened name (GOO-1139)", async () => {
    await fillRoster();
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, frequency)
      values (${fx.userId}, 'Plain Neighbor', 'plain neighbor', 'person', 1) returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("persons", "name", person!.id, `${DECOY} Neighbor`);
    modelAnswers("Plain Critic", `${DECOY} Neighbor`);

    await analyzeStage.run(ctx());

    expect((await plaintextNames()).join("\n")).not.toContain(DECOY);
    expect(await links()).toEqual([]);
    expect((await partNames()).filter((n) => !n.startsWith("Plain Filler"))).toEqual(["Plain Critic"]);
  });

  it("keeps the label's own name when it echoes nothing (in sync)", async () => {
    await fillRoster();
    await insertPart("Plain Mender", ["Plain Old Mender"]);
    await sealUser(sql, keyring, fx.userId);
    modelAnswers("Plain Critic", "Plain Old Mender");

    await analyzeStage.run(ctx());

    // As before GOO-1139: a stored alias outside the roster is free, and the label names a new part.
    expect((await links()).map((l) => l.name)).toEqual(["The Plain Old Mender"]);
  });

  /** The model's answer, after `during` runs: a write landing while the model call is pending. */
  function modelAnswersAfter(during: () => Promise<unknown>, name: string, userLabel: string | null): void {
    vi.mocked(chat).mockImplementation(async () => {
      await during();
      return JSON.stringify({
        title: "A Long Evening",
        mood: { primary: "tense", score: 4 },
        themes: ["work"],
        summary: "You noticed a voice pushing you.",
        parts: [{ name, ...(userLabel === null ? {} : { userLabel }), roleCategory: "MANAGER", description: "pushes" }],
      });
    });
  }

  it.each([
    ["the echoed part itself", null],
    ["a third part, in the label", "Plain Critic"],
  ])("checks an echo against the prompt's names when %s is deleted while the model answers (GOO-1139)", async (_l, folded) => {
    if (folded !== null) await fillRoster();
    const mender = await insertPart("Plain Mender", ["Plain Old Mender"]);
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name_aliases", mender, JSON.stringify([`${DECOY} Mender`]));
    // delete_part's effect: the part is gone, and the content epoch the write fence reads is not advanced.
    const deleteMender = () => sql`delete from public.parts where id = ${mender} and user_id = ${fx.userId}`;
    if (folded === null) modelAnswersAfter(deleteMender, `${DECOY} Mender`, null);
    else modelAnswersAfter(deleteMender, folded, `${DECOY} Mender`);

    await analyzeStage.run(ctx());

    // Mapped through the snapshot to the deleted part's stored name, never the opened alias.
    expect((await plaintextNames()).join("\n")).not.toContain(DECOY);
    expect((await links()).map((l) => l.name)).toEqual(["Plain Mender"]);
  });
});
