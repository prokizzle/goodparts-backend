import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Only the model call and the process keyring are stubbed; every read and write runs against the
// real schema and guard. The stages read and seal through sharedKeyring(), so the test's stands in.
const k = vi.hoisted(() => ({ keyring: null as unknown }));
vi.mock("../../llm.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../llm.ts")>()),
  chat: vi.fn(),
}));
vi.mock("../../sealing/shared-keyring.ts", () => ({
  sharedKeyring: () => k.keyring,
  resetSharedKeyringForTests: () => {},
}));

import { CRISIS_SAFE_SUMMARY } from "../../crisisSignal.ts";
import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { resetSealedOnlyReportsForTests } from "../../sealing/sealed-only.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { withTaintScope } from "../../sealing/taint.ts";
import { analyzeStage } from "../../stages/analyze.ts";
import { detectPersonsStage } from "../../stages/detect-persons.ts";
import { suggestPromptsStage } from "../../stages/suggest-prompts.ts";
import type { StageContext } from "../../stages/types.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1155 (decision 031; Nick, 2026-10-19, option C): the model outputs GOO-1146's list left
 * out follow the same rule. A run whose prompt showed a value the stored plaintext does not hold
 * writes its answer sealed-only; an in-sync run writes plaintext as before; with no keys, nothing.
 *
 * The decoy: a sealed copy rewritten under `app.seal_only` to text its plaintext column does not
 * hold, so the prompt shows what the plaintext lacks. Synthetic names only.
 */

const DECOY = "sealed decoy";
/** A part name the roster shows, sealed under a name its plaintext does not hold. */
const DECOY_NAME = "Decoy Critic";

describeDb("model outputs outside GOO-1146's list are written sealed-only when tainted (GOO-1155)", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let prompts: { system: string; user: string }[];
  let reply: Record<string, unknown> | string;
  const sealingWas = process.env.CONTENT_SEALING_ENABLED;

  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const sealed = sealText(await keyring.currentKeys(fx.userId), { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  async function opened(table: SealedTableName, column: string, value: Uint8Array | null): Promise<string | null> {
    return value === null ? null : openText(await keyring.currentKeys(fx.userId), { table, column }, value);
  }

  async function seedEntry(status = "analyzing"): Promise<string> {
    const id = randomUUID();
    await sql`insert into public.entries (id, user_id, status, source, transcript)
              values (${id}, ${fx.userId}, ${status}, 'take', 'a take')`;
    fx.entryIds.push(id);
    return id;
  }

  /** A part on the roster, with a description the prompt shows. */
  async function seedPart(): Promise<string> {
    const partId = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency)
      values (${partId}, ${fx.userId}, 'Plain Critic', public.canonicalize_part_name('Plain Critic'), 'MANAGER',
              'Keeps watch.', 1)`;
    return partId;
  }

  const ctxFor = (entryId: string): StageContext => ({
    entryId,
    userId: fx.userId,
    transcript: "Synthetic entry: the critic kept telling me the draft was not good enough.",
    cleanedTranscript: null,
  });

  const analysisReply = (parts: Record<string, unknown>[] = []) => ({
    title: "A Long Evening",
    mood: { primary: "tense", score: 4 },
    themes: ["work"],
    summary: "You noticed a voice pushing you.",
    parts,
  });

  const runAnalyze = (entryId: string) => withTaintScope(() => analyzeStage.run(ctxFor(entryId)));

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    k.keyring = keyring;
    process.env.CONTENT_SEALING_ENABLED = "true";
    resetSealedOnlyReportsForTests();
    prompts = [];
    reply = analysisReply();
    vi.mocked(chat)
      .mockReset()
      .mockImplementation(async (opts: { system: string; user: string }) => {
        prompts.push({ system: opts.system, user: opts.user });
        return typeof reply === "string" ? reply : JSON.stringify(reply);
      });
  });

  afterEach(async () => {
    if (sealingWas === undefined) delete process.env.CONTENT_SEALING_ENABLED;
    else process.env.CONTENT_SEALING_ENABLED = sealingWas;
    vi.restoreAllMocks();
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  const shown = () => prompts.map((p) => `${p.system}\n${p.user}`).join("\n");

  // ---- analyze: entries.title, summary, themes, mood_primary ---------------------------------

  it("analyze writes the entry's title, summary, themes and mood in plaintext when in sync", async () => {
    await seedPart();
    const entryId = await seedEntry();
    await sealUser(sql, keyring, fx.userId);

    await runAnalyze(entryId);

    const [entry] = await sql`
      select title, summary, themes, mood_primary, mood_score, title_enc, summary_enc, themes_enc, mood_primary_enc
        from public.entries where id = ${entryId}`;
    expect(entry?.title).toBe("A Long Evening");
    expect(entry?.summary).toBe("You noticed a voice pushing you.");
    expect(entry?.themes).toEqual(["work"]);
    expect(entry?.mood_primary).toBe("tense");
    expect(Number(entry?.mood_score)).toBe(4);
    expect([entry?.title_enc, entry?.summary_enc, entry?.themes_enc, entry?.mood_primary_enc]).toEqual([null, null, null, null]);
  });

  it("analyze writes the entry's prose sealed-only when the prompt showed a sealed copy the plaintext lacks", async () => {
    const partId = await seedPart();
    const entryId = await seedEntry();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, DECOY_NAME);

    await runAnalyze(entryId);

    expect(shown()).toContain(DECOY_NAME);
    const [entry] = await sql`
      select title, summary, themes, mood_primary, mood_score, key_version,
             title_enc, summary_enc, themes_enc, mood_primary_enc
        from public.entries where id = ${entryId}`;
    expect([entry?.title, entry?.summary, entry?.themes, entry?.mood_primary]).toEqual([null, null, null, null]);
    expect(await opened("entries", "title", entry?.title_enc ?? null)).toBe("A Long Evening");
    expect(await opened("entries", "summary", entry?.summary_enc ?? null)).toBe("You noticed a voice pushing you.");
    expect(JSON.parse((await opened("entries", "themes", entry?.themes_enc ?? null)) ?? "null")).toEqual(["work"]);
    expect(await opened("entries", "mood_primary", entry?.mood_primary_enc ?? null)).toBe("tense");
    // The score is a number on a fixed scale, not prose: it stays plaintext, as forecast's confidence.
    expect(Number(entry?.mood_score)).toBe(4);
    expect(entry?.key_version).toBe(1);
  });

  it("analyze writes none of the entry's prose when tainted and the keys to seal cannot be had", async () => {
    const partId = await seedPart();
    const entryId = await seedEntry();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, DECOY_NAME);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The prompt's reads open first; only the write's key load fails.
    const real = keyring.currentKeys.bind(keyring);
    let calls = 0;
    vi.spyOn(keyring, "currentKeys").mockImplementation(async (...args) => {
      calls += 1;
      if (prompts.length > 0) throw new Error("kms down");
      return real(...args);
    });

    await runAnalyze(entryId);

    expect(calls).toBeGreaterThan(0);
    const [entry] = await sql`
      select title, summary, themes, mood_primary, title_enc, summary_enc from public.entries where id = ${entryId}`;
    expect([entry?.title, entry?.summary, entry?.mood_primary, entry?.title_enc, entry?.summary_enc]).toEqual([
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(entry?.themes).toEqual([]);
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tainted_withheld:analyze_entry");
  });

  // ---- analyze: a crisis rerun's safe summary is no model output --------------------------------

  const crisisCtx = (entryId: string): StageContext => ({
    ...ctxFor(entryId),
    transcript: "Synthetic entry: I want to die, and the critic will not stop.",
  });

  /** A prior run's summary, in plaintext or sealed-only, on an entry a tainted crisis rerun reads. */
  async function seedPriorSummary(sealedOnly: boolean): Promise<string> {
    const partId = await seedPart();
    const entryId = await seedEntry();
    await sql`update public.entries set summary = 'An old, ordinary reading.' where id = ${entryId}`;
    await sealUser(sql, keyring, fx.userId);
    if (sealedOnly) {
      const sealed = sealText(await keyring.currentKeys(fx.userId), { table: "entries", column: "summary" }, "An old sealed reading.");
      await sql`update public.entries set summary = null, summary_enc = ${sealed} where id = ${entryId}`;
    }
    await sealOnly("parts", "name", partId, DECOY_NAME);
    return entryId;
  }

  it("a tainted crisis rerun with the keys down still writes the safe summary, in plaintext, and no stale copy", async () => {
    const entryId = await seedPriorSummary(false);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const real = keyring.currentKeys.bind(keyring);
    vi.spyOn(keyring, "currentKeys").mockImplementation(async (...args) => {
      if (prompts.length > 0) throw new Error("kms down");
      return real(...args);
    });

    await withTaintScope(() => analyzeStage.run(crisisCtx(entryId)));

    const [entry] = await sql`select summary, summary_enc from public.entries where id = ${entryId}`;
    expect(entry).toEqual({ summary: CRISIS_SAFE_SUMMARY, summary_enc: null });
  });

  it("a tainted crisis rerun replaces a sealed-only summary with the safe one in plaintext", async () => {
    const entryId = await seedPriorSummary(true);

    await withTaintScope(() => analyzeStage.run(crisisCtx(entryId)));

    const [entry] = await sql`select summary, summary_enc, title, title_enc from public.entries where id = ${entryId}`;
    expect([entry?.summary, entry?.summary_enc]).toEqual([CRISIS_SAFE_SUMMARY, null]);
    // The title is still the model's, and still sealed-only.
    expect(entry?.title).toBeNull();
    expect(await opened("entries", "title", entry?.title_enc ?? null)).toBe("A Long Evening");
  });

  // ---- analyze: parts.description and entry_parts.quote through reconcile_part_v2 -----------

  /** The roster's critic, which the model describes, and an editor beside it to carry the decoy. */
  async function seedCriticAndEditor(): Promise<{ critic: string; editor: string }> {
    const critic = await seedPart();
    const editor = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
      values (${editor}, ${fx.userId}, 'Plain Editor', public.canonicalize_part_name('Plain Editor'), 'MANAGER', 1)`;
    return { critic, editor };
  }

  const describesCritic = () => {
    reply = analysisReply([
      { name: "Plain Critic", roleCategory: "MANAGER", description: "Pushes for a better draft.", quote: "not good enough" },
    ]);
  };

  const criticQuote = async (entryId: string, critic: string) =>
    (await sql`select quote, quote_enc from public.entry_parts where entry_id = ${entryId} and part_id = ${critic}`)[0];

  it("analyze writes a part's description and quote in plaintext when in sync", async () => {
    const { critic } = await seedCriticAndEditor();
    const entryId = await seedEntry();
    await sealUser(sql, keyring, fx.userId);
    describesCritic();

    await runAnalyze(entryId);

    const [part] = await sql`select description, description_enc from public.parts where id = ${critic}`;
    expect(part?.description).toBe("Pushes for a better draft.");
    // The in-sync write seals nothing by itself; the sealer seals it later, as before.
    expect(part?.description_enc === null || (await opened("parts", "description", part.description_enc)) === "Pushes for a better draft.").toBe(true);
    expect((await criticQuote(entryId, critic))?.quote).toBe("not good enough");
  });

  it("analyze writes a part's description and quote sealed-only when the prompt showed a sealed copy the plaintext lacks", async () => {
    const { critic, editor } = await seedCriticAndEditor();
    const entryId = await seedEntry();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", editor, "Decoy Editor");
    describesCritic();

    await runAnalyze(entryId);

    expect(shown()).toContain("Decoy Editor");
    const [part] = await sql`select description, description_enc, key_version from public.parts where id = ${critic}`;
    expect(part?.description).toBeNull();
    expect(await opened("parts", "description", part?.description_enc ?? null)).toBe("Pushes for a better draft.");
    expect(part?.key_version).toBe(1);
    const mention = await criticQuote(entryId, critic);
    expect(mention?.quote).toBeNull();
    expect(await opened("entry_parts", "quote", mention?.quote_enc ?? null)).toBe("not good enough");
  });

  it("analyze keeps a part's description as it stands when tainted and the keys cannot be had", async () => {
    const { critic, editor } = await seedCriticAndEditor();
    const entryId = await seedEntry();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", editor, "Decoy Editor");
    describesCritic();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const real = keyring.currentKeys.bind(keyring);
    vi.spyOn(keyring, "currentKeys").mockImplementation(async (...args) => {
      if (prompts.length > 0) throw new Error("kms down");
      return real(...args);
    });

    // The part write needs the owner's keys before the lock (name-keys.ts): without them the stage
    // fails, to be retried, and writes no part at all. The entry's prose was withheld before it.
    await expect(runAnalyze(entryId)).rejects.toMatchObject({ name: "SealingKeysUnavailableError" });

    vi.mocked(keyring.currentKeys).mockRestore();
    const [part] = await sql`select description, description_enc from public.parts where id = ${critic}`;
    expect(part?.description).toBe("Keeps watch.");
    expect(await opened("parts", "description", part?.description_enc ?? null)).toBe("Keeps watch.");
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tainted_withheld:analyze_entry");
  });

  // ---- detect-persons: entry_persons.context sealed-only, persons.relationship withheld -------

  /** Sam, who has no relationship yet, and Ada beside him, whose name can carry the decoy. */
  async function seedSamAndAda(): Promise<{ sam: string; ada: string; entryId: string }> {
    const sam = randomUUID();
    const ada = randomUUID();
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, kind, frequency)
      values (${sam}, ${fx.userId}, 'Plain Sam', public.canonicalize_part_name('Plain Sam'), 'person', 1),
             (${ada}, ${fx.userId}, 'Plain Ada', public.canonicalize_part_name('Plain Ada'), 'person', 1)`;
    return { sam, ada, entryId: await seedEntry() };
  }

  const mentionsSam = () => {
    reply = {
      persons: [
        {
          name: "Plain Sam",
          kind: "person",
          kindConfidence: 0.9,
          relationship: "coworker",
          relationshipConfidence: 0.9,
          valence: 0.2,
          context: "Talked about the draft at lunch.",
          triggeredParts: [],
        },
      ],
    };
  };

  const samMention = async (entryId: string) =>
    (await sql`
      select ep.context, ep.context_enc, ep.key_version, p.relationship, p.relationship_enc
        from public.entry_persons ep join public.persons p on p.id = ep.person_id
       where ep.entry_id = ${entryId} and p.name = 'Plain Sam'`)[0];

  for (const mode of ["shadow", "apply"] as const) {
    it(`detect-persons (${mode}) writes the context and fills the relationship in plaintext when in sync`, async () => {
      vi.stubEnv("PERSON_RECONCILE_MODE", mode);
      const { entryId } = await seedSamAndAda();
      await sealUser(sql, keyring, fx.userId);
      mentionsSam();

      await withTaintScope(() => detectPersonsStage.run({ ...ctxFor(entryId), analysis: analysisReply() as never }));

      const row = await samMention(entryId);
      expect(row?.context).toBe("Talked about the draft at lunch.");
      expect(row?.relationship).toBe("coworker");
      vi.unstubAllEnvs();
    });

    it(`detect-persons (${mode}) writes the context sealed-only and withholds the relationship when tainted`, async () => {
      vi.stubEnv("PERSON_RECONCILE_MODE", mode);
      const { ada, entryId } = await seedSamAndAda();
      await sealUser(sql, keyring, fx.userId);
      await sealOnly("persons", "name", ada, "Decoy Ada");
      mentionsSam();

      await withTaintScope(() => detectPersonsStage.run({ ...ctxFor(entryId), analysis: analysisReply() as never }));

      expect(shown()).toContain("Decoy Ada");
      const row = await samMention(entryId);
      expect(row?.context).toBeNull();
      expect(await opened("entry_persons", "context", row?.context_enc ?? null)).toBe("Talked about the draft at lunch.");
      expect(row?.key_version).toBe(1);
      // Withheld: Sam keeps no relationship, in either copy, until an untainted run fills it.
      expect(row?.relationship).toBeNull();
      expect(row?.relationship_enc).toBeNull();
      vi.unstubAllEnvs();
    });
  }

  // ---- suggest-prompts: prompts.text withheld (Nick, 2026-10-20, D1) ------------------------

  const asksAboutCritic = () => {
    reply = { prompts: [{ ref: "p0", text: "What is the critic protecting you from?" }] };
  };

  const openSuggestions = async () =>
    (await sql<{ text: string }[]>`
      select text from public.prompts
       where user_id = ${fx.userId} and status = 'open' and type in ('enrich', 'gap_fill')`).map((r) => r.text);

  it("suggest-prompts writes the model's questions in plaintext when in sync", async () => {
    await seedPart();
    const entryId = await seedEntry();
    await sealUser(sql, keyring, fx.userId);
    asksAboutCritic();

    await withTaintScope(() => suggestPromptsStage.run(ctxFor(entryId)));

    expect(await openSuggestions()).toEqual(["What is the critic protecting you from?"]);
  });

  it("suggest-prompts writes none of the model's questions when the prompt showed a sealed copy the plaintext lacks", async () => {
    const partId = await seedPart();
    const entryId = await seedEntry();
    await sql`
      insert into public.prompts (user_id, type, text, target_kind, target_id, priority)
      values (${fx.userId}, 'gap_fill', 'An earlier question.', 'part', ${partId}, 3)`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, DECOY_NAME);
    asksAboutCritic();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await withTaintScope(() => suggestPromptsStage.run(ctxFor(entryId)));

    // Withheld, not replaced: the open set stays as it stood, and the model is not asked.
    expect(await openSuggestions()).toEqual(["An earlier question."]);
    expect(prompts).toHaveLength(0);
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tainted_withheld:suggest_prompts");
  });
});
