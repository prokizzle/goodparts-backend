import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { toVectorLiteral } from "../../llm.ts";
import { readRecallEvidence } from "../../recallEvidence.ts";
import { retrieveSimilarEntries } from "../../retrieval.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { axisVector, blendVector, describeDb, type Fixture, seedUser, teardown, VECTOR_COLUMN } from "./harness.ts";

/**
 * Decision 031 step 9 (GOO-1030): the readers open what the sealer wrote, against the real schema.
 *
 * To prove a result came from the sealed copy rather than the plaintext beside it, one entry's
 * summary_enc is rewritten under `app.seal_only` (the seal guard admits a sealed-only change) to
 * text the plaintext column does not hold. The readers must return that text. The vectors are the
 * sealer's own, so their ranking also comes from opened values.
 */

const SEALED_ONLY_SUMMARY = "read from the sealed copy";

describeDb("sealed reads: retrieval and recall open sealed values", () => {
  let fx: Fixture;
  let keyring: Keyring;
  const near = randomUUID();
  const nearer = randomUUID();
  const far = randomUUID();

  async function seedTake(id: string, embedding: number[], summary: string): Promise<void> {
    await sql`
      insert into public.entries (id, user_id, status, transcript, summary, themes, ${sql(VECTOR_COLUMN)}, created_at, updated_at)
      values (${id}, ${fx.userId}, 'enriched', 'transcript', ${summary}, ${sql.array(["winter"])},
              ${toVectorLiteral(embedding)}::extensions.halfvec, now() - interval '30 days', now())
    `;
  }

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    await seedTake(nearer, axisVector(0), "plaintext nearer");
    await seedTake(near, blendVector(0, 1, 0.8), "plaintext near");
    await seedTake(far, axisVector(5), "plaintext far");
    await sealUser(sql, keyring, fx.userId);
    const keys = await keyring.currentKeys(fx.userId);
    const sealed = sealText(keys, { table: "entries", column: "summary" }, SEALED_ONLY_SUMMARY);
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`update public.entries set summary_enc = ${sealed} where id = ${nearer} and user_id = ${fx.userId}`;
    });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });

  it("every entry is sealed before the reads", async () => {
    const [row] = await sql<{ pending: number }[]>`
      select count(*)::int as pending from public.entries
       where user_id = ${fx.userId} and (summary_enc is null or ${sql(`${VECTOR_COLUMN}_enc`)} is null)
    `;
    expect(row!.pending).toBe(0);
  });

  it("retrieveSimilarEntries ranks opened vectors and returns opened text", async () => {
    const rows = await retrieveSimilarEntries(fx.userId, axisVector(0), [], 2, null, {}, withKeys());
    expect(rows.map((r) => r.id)).toEqual([nearer, near]);
    expect(rows[0]!.summary).toBe(SEALED_ONLY_SUMMARY);
    expect(rows[0]!.themes).toEqual(["winter"]);
    expect(rows[1]!.summary).toBe("plaintext near");
  });

  it("reads the plaintext while sealing is off", async () => {
    const rows = await retrieveSimilarEntries(fx.userId, axisVector(0), [], 1, null, {}, { enabled: false });
    expect(rows[0]!.summary).toBe("plaintext nearer");
  });

  it("readRecallEvidence returns opened rows within the ceiling", async () => {
    const read = await readRecallEvidence(fx.userId, axisVector(0), 5, withKeys());
    expect(read.ok).toBe(true);
    const rows = read.ok ? read.rows : [];
    expect(rows.map((r) => r.id)).toEqual([nearer, near]);
    expect(rows[0]!.summary).toBe(SEALED_ONLY_SUMMARY);
    expect(rows[0]!.distance).toBeCloseTo(0, 3);
  });

  it("readRecallEvidence falls back to plaintext when keys are refused", async () => {
    const refused = { enabled: true, keysFor: async () => Promise.reject(new Error("AccessDenied")) };
    const read = await readRecallEvidence(fx.userId, axisVector(0), 5, refused);
    expect(read.ok ? read.rows.map((r) => r.summary) : read).toEqual(["plaintext nearer", "plaintext near"]);
  });
});
