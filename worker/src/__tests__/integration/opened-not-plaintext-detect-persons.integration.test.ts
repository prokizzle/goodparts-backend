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
import { detectPersonsStage } from "../../stages/detect-persons.ts";
import type { StageContext } from "../../stages/types.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1139: detect-persons checks the model's names against what its prompt showed, even when
 * the row it was shown is deleted while the model answers. delete_part and delete_person take the
 * account lock but do not advance the content epoch, so the write fence lets the write through;
 * the prompt snapshot, read before the model call, still holds the row.
 *
 * A value's `_enc` is rewritten under `app.seal_only` to a decoy its plaintext does not hold, as
 * in the sealed-reads-9b suites. Synthetic names only.
 */

const DECOY = "Decoyed";

describeDb("opened values never reach a plaintext column: detect-persons", () => {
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

  const ctx = (): StageContext => ({
    entryId,
    userId: fx.userId,
    transcript: "Synthetic entry about a visit.",
    cleanedTranscript: null,
  });

  /** The model names `name` after `during` runs: a delete landing while the call is pending. */
  function modelNamesAfter(during: () => Promise<unknown>, name: string): void {
    vi.mocked(chat).mockImplementation(async () => {
      await during();
      return JSON.stringify({ persons: [{ name, kind: "person", context: "synthetic context" }] });
    });
  }

  /** Every plaintext person name of the account. */
  const plaintextNames = async () =>
    (
      await sql<{ name: string }[]>`
        select name from public.persons where user_id = ${fx.userId}
        union all select unnest(name_aliases) from public.persons where user_id = ${fx.userId}
        union all select name from public.entry_persons where user_id = ${fx.userId}
      `
    ).map((r) => r.name);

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

  it("writes a triggered part that echoes a part's opened name as the part's stored name (GOO-1146)", async () => {
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${fx.userId}, 'Plain Judge', public.canonicalize_part_name('Plain Judge'), 'MANAGER') returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", part!.id, `${DECOY} Judge`);
    vi.mocked(chat).mockResolvedValue(
      JSON.stringify({
        persons: [
          { name: "Tobias", kind: "person", context: "synthetic context", triggeredParts: [`${DECOY} Judge`, "Fresh Voice"] },
        ],
      }),
    );

    await detectPersonsStage.run(ctx());

    const rows = await sql<{ triggered_parts: string[] }[]>`
      select triggered_parts from public.entry_persons where user_id = ${fx.userId}
    `;
    expect(rows.map((r) => r.triggered_parts)).toEqual([["Plain Judge", "Fresh Voice"]]);
  });

  it("writes nothing for a part's opened alias when the part is deleted while the model answers", async () => {
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category)
      values (${fx.userId}, 'Quiet Judge', 'quiet judge', 'MANAGER') returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name_aliases", part!.id, JSON.stringify([`${DECOY} Voice`]));
    modelNamesAfter(() => sql`delete from public.parts where id = ${part!.id}`, `${DECOY} Voice`);

    await detectPersonsStage.run(ctx());

    // The mention names no person, and its text is opened: no person, no mention.
    expect(await plaintextNames()).toEqual([]);
  });

  it("maps a person's opened name to its stored name when the person is deleted while the model answers", async () => {
    const [person] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, frequency)
      values (${fx.userId}, 'Plain Neighbor', 'plain neighbor', 'person', 2) returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("persons", "name", person!.id, `${DECOY} Neighbor`);
    modelNamesAfter(() => sql`delete from public.persons where id = ${person!.id}`, `${DECOY} Neighbor`);

    await detectPersonsStage.run(ctx());

    expect((await plaintextNames()).join("\n")).not.toContain(DECOY);
    expect(await plaintextNames()).toContain("Plain Neighbor");
  });

  it("checks an echo of a DETECTED PARTS name whose part is deleted between analyze and detect-persons", async () => {
    // Stored "Plain Judge"; its sealed name opens to the decoy. name_bidx stays on the stored name.
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency)
      values (${fx.userId}, 'Plain Judge', public.canonicalize_part_name('Plain Judge'), 'MANAGER', 1) returning id
    `;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", part!.id, `${DECOY} Judge`);
    vi.mocked(chat)
      // analyze: the model names the part by the opened name it was shown.
      .mockResolvedValueOnce(
        JSON.stringify({
          title: "A Visit",
          mood: { primary: "tense", score: 4 },
          themes: ["family"],
          summary: "A visit.",
          parts: [{ name: `${DECOY} Judge`, roleCategory: "MANAGER", description: "judges" }],
        }),
      )
      // detect-persons: the DETECTED PARTS name comes back as a person the entry spells out.
      .mockResolvedValueOnce(
        JSON.stringify({
          persons: [
            { name: `${DECOY} Judge`, kind: "person", relationship: "coworker", relationshipConfidence: 0.9 },
          ],
        }),
      );
    const run = ctx();

    await analyzeStage.run(run);
    // analyze leaves the opened name for detect-persons' DETECTED PARTS line.
    expect(run.analysis?.parts.map((p) => p.name)).toEqual([`${DECOY} Judge`]);
    // delete_part between the stages: the content epoch is not advanced.
    await sql`delete from public.parts where id = ${part!.id}`;
    await detectPersonsStage.run(run);

    expect(vi.mocked(chat).mock.calls[1]![0].user).toContain(`DETECTED PARTS: ${DECOY} Judge`);
    // A part's opened name, explained only by analyze's snapshot: no person, no mention.
    expect(await plaintextNames()).toEqual([]);
  });
});
