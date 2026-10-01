import { afterAll, beforeEach, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { sql } from "../../db.ts";
import { embedHash, partEmbedText, personEmbedText } from "../../embedding-cache.ts";
import { toVectorLiteral } from "../../llm.ts";
import { reembed1024, type ReembedOptions, type TargetReport } from "../../reembed.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The 1024 backfill against the real schema (GOO-874), with a fake embedder: deterministic
 * 1024-wide vectors from a hash of the text, so no Bedrock call is made. The live run against
 * synthetic seed data is in the PR notes; this pins the properties the runbook relies on:
 * dry run, idempotence, resumability, the gateway race guard, and logs without content.
 */

const W = 1024;

/** A unit-ish 1024 vector derived from the text, so equal text means an equal vector. */
function fakeVector(text: string): number[] {
  const seed = createHash("sha256").update(text).digest();
  return Array.from({ length: W }, (_, i) => ((seed[i % seed.length]! + i) % 17) / 17 - 0.5);
}

const old1536 = toVectorLiteral(Array.from({ length: 1536 }, (_, i) => (i === 0 ? 1 : 0)));

describeDb("reembed1024 (real database, fake embedder)", () => {
  let fx: Fixture;
  let calls: string[];
  let logs: Record<string, unknown>[];
  let failOn: Set<string>;
  let beforeEmbed: (text: string) => Promise<void>;

  const ids = {
    take: randomUUID(),
    cleaned: randomUUID(),
    noVector: randomUUID(),
    already: randomUUID(),
    blank: randomUUID(),
    part: randomUUID(),
    person: randomUUID(),
  };
  const ALREADY = toVectorLiteral(fakeVector("already there"));

  const deps = () => ({
    sql,
    embed: async (text: string) => {
      calls.push(text);
      await beforeEmbed(text);
      if (failOn.has(text)) throw Object.assign(new Error("ThrottlingException"), { code: "throttled" });
      return fakeVector(text);
    },
    log: (line: Record<string, unknown>) => logs.push(line),
  });
  const run = (opts: Partial<ReembedOptions> = {}) =>
    reembed1024({ targets: ["entries", "parts", "persons"], batchSize: 2, dryRun: false, ...opts }, deps());
  const byTarget = (reports: TargetReport[], target: string) => reports.find((r) => r.target === target)!;
  const vectorOf = async (table: "entries" | "parts" | "persons", id: string) =>
    (await sql<{ v: string | null }[]>`select embedding_1024::text as v from ${sql(`public.${table}`)} where id = ${id}`)[0]!.v;

  beforeEach(async () => {
    calls = [];
    logs = [];
    failOn = new Set();
    beforeEmbed = async () => {};
    if (fx) await teardown(fx);
    fx = await seedUser();
    await sql`
      insert into public.entries (id, user_id, status, transcript, cleaned_transcript, summary, embedding, embedding_1024, embedded_at)
      values
        (${ids.take},     ${fx.userId}, 'enriched', '  synthetic take text  ', null, 's', ${old1536}::extensions.halfvec, null, now()),
        (${ids.cleaned},  ${fx.userId}, 'enriched', 'raw words', 'synthetic cleaned text', 's', ${old1536}::extensions.halfvec, null, now()),
        (${ids.noVector}, ${fx.userId}, 'enriched', 'never embedded', null, 's', null, null, null),
        (${ids.already},  ${fx.userId}, 'enriched', 'done before', null, 's', ${old1536}::extensions.halfvec, ${ALREADY}::extensions.halfvec, now()),
        (${ids.blank},    ${fx.userId}, 'enriched', '   ', null, 's', ${old1536}::extensions.halfvec, null, now())
    `;
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, description, frequency, embedding, embedding_hash)
      values (${ids.part}, ${fx.userId}, 'Synthetic Critic', 'synthetic critic', 'MANAGER', 'Checks the work twice.', 1,
              ${old1536}::extensions.halfvec, 'old-hash')
    `;
    await sql`
      insert into public.persons (id, user_id, name, canonical_name, relationship, frequency, embedding, embedding_hash)
      values (${ids.person}, ${fx.userId}, 'Synthetic Sam', 'synthetic sam', 'friend', 1, ${old1536}::extensions.halfvec, 'old-hash')
    `;
  });

  afterAll(async () => {
    if (fx) await teardown(fx);
    await sql`update public.parts_knowledge_base set embedding_1024 = null where user_id is null and source = 'corpus'`;
  });

  it("a dry run counts what is pending and changes nothing", async () => {
    const reports = await run({ dryRun: true });
    expect(calls).toEqual([]);
    expect(byTarget(reports, "entries").pending).toBeGreaterThanOrEqual(3);
    expect(byTarget(reports, "entries").written).toBe(0);
    expect(await vectorOf("entries", ids.take)).toBeNull();
  });

  it("fills each pending row from the text the worker embeds, and leaves the rest alone", async () => {
    const reports = await run();
    // The stage's text: trimmed transcript, or the cleaned transcript when there is one.
    expect(calls).toEqual(
      expect.arrayContaining(["synthetic take text", "synthetic cleaned text", partEmbedText({ name: "Synthetic Critic", description: "Checks the work twice." }), personEmbedText({ name: "Synthetic Sam", relationship: "friend" })]),
    );
    expect(calls).not.toContain("never embedded");
    expect(calls).not.toContain("done before");

    expect(await vectorOf("entries", ids.take)).not.toBeNull();
    expect(await vectorOf("entries", ids.cleaned)).not.toBeNull();
    expect(await vectorOf("entries", ids.noVector)).toBeNull();
    expect(await vectorOf("entries", ids.blank)).toBeNull();
    const [kept] = await sql<{ same: boolean }[]>`
      select embedding_1024 = ${ALREADY}::extensions.halfvec as same from public.entries where id = ${ids.already}
    `;
    expect(kept!.same).toBe(true);
    expect(byTarget(reports, "entries").empty).toBeGreaterThanOrEqual(1);

    // The 1536 columns are untouched (expand only).
    const [e] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.entries where user_id = ${fx.userId} and embedding is not null
    `;
    expect(e!.n).toBe(4);

    // The entity caches get their own 1024 key, the hash of the text the stage would embed.
    const [part] = await sql<{ h: string; old: string }[]>`
      select embedding_1024_hash as h, embedding_hash as old from public.parts where id = ${ids.part}
    `;
    expect(part).toEqual({ h: embedHash(partEmbedText({ name: "Synthetic Critic", description: "Checks the work twice." })), old: "old-hash" });
    const [person] = await sql<{ h: string }[]>`select embedding_1024_hash as h from public.persons where id = ${ids.person}`;
    expect(person!.h).toBe(embedHash(personEmbedText({ name: "Synthetic Sam", relationship: "friend" })));
  });

  it("is idempotent: a second run embeds and writes nothing of this fixture's", async () => {
    await run();
    calls = [];
    const reports = await run();
    expect(calls.filter((t) => t.startsWith("synthetic") || t.startsWith("Synthetic"))).toEqual([]);
    expect(byTarget(reports, "entries").written).toBe(0);
  });

  it("resumes: a row that failed is left null and filled by the next run", async () => {
    failOn = new Set(["synthetic cleaned text"]);
    const first = await run();
    expect(byTarget(first, "entries").failed).toBe(1);
    expect(await vectorOf("entries", ids.cleaned)).toBeNull();
    expect(await vectorOf("entries", ids.take)).not.toBeNull();

    failOn = new Set();
    await run();
    expect(await vectorOf("entries", ids.cleaned)).not.toBeNull();
  });

  it("honours --limit and --batch", async () => {
    const reports = await run({ targets: ["entries"], batchSize: 1, limit: 1 });
    const entries = byTarget(reports, "entries");
    // Exactly one row attempted; which one depends on uuid order, and a blank one embeds nothing.
    expect(entries.written + entries.empty + entries.failed + entries.raced).toBe(1);
    expect(calls.length).toBeLessThanOrEqual(1);
    expect(entries.remaining).toBe(entries.pending - entries.written);
  });

  it("does not write a vector the gateway made stale while it was being computed", async () => {
    // The live gateway re-embeds the entry mid-run: new embedded_at, and its write nulls the 1024
    // sibling (embedding-width.ts). The backfill's vector came from the old text.
    beforeEmbed = async (text) => {
      if (text === "synthetic take text") {
        await sql`update public.entries set embedded_at = now() + interval '1 second', embedding_1024 = null where id = ${ids.take}`;
      }
    };
    const reports = await run({ targets: ["entries"] });
    expect(byTarget(reports, "entries").raced).toBe(1);
    expect(await vectorOf("entries", ids.take)).toBeNull();
  });

  it("refuses a vector of the wrong width", async () => {
    const reports = await reembed1024(
      { targets: ["persons"], batchSize: 5, dryRun: false },
      { ...deps(), embed: async () => new Array<number>(1536).fill(0.01) },
    );
    expect(byTarget(reports, "persons").failed).toBeGreaterThanOrEqual(1);
    expect(await vectorOf("persons", ids.person)).toBeNull();
  });

  it("fills the shared corpus", async () => {
    const reports = await run({ targets: ["corpus"] });
    const corpus = byTarget(reports, "corpus");
    expect(corpus.remaining).toBe(0);
    expect(corpus.written).toBe(corpus.pending);
  });

  it("never logs a text or a vector", async () => {
    failOn = new Set(["synthetic take text"]);
    await run();
    const logged = JSON.stringify(logs);
    for (const text of ["synthetic take text", "synthetic cleaned text", "Synthetic Critic", "Checks the work", "Synthetic Sam"]) {
      expect(logged).not.toContain(text);
    }
    expect(logged).not.toMatch(/\[-?0\.\d+,/);
    expect(logs.some((l) => l.event === "reembed_row_failed" && l.id === ids.take && l.code === "throttled")).toBe(true);
  });
});
