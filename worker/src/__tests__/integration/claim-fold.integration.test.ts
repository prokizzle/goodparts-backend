import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { type KeyErasureDeps, rekeyClaim } from "../../content-key-erasure.ts";
import { open, openText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { rehashClaimedEmbeddings } from "../../sealing/claim-rehash.ts";
import { foldClaim } from "../../sealing/claim-fold.ts";
import { resealClaimedRows } from "../../sealing/claim-reseal.ts";
import { resealClaimedSnapshots } from "../../sealing/claim-snapshots.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { deleteUser, describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1132: with claim_fold_after_rekey on, a claim re-owns the anonymous account's parts and
 * persons unfolded, and the claim rekey folds them from opened names before it reseals anything.
 * A claim into an account with colliding parts (by canonical name and by alias) and persons (same
 * kind folds, another kind moves), then the rekey, then an undo of a merge made before sign-in.
 *
 * The switch goes on only with step 15 (GOO-1036), which drops the plaintext unique keys on
 * (user_id, canonical_name) and (user_id, canonical_name, kind). This file drops them to stand in
 * for step 15 and puts them back afterwards, even after a failure. The suite runs one file at a
 * time (vitest.integration.config.ts, fileParallelism: false), so no other file sees them gone.
 * Real schema, real sealing, synthetic names.
 */

describeDb("claim rekey: the folds run from opened names (GOO-1132)", () => {
  let anon: Fixture;
  let dest: Fixture;
  let keyring: Keyring;
  let warn: MockInstance<typeof console.warn>;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    await sql`alter table public.parts drop constraint if exists parts_user_id_canonical_name_key`;
    await sql`alter table public.persons drop constraint if exists persons_user_id_canonical_name_kind_key`;
    await sql`update public.kill_switches set enabled = true where app = 'goodparts' and key = 'claim_fold_after_rekey'`;
  });

  afterAll(async () => {
    try {
      await sql`update public.kill_switches set enabled = false where app = 'goodparts' and key = 'claim_fold_after_rekey'`;
    } finally {
      try {
        await sql`alter table public.parts add constraint parts_user_id_canonical_name_key unique (user_id, canonical_name)`;
      } finally {
        await sql`alter table public.persons
                    add constraint persons_user_id_canonical_name_kind_key unique (user_id, canonical_name, kind)`;
      }
    }
  });

  async function part(owner: string, key: string, name: string, extra: { aliases?: string[]; description?: string; triggers?: string[] } = {}) {
    const [row] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, role_category, name_aliases, description, triggers)
      values (${owner}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', ${extra.aliases ?? []},
              ${extra.description ?? null}, ${extra.triggers ?? []})
      returning id
    `;
    ids[key] = row!.id;
  }

  async function person(owner: string, key: string, name: string, kind: string) {
    const [row] = await sql<{ id: string }[]>`
      insert into public.persons (user_id, name, canonical_name, kind, name_aliases)
      values (${owner}, ${name}, public.canonicalize_part_name(${name}), ${kind}, '{}') returning id
    `;
    ids[key] = row!.id;
  }

  async function as<T>(uid: string, run: (tx: typeof sql) => Promise<T>): Promise<T> {
    const claims = JSON.stringify({ sub: uid, role: "authenticated" });
    return (await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${claims}, true)`;
      return run(tx as unknown as typeof sql);
    })) as T;
  }

  beforeEach(async () => {
    anon = await seedUser();
    dest = await seedUser();
    await sql`update auth.users set is_anonymous = true, email = null where id = ${anon.userId}`;
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // The anonymous account: a Critic that folds by name, a Judge merged into it before sign-in,
    // a Guard that folds by the destination's alias, a Loner that moves whole.
    await part(anon.userId, "anonCritic", "Synthetic Critic", { aliases: ["Inner Voice"], description: "checks everything", triggers: ["deadlines"] });
    await part(anon.userId, "anonJudge", "Synthetic Judge");
    await part(anon.userId, "anonGuard", "Synthetic Guard", { triggers: ["crowds"] });
    await part(anon.userId, "anonLoner", "Synthetic Loner");
    await person(anon.userId, "anonSam", "Synthetic Sam", "person");
    await person(anon.userId, "anonPet", "Synthetic Sam", "pet");
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, transcript, status) values (${anon.userId}, 'a synthetic week', 'enriched') returning id
    `;
    ids.entry = entry!.id;
    await sql`insert into public.entry_parts (user_id, entry_id, part_id, name)
              values (${anon.userId}, ${ids.entry}, ${ids.anonGuard}, 'Synthetic Guard')`;
    await sql`insert into public.entry_persons (user_id, entry_id, person_id, name)
              values (${anon.userId}, ${ids.entry}, ${ids.anonSam}, 'Synthetic Sam')`;
    await sealUser(sql, keyring, anon.userId);
    await as(anon.userId, (tx) => tx`select public.merge_parts(${ids.anonCritic}::uuid, ${ids.anonJudge}::uuid, null, null)`);

    // The destination: a Critic and a Protector known as the Guard, and its own Sam.
    await part(dest.userId, "destCritic", "Synthetic Critic", { triggers: ["meetings"] });
    await part(dest.userId, "destProtector", "Synthetic Protector", { aliases: ["Synthetic Guard"] });
    await person(dest.userId, "destSam", "Synthetic Sam", "person");
    await sealUser(sql, keyring, dest.userId);
  });

  afterEach(async () => {
    warn.mockRestore();
    for (const fx of [anon, dest]) {
      await sql`delete from public.deletion_register where user_id = ${fx.userId}`;
      await teardown(fx);
    }
    await sql`delete from public.account_merge_claims where anon_user_id is null or anon_user_id = ${anon.userId}`;
    await sql`delete from private.claim_sealed_reowns where source_id = ${anon.userId}::uuid`;
    await sql`delete from private.claim_folds_pending where source_id = ${anon.userId}::uuid`;
  });

  async function claim(from: Fixture = anon): Promise<void> {
    const token = randomUUID();
    await sql`insert into public.account_merge_claims (token, anon_user_id) values (${token}, ${from.userId})`;
    await as(dest.userId, (tx) => tx`select public.claim_anonymous_data(${token}::uuid)`);
    await deleteUser(from.userId);
  }

  function deps(): KeyErasureDeps {
    return {
      shred: (id) => keyring.shred(id),
      claimRekey: async () => "none",
      seal: (id, deadline) => sealUser(sql, keyring, id, { deadline }),
      fold: (source, destination, deadline) => foldClaim(sql, keyring, source, destination, { deadline }),
      reseal: (source, destination, deadline) => resealClaimedRows(sql, keyring, source, destination, { deadline }),
      snapshots: (source, destination, deadline) => resealClaimedSnapshots(sql, keyring, source, destination, { deadline }),
      rehash: async (source, destination, deadline) =>
        (
          await rehashClaimedEmbeddings(sql, source, destination, deadline, {
            sourceKeys: async (id) => Promise.all((await keyring.liveVersions(id)).map((v) => keyring.keysFor(id, v))),
            destinationKeys: (id) => keyring.currentKeys(id),
            openerDeps: { enabled: false },
          })
        ).complete,
    };
  }

  const destParts = async () =>
    (await sql<{ id: string }[]>`select id::text as id from public.parts where user_id = ${dest.userId} order by id`).map((r) => r.id);
  const destPersons = async () =>
    (await sql<{ id: string }[]>`select id::text as id from public.persons where user_id = ${dest.userId} order by id`).map((r) => r.id);
  const sorted = (...keys: string[]) => keys.map((k) => ids[k]!).sort();

  it("leaves both accounts' rows unfolded at the claim, and lists the source's", async () => {
    await claim();

    expect(await destParts()).toEqual(sorted("anonCritic", "anonGuard", "anonLoner", "destCritic", "destProtector"));
    expect(await destPersons()).toEqual(sorted("anonSam", "anonPet", "destSam"));
    const [pending] = await sql<{ part_ids: string[] }[]>`
      select part_ids::text[] as part_ids from private.claim_folds_pending where source_id = ${anon.userId}::uuid
    `;
    expect([...pending!.part_ids].sort()).toEqual(sorted("anonCritic", "anonGuard", "anonLoner"));
  });

  it("folds each of two claims pending into one account, each reading the other's rows with its key (review, #1196)", async () => {
    // As in production (aws/runtime.json): the opener uses keys, so only a source's key opens its values.
    vi.stubEnv("CONTENT_SEALING_ENABLED", "true");
    const other = await seedUser();
    try {
      await sql`update auth.users set is_anonymous = true, email = null where id = ${other.userId}`;
      await part(other.userId, "otherCritic", "Synthetic Critic", { description: "a second source's description" });
      await part(other.userId, "otherDrifter", "Synthetic Drifter", { triggers: ["rain"] });
      await sealUser(sql, keyring, other.userId);
      // Sealed-only, so only the second source's key opens it.
      const [{ e }] = await sql<{ e: Buffer }[]>`select description_enc as e from public.parts where id = ${ids.otherCritic}`;
      await sql`update public.parts set description = null where id = ${ids.otherCritic}`;
      await sql`update public.parts set description_enc = ${e} where id = ${ids.otherCritic}`;
      await claim();
      await claim(other);

      // Each fold reads the destination's parts, which now hold both sources' rows, each still
      // sealed under its own source's key until that claim's reseal.
      const first = await foldClaim(sql, keyring, anon.userId, dest.userId);
      const second = await foldClaim(sql, keyring, other.userId, dest.userId);

      expect(first).toMatchObject({ refused: [], complete: true });
      expect(second).toMatchObject({ refused: [], complete: true });
      expect(await destParts()).toEqual(sorted("anonLoner", "destCritic", "destProtector", "otherDrifter"));
      expect((await sql`select 1 from private.claim_folds_pending where destination_id = ${dest.userId}::uuid`).length).toBe(0);
    } finally {
      await sql`delete from public.deletion_register where user_id = ${other.userId}`;
      await sql`delete from private.claim_sealed_reowns where source_id = ${other.userId}::uuid`;
      await sql`delete from private.claim_folds_pending where source_id = ${other.userId}::uuid`;
      await sql`delete from public.account_merge_claims where anon_user_id is null or anon_user_id = ${other.userId}`;
      await teardown(other).catch(() => {});
      vi.unstubAllEnvs();
    }
  });

  it("folds colliding parts and persons in the rekey, carries sealed lists, and an undo still opens", async () => {
    await claim();

    expect(await rekeyClaim({ sourceId: anon.userId, destinationId: dest.userId }, deps())).toBe("erased");
    await keyring.shred(anon.userId);

    // The Critic folds by name, the Guard by the Protector's alias; the Loner moves whole.
    expect(await destParts()).toEqual(sorted("anonLoner", "destCritic", "destProtector"));
    // Same-kind Sam folds; the pet keeps its own row.
    expect(await destPersons()).toEqual(sorted("anonPet", "destSam"));
    const [link] = await sql<{ part_id: string; person: string }[]>`
      select ep.part_id::text as part_id,
             (select person_id::text from public.entry_persons where entry_id = ${ids.entry}) as person
        from public.entry_parts ep where ep.entry_id = ${ids.entry}
    `;
    expect(link).toEqual({ part_id: ids.destProtector, person: ids.destSam });

    // The carry is under the destination's key: aliases, description, triggers.
    const keys = await keyring.currentKeys(dest.userId);
    const [critic] = await sql<{ name_aliases: string[]; name_aliases_enc: Buffer; description_enc: Buffer; triggers_enc: Buffer; key_version: number }[]>`
      select name_aliases, name_aliases_enc, description_enc, triggers_enc, key_version
        from public.parts where id = ${ids.destCritic}
    `;
    expect(critic!.name_aliases).toEqual(["Inner Voice", "Synthetic Judge"]);
    expect(JSON.parse(open(keys, { table: "parts", column: "name_aliases" }, critic!.name_aliases_enc).toString("utf8"))).toEqual([
      "Inner Voice",
      "Synthetic Judge",
    ]);
    expect(openText(keys, { table: "parts", column: "description" }, critic!.description_enc)).toBe("checks everything");
    expect(JSON.parse(open(keys, { table: "parts", column: "triggers" }, critic!.triggers_enc).toString("utf8"))).toEqual([
      "meetings",
      "deadlines",
    ]);
    expect(critic!.key_version).toBe(keys.version);
    expect((await sql`select 1 from private.claim_folds_pending where source_id = ${anon.userId}::uuid`).length).toBe(0);

    // The merge made before sign-in: its primary is the destination's Critic now, and the undo
    // restores the Judge under the destination's key.
    const [history] = await sql<{ id: string; primary_part_id: string }[]>`
      select id::text as id, primary_part_id::text as primary_part_id from public.part_merge_history where user_id = ${dest.userId}
    `;
    expect(history!.primary_part_id).toBe(ids.destCritic);
    await as(dest.userId, (tx) => tx`select public.undo_merge(${history!.id}::uuid)`);
    const [judge] = await sql<{ name_enc: Buffer; user_id: string }[]>`
      select name_enc, user_id::text as user_id from public.parts where id = ${ids.anonJudge}
    `;
    expect(judge!.user_id).toBe(dest.userId);
    expect(openText(keys, { table: "parts", column: "name" }, judge!.name_enc)).toBe("Synthetic Judge");
  });

  it("refills an open suggestion from the folded parts", async () => {
    const [run] = await sql<{ id: string }[]>`
      insert into public.part_suggestion_runs (user_id, source_kind, entry_count, extractor_version)
      values (${anon.userId}, 'journal_export', 1, 'test-1') returning id
    `;
    const [suggestion] = await sql<{ id: string }[]>`
      insert into public.part_suggestions (user_id, run_id, source_kind, name, canonical_name, evidence, confidence, status)
      values (${anon.userId}, ${run!.id}, 'journal_export', 'Synthetic Protector', 'synthetic_protector',
              jsonb_build_array(jsonb_build_object('entry_id', ${ids.entry}::text)), 0.8, 'open')
      returning id
    `;
    await claim();

    await rekeyClaim({ sourceId: anon.userId, destinationId: dest.userId }, deps());

    const [row] = await sql<{ existing_part_id: string }[]>`
      select existing_part_id::text as existing_part_id from public.part_suggestions where id = ${suggestion!.id}
    `;
    expect(row!.existing_part_id).toBe(ids.destProtector);
  });

  it("is a no-op for a claim made with the switch off, and still runs a fold pending when the switch goes off", async () => {
    expect(await foldClaim(sql, keyring, anon.userId, dest.userId)).toMatchObject({ complete: true, folded: { parts: 0 } });

    await claim();
    await sql`update public.kill_switches set enabled = false where app = 'goodparts' and key = 'claim_fold_after_rekey'`;
    try {
      // The switch steers new claims only: a queued fold finishes, so the source's key can be shredded.
      expect(await foldClaim(sql, keyring, anon.userId, dest.userId)).toMatchObject({
        complete: true,
        folded: { parts: 2, persons: 1 },
      });
      expect(await destParts()).toEqual(sorted("anonLoner", "destCritic", "destProtector"));
      expect((await sql`select 1 from private.claim_folds_pending where source_id = ${anon.userId}::uuid`).length).toBe(0);
    } finally {
      await sql`update public.kill_switches set enabled = true where app = 'goodparts' and key = 'claim_fold_after_rekey'`;
    }
  });
});
