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

import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { chat } from "../../llm.ts";
import type { SealedTableName } from "../../sealing/columns.ts";
import { ProseWriteWithheldError, resetSealedOnlyReportsForTests } from "../../sealing/sealed-only.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { analyzeStage } from "../../stages/analyze.ts";
import { cleanupStage } from "../../stages/cleanup.ts";
import { forecastStage } from "../../stages/forecast.ts";
import { mapRelationshipsStage } from "../../stages/map-relationships.ts";
import { loadRederiveParts, rederivePartProfile } from "../../stages/rederive-part-profile.ts";
import { isTainted, withTaintScope } from "../../sealing/taint.ts";
import { reflectEntryStage } from "../../stages/reflect-entry.ts";
import { loadEntryParts, summarizeOnePart, summarizePartsStage } from "../../stages/summarize-parts.ts";
import { loadEntryPersons, summarizePersons, summarizePersonsStage } from "../../stages/summarize-persons.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1146 PR-B2 (decision 031; Nick, 2026-10-19, option C): a model answer whose prompt showed a
 * value the stored plaintext does not hold is written sealed-only, the plaintext column null and
 * its `_enc` sealed under the owner's keys, in one statement. On rows whose sealed copies open to
 * their plaintext the answer is written in plaintext, as before. When the keys cannot be had,
 * nothing is written.
 *
 * The decoy: a sealed copy rewritten under `app.seal_only` to text its plaintext column does not
 * hold, so the prompt shows what the plaintext lacks. Synthetic names only.
 */

const DECOY = "sealed decoy";

describeDb("tainted model answers are written sealed-only (GOO-1146 B2)", () => {
  let fx: Fixture;
  let keyring: Keyring;
  let prompts: { system: string; user: string }[];
  let reply: Record<string, unknown> | string;
  const sealingWas = process.env.CONTENT_SEALING_ENABLED;

  async function sealOnly(table: SealedTableName, column: string, id: string, text: string): Promise<void> {
    const sealed = sealText(await keyring.currentKeys(fx.userId), { table, column }, text);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update ${sql(`public.${table}`)} set ${sql(`${column}_enc`)} = ${sealed} where id = ${id} and user_id = ${fx.userId}`;
    });
  }

  /**
   * Write one row's `column` the way a production sealed-only write leaves it (GOO-1146, GOO-1155):
   * the plaintext null and the sealed copy set. `text` given back with `inSync` puts both copies
   * back in agreement.
   */
  async function writeSealedOnly(table: SealedTableName, column: string, id: string, text: string, inSync = false): Promise<void> {
    const sealed = sealText(await keyring.currentKeys(fx.userId), { table, column }, text);
    // One statement setting both, as the sealed-only writes do; app.seal_only refuses a plaintext change.
    await sql`update ${sql(`public.${table}`)} set ${sql(column)} = ${inSync ? text : null}, ${sql(`${column}_enc`)} = ${sealed}
              where id = ${id} and user_id = ${fx.userId}`;
  }

  async function opened(table: SealedTableName, column: string, value: Uint8Array | null): Promise<string | null> {
    return value === null ? null : openText(await keyring.currentKeys(fx.userId), { table, column }, value);
  }

  async function seedEntry(): Promise<string> {
    const id = randomUUID();
    await sql`insert into public.entries (id, user_id, status, source, transcript)
              values (${id}, ${fx.userId}, 'enriched', 'take', 'a take')`;
    fx.entryIds.push(id);
    return id;
  }

  /** A part with a description, and one entry naming it with a quote. */
  async function seedPart(): Promise<{ partId: string; entryId: string }> {
    const partId = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency)
      values (${partId}, ${fx.userId}, 'Plain Critic', public.canonicalize_part_name('Plain Critic'), 'MANAGER',
              'Keeps watch.', 1)`;
    const entryId = await seedEntry();
    await sql`
      insert into public.entry_parts (entry_id, part_id, user_id, name, role_category, quote, sentiment)
      values (${entryId}, ${partId}, ${fx.userId}, 'Plain Critic', 'MANAGER', 'plain quote', 0.2)`;
    return { partId, entryId };
  }

  /** A person with a relationship, and one entry mentioning them with context. */
  async function seedPerson(): Promise<{ personId: string; entryId: string }> {
    const personId = randomUUID();
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, kind, relationship, frequency)
      values (${personId}, ${fx.userId}, 'Plain Sam', public.canonicalize_part_name('Plain Sam'), 'person', 'plain friend', 1)`;
    const entryId = await seedEntry();
    await sql`
      insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
      values (${entryId}, ${personId}, ${fx.userId}, 'Plain Sam', 'plain context', array['Plain Critic'])`;
    return { personId, entryId };
  }

  const ctxFor = (entryId: string) => ({ entryId, userId: fx.userId, transcript: "a take", cleanedTranscript: null });

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    k.keyring = keyring;
    process.env.CONTENT_SEALING_ENABLED = "true";
    resetSealedOnlyReportsForTests();
    prompts = [];
    reply = { summary: "A warm summary." };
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
    await sql`delete from public.llm_calls where user_id = ${fx.userId}`;
    await teardown(fx);
  });

  // ---- summarize-parts: parts.summary -------------------------------------------------------

  it("summarize-parts writes plaintext when every sealed copy opens to its plaintext", async () => {
    const { partId, entryId } = await seedPart();
    await sealUser(sql, keyring, fx.userId);

    await summarizePartsStage.run(ctxFor(entryId));

    const [part] = await sql`select summary, summary_enc from public.parts where id = ${partId}`;
    expect(part?.summary).toBe("A warm summary.");
    expect(part?.summary_enc).toBeNull();
  });

  it("summarize-parts writes sealed-only when the prompt showed a sealed copy the plaintext lacks", async () => {
    const { partId, entryId } = await seedPart();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "description", partId, DECOY);

    await summarizePartsStage.run(ctxFor(entryId));

    expect(prompts.map((p) => p.user).join("\n")).toContain(DECOY);
    const [part] = await sql`select summary, summary_enc, key_version from public.parts where id = ${partId}`;
    expect(part?.summary).toBeNull();
    expect(await opened("parts", "summary", part?.summary_enc ?? null)).toBe("A warm summary.");
    expect(part?.key_version).toBe(1);
  });

  it("summarize-parts writes nothing when the prompt was tainted and the keys to seal cannot be had", async () => {
    const { partId, entryId } = await seedPart();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "description", partId, DECOY);
    vi.spyOn(keyring, "currentKeys").mockRejectedValue(new Error("kms down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await summarizePartsStage.run(ctxFor(entryId));

    const [part] = await sql`select summary, summary_enc from public.parts where id = ${partId}`;
    expect(part?.summary).toBeNull();
    expect(part?.summary_enc).toBeNull();
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tainted_withheld:summarize_parts");
    warn.mockRestore();
  });

  // ---- summarize-persons: persons.summary ---------------------------------------------------

  it("summarize-persons writes plaintext when every sealed copy opens to its plaintext", async () => {
    const { personId, entryId } = await seedPerson();
    await sealUser(sql, keyring, fx.userId);

    await summarizePersonsStage.run(ctxFor(entryId));

    const [person] = await sql`select summary, summary_enc from public.persons where id = ${personId}`;
    expect(person?.summary).toBe("A warm summary.");
    expect(person?.summary_enc).toBeNull();
  });

  it("summarize-persons writes sealed-only when the prompt showed a sealed copy the plaintext lacks", async () => {
    const { personId, entryId } = await seedPerson();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("persons", "relationship", personId, DECOY);

    await summarizePersonsStage.run(ctxFor(entryId));

    expect(prompts.map((p) => p.user).join("\n")).toContain(DECOY);
    const [person] = await sql`select summary, summary_enc, key_version from public.persons where id = ${personId}`;
    expect(person?.summary).toBeNull();
    expect(await opened("persons", "summary", person?.summary_enc ?? null)).toBe("A warm summary.");
  });

  // ---- map-relationships: part_relationships.evidence ---------------------------------------

  /** Two parts and an entry whose analysis names both; the reply relates them. */
  async function seedPair(): Promise<{ critic: string; entryId: string }> {
    const { partId: critic, entryId } = await seedPart();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, frequency)
      values (${randomUUID()}, ${fx.userId}, 'Plain Exile', public.canonicalize_part_name('Plain Exile'), 'EXILE', 1)`;
    reply = {
      relationships: [{ sourceName: "Plain Critic", targetName: "Plain Exile", type: "protective", strength: 0.6, evidence: "seen together" }],
    };
    return { critic, entryId };
  }

  const mappingCtx = (entryId: string) => ({
    ...ctxFor(entryId),
    analysis: {
      title: null, mood: { primary: "calm", score: null }, themes: [], summary: "",
      parts: [
        { name: "Plain Critic", roleCategory: "MANAGER" as const, stance: null },
        { name: "Plain Exile", roleCategory: "EXILE" as const, stance: null },
      ],
    },
  });

  it("map-relationships writes the evidence in plaintext when every sealed copy opens to its plaintext", async () => {
    const { entryId } = await seedPair();
    await sealUser(sql, keyring, fx.userId);

    await mapRelationshipsStage.run(mappingCtx(entryId));

    const [edge] = await sql`select evidence, evidence_enc from public.part_relationships where user_id = ${fx.userId}`;
    expect(edge?.evidence).toBe("seen together");
    expect(edge?.evidence_enc).toBeNull();
  });

  it("map-relationships writes the evidence sealed-only when a read showed a sealed copy the plaintext lacks", async () => {
    const { critic, entryId } = await seedPair();
    await sealUser(sql, keyring, fx.userId);
    // The shape a production sealed-only write leaves (GOO-1130: the roster reads such a row).
    await writeSealedOnly("parts", "description", critic, DECOY);

    await mapRelationshipsStage.run(mappingCtx(entryId));

    const [edge] = await sql`select type, evidence, evidence_enc, key_version from public.part_relationships where user_id = ${fx.userId}`;
    expect(edge?.type).toBe("protective");
    expect(edge?.evidence).toBeNull();
    expect(await opened("part_relationships", "evidence", edge?.evidence_enc ?? null)).toBe("seen together");
    expect(edge?.key_version).toBe(1);

    // A second tainted run updates the edge in place, still sealed-only.
    reply = {
      relationships: [{ sourceName: "Plain Critic", targetName: "Plain Exile", type: "supportive", strength: 0.4, evidence: "seen again" }],
    };
    await mapRelationshipsStage.run(mappingCtx(entryId));
    const [again] = await sql`select type, evidence, evidence_enc from public.part_relationships where user_id = ${fx.userId}`;
    expect(again?.type).toBe("supportive");
    expect(again?.evidence).toBeNull();
    expect(await opened("part_relationships", "evidence", again?.evidence_enc ?? null)).toBe("seen again");

    // An untainted run with no evidence clears the sealed-only copy too, never leaving it stale.
    await writeSealedOnly("parts", "description", critic, "Keeps watch.", true);
    reply = { relationships: [{ sourceName: "Plain Critic", targetName: "Plain Exile", type: "supportive", strength: 0.3 }] };
    await mapRelationshipsStage.run(mappingCtx(entryId));
    const [cleared] = await sql`select evidence, evidence_enc from public.part_relationships where user_id = ${fx.userId}`;
    expect(cleared?.evidence).toBeNull();
    expect(cleared?.evidence_enc).toBeNull();
  });

  // ---- cleanup: entries.cleaned_transcript --------------------------------------------------

  it("cleanup writes the cleaned transcript in plaintext when every sealed copy opens to its plaintext", async () => {
    const { entryId } = await seedPart();
    await sealUser(sql, keyring, fx.userId);
    reply = "A cleaned take.";

    await cleanupStage.run(ctxFor(entryId));

    const [entry] = await sql`select cleaned_transcript, cleaned_transcript_enc from public.entries where id = ${entryId}`;
    expect(entry?.cleaned_transcript).toBe("A cleaned take.");
    expect(entry?.cleaned_transcript_enc).toBeNull();
  });

  it("cleanup writes it sealed-only under the run's generation, as processEntry runs it", async () => {
    const { partId, entryId } = await seedPart();
    await sql`update public.parts set description_set_by = 'user' where id = ${partId}`;
    await sql`insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt)
              values (${entryId}, ${fx.userId}, 'cleaning', 'running', 3)`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, DECOY);
    reply = "A cleaned take.";

    await cleanupStage.run({ ...ctxFor(entryId), attempt: 3 });

    const [entry] = await sql`select cleaned_transcript, cleaned_transcript_enc from public.entries where id = ${entryId}`;
    expect(entry?.cleaned_transcript).toBeNull();
    expect(await opened("entries", "cleaned_transcript", entry?.cleaned_transcript_enc ?? null)).toBe("A cleaned take.");
  });

  it("cleanup writes it sealed-only when the prompt showed a sealed copy the plaintext lacks", async () => {
    const { partId, entryId } = await seedPart();
    await sql`update public.parts set description_set_by = 'user' where id = ${partId}`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "name", partId, DECOY);
    reply = "A cleaned take.";

    await cleanupStage.run(ctxFor(entryId));

    expect(prompts.map((p) => p.system).join("\n")).toContain(DECOY);
    const [entry] = await sql`select transcript, cleaned_transcript, cleaned_transcript_enc, key_version from public.entries where id = ${entryId}`;
    expect(entry?.transcript).toBe("a take");
    expect(entry?.cleaned_transcript).toBeNull();
    expect(await opened("entries", "cleaned_transcript", entry?.cleaned_transcript_enc ?? null)).toBe("A cleaned take.");
    expect(entry?.key_version).toBe(1);
  });

  // ---- reflect-entry: entries.reflection ----------------------------------------------------

  const DEEPER = "At dinner I kept making jokes. I want to go deeper into that lonely feeling.";
  const REFLECTION = "It sounds like the Joker keeps things light for you. What is it doing for you there?";

  /** An entry naming a protector, as reflect-entry.integration.test.ts seeds it. */
  async function seedReflectable(): Promise<{ partId: string; entryId: string }> {
    const entryId = randomUUID();
    await sql`insert into public.entries (id, user_id, status, transcript, summary, themes)
              values (${entryId}, ${fx.userId}, 'enriched', ${DEEPER}, 'neutral summary', ${sql.array<string[]>([])})`;
    fx.entryIds.push(entryId);
    const partId = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency)
      values (${partId}, ${fx.userId}, 'The Joker', 'the_joker', 'PROTECTOR', 'The Joker description', 1)`;
    await sql`
      insert into public.entry_parts (entry_id, part_id, user_id, name, role_category, quote, stance)
      values (${entryId}, ${partId}, ${fx.userId}, 'The Joker', 'PROTECTOR', 'The Joker quote', 'observing')`;
    reply = { reflection: REFLECTION };
    return { partId, entryId };
  }

  const reflectCtx = (entryId: string) => ({ entryId, userId: fx.userId, transcript: DEEPER, cleanedTranscript: DEEPER });

  it("reflect-entry writes the reflection in plaintext when every sealed copy opens to its plaintext", async () => {
    const { entryId } = await seedReflectable();
    await sealUser(sql, keyring, fx.userId);

    await reflectEntryStage.run(reflectCtx(entryId));

    const [entry] = await sql`select reflection, reflection_enc from public.entries where id = ${entryId}`;
    expect(entry?.reflection).toBe(REFLECTION);
    expect(entry?.reflection_enc).toBeNull();
  });

  it("reflect-entry writes it sealed-only when the prompt showed a sealed copy the plaintext lacks", async () => {
    const { partId, entryId } = await seedReflectable();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "description", partId, DECOY);

    await reflectEntryStage.run(reflectCtx(entryId));

    expect(prompts.map((p) => p.user).join("\n")).toContain(DECOY);
    const [entry] = await sql`select reflection, reflection_enc from public.entries where id = ${entryId}`;
    expect(entry?.reflection).toBeNull();
    expect(await opened("entries", "reflection", entry?.reflection_enc ?? null)).toBe(REFLECTION);
  });

  it("reflect-entry clears a sealed-only reflection too, both copies (a crisis rerun)", async () => {
    const { partId, entryId } = await seedReflectable();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "description", partId, DECOY);
    await reflectEntryStage.run(reflectCtx(entryId));
    const [written] = await sql`select reflection_enc from public.entries where id = ${entryId}`;
    expect(written?.reflection_enc).not.toBeNull();

    const crisis = "I want to end my life.";
    await reflectEntryStage.run({ entryId, userId: fx.userId, transcript: crisis, cleanedTranscript: crisis });

    const [entry] = await sql`select reflection, reflection_enc from public.entries where id = ${entryId}`;
    expect(entry?.reflection).toBeNull();
    expect(entry?.reflection_enc).toBeNull();
  });

  it("reflect-entry still clears a reflection in plaintext: a null shows nothing", async () => {
    const { partId, entryId } = await seedReflectable();
    await sql`update public.entries set reflection = 'an earlier reflection' where id = ${entryId}`;
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "description", partId, DECOY);
    reply = { reflection: null };

    await reflectEntryStage.run(reflectCtx(entryId));

    const [entry] = await sql`select reflection, reflection_enc from public.entries where id = ${entryId}`;
    expect(entry?.reflection).toBeNull();
    expect(entry?.reflection_enc).toBeNull();
  });

  // ---- forecast: forecasts ------------------------------------------------------------------

  /** Six enriched takes with mood and themes; returns one to decoy and one to run for. */
  async function seedTakes(): Promise<string[]> {
    const ids: string[] = [];
    for (const [i, score] of [6, 7, 5.5, 8, 4, 6].entries()) {
      const id = randomUUID();
      await sql`
        insert into public.entries (id, user_id, status, source, transcript, mood_primary, mood_score, themes, created_at)
        values (${id}, ${fx.userId}, 'enriched', 'take', 'a take', 'calm', ${score}, array['rest', 'work'],
                now() - make_interval(days => ${i}))`;
      fx.entryIds.push(id);
      ids.push(id);
    }
    reply = { moodTrajectory: "improving", predictedMood: 0.4, riskFactors: ["late nights"], protectiveFactors: ["walks"], confidence: 0.7 };
    return ids;
  }

  it("forecast writes in plaintext on in-sync rows: numbers and lists open equal to what postgres.js returns", async () => {
    const ids = await seedTakes();
    await sealUser(sql, keyring, fx.userId);

    await forecastStage.run(ctxFor(ids[0]!));

    const [f] = await sql`select risk_factors, protective_factors, mood_trajectory, risk_factors_enc from public.forecasts where user_id = ${fx.userId}`;
    expect(f?.risk_factors).toEqual(["late nights"]);
    expect(f?.protective_factors).toEqual(["walks"]);
    expect(f?.mood_trajectory).toBe("improving");
    expect(f?.risk_factors_enc).toBeNull();
  });

  it("forecast writes its model fields sealed-only when the prompt showed a sealed copy the plaintext lacks", async () => {
    const ids = await seedTakes();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("entries", "themes", ids[2]!, JSON.stringify([DECOY]));

    await forecastStage.run(ctxFor(ids[0]!));

    expect(prompts.map((p) => p.user).join("\n")).toContain(DECOY);
    const [f] = await sql`
      select mood_trajectory, predicted_mood, risk_factors, protective_factors, confidence, based_on_entries,
             mood_trajectory_enc, risk_factors_enc, protective_factors_enc, predicted_mood_enc, key_version
        from public.forecasts where user_id = ${fx.userId}`;
    expect([f?.mood_trajectory, f?.predicted_mood, f?.risk_factors, f?.protective_factors]).toEqual([null, null, null, null]);
    expect(await opened("forecasts", "mood_trajectory", f?.mood_trajectory_enc ?? null)).toBe("improving");
    expect(JSON.parse((await opened("forecasts", "risk_factors", f?.risk_factors_enc ?? null))!)).toEqual(["late nights"]);
    expect(JSON.parse((await opened("forecasts", "protective_factors", f?.protective_factors_enc ?? null))!)).toEqual(["walks"]);
    expect(JSON.parse((await opened("forecasts", "predicted_mood", f?.predicted_mood_enc ?? null))!)).toBe(0.4);
    expect(Number(f?.confidence)).toBe(0.7);
    expect(f?.based_on_entries).toBe(6);
    expect(f?.key_version).toBe(1);
  });

  // ---- rederive-part-profile: parts.description, triggers, beliefs (B2b) --------------------

  async function seedRederivable(): Promise<string> {
    const { partId } = await seedPart();
    // No lists in either copy: a sealed '{}' already counts as lists the part has (rederiveNeeds).
    await sql`update public.parts set description = null, description_set_by = 'model', triggers = null, beliefs = null
               where id = ${partId}`;
    reply = { description: "Shows up at work.", triggers: ["deadlines"], beliefs: ["rest is lazy"] };
    return partId;
  }

  async function decoyQuote(partId: string): Promise<void> {
    const [link] = await sql<{ id: string }[]>`select id from public.entry_parts where part_id = ${partId}`;
    await sealOnly("entry_parts", "quote", link!.id, DECOY);
  }

  it("rederive writes a needed description and lists in plaintext when untainted", async () => {
    const partId = await seedRederivable();
    await sealUser(sql, keyring, fx.userId);

    const [part] = await loadRederiveParts(fx.userId, [partId]);
    expect(await withTaintScope(() => rederivePartProfile({ ...part!, has_suggestion_lists: true }, null, { entryId: "", userId: fx.userId }))).toBe(true);

    const [row] = await sql`select description, description_enc, triggers, beliefs from public.parts where id = ${partId}`;
    expect(row?.description).toBe("Shows up at work.");
    expect(row?.description_enc).toBeNull();
    expect(row?.triggers).toEqual(["deadlines"]);
    expect(row?.beliefs).toEqual(["rest is lazy"]);
  });

  it("rederive writes them sealed-only when the prompt showed a sealed copy the plaintext lacks", async () => {
    const partId = await seedRederivable();
    await sealUser(sql, keyring, fx.userId);
    await decoyQuote(partId);

    const [part] = await loadRederiveParts(fx.userId, [partId]);
    expect(await withTaintScope(() => rederivePartProfile({ ...part!, has_suggestion_lists: true }, null, { entryId: "", userId: fx.userId }))).toBe(true);

    expect(prompts.map((p) => p.user).join("\n")).toContain(DECOY);
    const [row] = await sql`
      select description, description_enc, triggers, triggers_enc, beliefs, beliefs_enc, key_version,
             description_model_written_at from public.parts where id = ${partId}`;
    expect([row?.description, row?.triggers, row?.beliefs]).toEqual([null, null, null]);
    expect(await opened("parts", "description", row?.description_enc ?? null)).toBe("Shows up at work.");
    expect(JSON.parse((await opened("parts", "triggers", row?.triggers_enc ?? null))!)).toEqual(["deadlines"]);
    expect(JSON.parse((await opened("parts", "beliefs", row?.beliefs_enc ?? null))!)).toEqual(["rest is lazy"]);
    expect(row?.key_version).toBe(1);
    // The provenance trigger counts it as the model's, so delete_entry clears it (B1).
    expect(row?.description_model_written_at).not.toBeNull();
  });

  it("rederive writes an empty list as an empty plaintext list, never as a sealed-only one", async () => {
    const partId = await seedRederivable();
    reply = { description: "Shows up at work.", triggers: [], beliefs: ["rest is lazy"] };
    await sealUser(sql, keyring, fx.userId);
    await decoyQuote(partId);

    const [part] = await loadRederiveParts(fx.userId, [partId]);
    await withTaintScope(() => rederivePartProfile({ ...part!, has_suggestion_lists: true }, null, { entryId: "", userId: fx.userId }));

    const [row] = await sql`select triggers, triggers_enc, beliefs, beliefs_enc from public.parts where id = ${partId}`;
    // An empty list says nothing, and a sealed-only one would read to the SQL as a list to keep.
    expect(row?.triggers).toEqual([]);
    expect(row?.triggers_enc).toBeNull();
    expect(row?.beliefs).toBeNull();
    expect(JSON.parse((await opened("parts", "beliefs", row?.beliefs_enc ?? null))!)).toEqual(["rest is lazy"]);
  });

  it("rederive withheld for want of keys is a failure the resynthesis re-sends", async () => {
    const partId = await seedRederivable();
    await sealUser(sql, keyring, fx.userId);
    await decoyQuote(partId);
    vi.spyOn(keyring, "currentKeys").mockRejectedValue(new Error("kms down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const [part] = await loadRederiveParts(fx.userId, [partId]);
    await expect(withTaintScope(() => rederivePartProfile({ ...part!, has_suggestion_lists: true }, null, { entryId: "", userId: fx.userId })))
      .rejects.toBeInstanceOf(ProseWriteWithheldError);
    const [row] = await sql`select description, description_enc, triggers from public.parts where id = ${partId}`;
    expect([row?.description, row?.description_enc, row?.triggers]).toEqual([null, null, null]);
    warn.mockRestore();
  });

  // ---- in-sync runs stay clean through analyze's reseal of the part name ---------------------

  it.each([
    ["an in-sync existing part and a new one", false],
    ["a part whose sealed name the plaintext lacks", true],
  ])("analyze leaves the run clean for %s, and marks it only for a diverged one", async (_label, diverged) => {
    const entryId = await seedEntry();
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, frequency)
      values (${fx.userId}, 'Plain Critic', public.canonicalize_part_name('Plain Critic'), 'MANAGER', 1) returning id`;
    await sealUser(sql, keyring, fx.userId);
    if (diverged) await sealOnly("parts", "name", part!.id, DECOY);
    reply = {
      title: "An Evening", mood: { primary: "tense", score: 4 }, themes: ["work"], summary: "You noticed a voice.",
      parts: [
        { name: "Plain Critic", roleCategory: "MANAGER", description: "pushes" },
        { name: "Plain Newcomer", roleCategory: "EXILE", description: "waits" },
      ],
    };

    const tainted = await withTaintScope(async () => {
      await analyzeStage.run({ entryId, userId: fx.userId, transcript: "the critic and a newcomer", cleanedTranscript: null });
      return isTainted();
    });

    expect(tainted).toBe(diverged);
  });

  // ---- a withheld summary is a failure the resynthesis re-sends ------------------------------

  it("a summary withheld for want of keys fails the resynthesis item, for parts and persons", async () => {
    const { partId, entryId } = await seedPart();
    const { personId, entryId: personEntry } = await seedPerson();
    await sealUser(sql, keyring, fx.userId);
    await sealOnly("parts", "description", partId, DECOY);
    vi.spyOn(keyring, "currentKeys").mockRejectedValue(new Error("kms down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await withTaintScope(async () => {
      const [part] = await loadEntryParts(fx.userId, entryId);
      await expect(summarizeOnePart(part!, null, { entryId: "", userId: fx.userId }, { requireSummary: true }))
        .rejects.toBeInstanceOf(ProseWriteWithheldError);
      const persons = await loadEntryPersons(fx.userId, personEntry);
      expect(await summarizePersons(persons, null, { entryId: "", userId: fx.userId }, { requireSummary: true })).toEqual([personId]);
      // The post-enrichment stage does not re-send: the next entry naming them does.
      expect(await summarizePersons(persons, null, { entryId: "", userId: fx.userId })).toEqual([]);
    });
    warn.mockRestore();
  });

  // ---- review fixes (#1122) -------------------------------------------------------------------

  it("map-relationships: a tainted rerun with no evidence updates a sealed edge and clears its evidence", async () => {
    const { critic, entryId } = await seedPair();
    await sealUser(sql, keyring, fx.userId);
    await writeSealedOnly("parts", "description", critic, DECOY);
    await mapRelationshipsStage.run(mappingCtx(entryId));
    const [first] = await sql`select evidence_enc, key_version from public.part_relationships where user_id = ${fx.userId}`;
    expect(first?.evidence_enc).not.toBeNull();
    expect(first?.key_version).toBe(1);

    reply = { relationships: [{ sourceName: "Plain Critic", targetName: "Plain Exile", type: "supportive", strength: 0.2 }] };
    await mapRelationshipsStage.run(mappingCtx(entryId));

    const [edge] = await sql`select type, strength, evidence, evidence_enc from public.part_relationships where user_id = ${fx.userId}`;
    expect(edge?.type).toBe("supportive");
    expect(Number(edge?.strength)).toBe(0.2);
    expect(edge?.evidence).toBeNull();
    expect(edge?.evidence_enc).toBeNull();
  });

  it("cleanup's empty-reply fallback clears a stale sealed-only cleaned transcript when the transcript is sealed-only too", async () => {
    const entryId = await seedEntry();
    await sealUser(sql, keyring, fx.userId);
    const keys = await keyring.currentKeys(fx.userId);
    await sql`
      update public.entries
         set transcript = null, cleaned_transcript = null,
             transcript_enc = ${sealText(keys, { table: "entries", column: "transcript" }, "a sealed take")},
             cleaned_transcript_enc = ${sealText(keys, { table: "entries", column: "cleaned_transcript" }, "an old cleaned take")},
             key_version = 1
       where id = ${entryId}`;
    reply = "";

    await cleanupStage.run({ entryId, userId: fx.userId, transcript: "a sealed take", cleanedTranscript: null });

    const [entry] = await sql`select cleaned_transcript, cleaned_transcript_enc, transcript_enc from public.entries where id = ${entryId}`;
    expect(entry?.cleaned_transcript).toBeNull();
    expect(entry?.cleaned_transcript_enc).toBeNull();
    expect(entry?.transcript_enc).not.toBeNull();
  });
});
