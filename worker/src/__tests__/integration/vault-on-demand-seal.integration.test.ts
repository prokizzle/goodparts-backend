import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nameBlindIndex } from "../../crypto/blind-index.ts";
import { openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import type { KeySet } from "../../crypto/keyset.ts";
import type { KmsPort } from "../../crypto/ports.ts";
import { sql } from "../../db.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { createSealedCodec } from "../../vault/codec.ts";
import { VaultHttpError } from "../../vault/errors.ts";
import { createNameEditActions } from "../../vault/name-edits.ts";
import { PostgrestClient } from "../../vault/postgrest.ts";
import type { WriteAction } from "../../vault/writes.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";
import { postgrestOverSql } from "./postgrest-standin.ts";

/**
 * goodparts-b7f: the vault reads sealed values only, so a name edit on a row the sealer has not
 * reached yet seals the caller's pending rows first (sealed-call.ts readSealed), and a part a confirm
 * creates stores its sealed alias list at once (20261029000500). Against the real RPCs and the real
 * sealer, one keyring for both. Synthetic names only.
 */

/** A KMS that refuses every call, as a throttled or unreachable one does. */
const refusingKms: KmsPort = {
  generateDataKey: async () => {
    throw new Error("kms refused (test)");
  },
  decrypt: async () => {
    throw new Error("kms refused (test)");
  },
};

describeDb("the vault seals a row it needs before a name edit, never reading plaintext", () => {
  let fx: Fixture;
  let store: FakeKeyStore;
  let keyring: Keyring;
  let keys: KeySet;
  const logs: Array<Record<string, unknown>> = [];

  beforeEach(async () => {
    fx = await seedUser();
    store = new FakeKeyStore();
    keyring = new Keyring({ kms: new FakeKms(), store });
    keys = await keyring.currentKeys(fx.userId);
    logs.length = 0;
  });
  afterEach(async () => teardown(fx));

  /** `sealer`: the keyring the on-demand seal uses; the vault's own by default. */
  function actions({ sealer = keyring as Keyring | null } = {}) {
    return createNameEditActions({
      postgrest: new PostgrestClient({ supabaseUrl: "http://127.0.0.1", anonKey: "anon", fetch: postgrestOverSql(fx.userId) }),
      opener: createSealedCodec({
        keysForField: (userId: string, field: Uint8Array) => keyring.keysForField(userId, field),
      } as unknown as Parameters<typeof createSealedCodec>[0]),
      loadKeys: (userId) => loadNameKeys(userId, { enabled: true, keyring }),
      log: (event, fields) => logs.push({ event, ...fields }),
      report: (code) => logs.push({ report: code }),
      ...(sealer ? { sealOwner: (userId: string) => sealUser(sql, sealer, userId) } : {}),
    });
  }

  const call = (action: WriteAction, id: string, body: Record<string, unknown>) =>
    action({ caller: { sub: fx.userId, token: "t" }, body, id, nowMs: 0 });

  async function entry(): Promise<string> {
    const id = randomUUID();
    await sql`insert into public.entries (id, user_id, status, transcript) values (${id}, ${fx.userId}, 'enriched', 'a take')`;
    return id;
  }

  /** An open suggestion naming one entry; `sealed: false` is one the sweep has not reached. */
  async function suggestion(name: string, description: string, { sealed }: { sealed: boolean }): Promise<string> {
    const evidence = JSON.stringify([{ entry_id: await entry(), quote: null }]);
    const [imp] = await sql<{ id: string }[]>`
      insert into public.entry_imports (user_id, source_kind, entry_count) values (${fx.userId}, 'journal_export', 1) returning id
    `;
    const [run] = await sql<{ id: string }[]>`
      insert into public.part_suggestion_runs (user_id, source_kind, import_id, entry_count, extractor_version)
      values (${fx.userId}, 'journal_export', ${imp!.id}, 1, 'test') returning id
    `;
    const [row] = await sql<{ id: string }[]>`
      insert into public.part_suggestions (run_id, user_id, source_kind, name, canonical_name, role_category, description,
                                           evidence, confidence, status, name_enc, name_bidx, description_enc, key_version)
      values (${run!.id}, ${fx.userId}, 'journal_export', ${name}, public.canonicalize_part_name(${name}), 'MANAGER', ${description},
              ${evidence}::text::jsonb, 0.9, 'open',
              ${sealed ? sealText(keys, { table: "part_suggestions", column: "name" }, name) : null},
              ${sealed ? nameBlindIndex(keys, "part_suggestions.name", name) : null},
              ${sealed ? sealText(keys, { table: "part_suggestions", column: "description" }, description) : null},
              ${sealed ? keys.version : null})
      returning id
    `;
    return row!.id;
  }

  /** A part with its sealed copies, or (`sealed: false`) one the sweep has not reached. */
  async function part(name: string, { sealed }: { sealed: boolean }): Promise<string> {
    const id = randomUUID();
    await sql`
      insert into public.parts (id, user_id, name, canonical_name, role_category, name_aliases, frequency,
                                name_enc, name_bidx, name_aliases_enc, key_version)
      values (${id}, ${fx.userId}, ${name}, public.canonicalize_part_name(${name}), 'MANAGER', '{}', 1,
              ${sealed ? sealText(keys, { table: "parts", column: "name" }, name) : null},
              ${sealed ? nameBlindIndex(keys, "parts.name", name) : null},
              ${sealed ? sealText(keys, { table: "parts", column: "name_aliases" }, "[]") : null},
              ${sealed ? keys.version : null})
    `;
    await sql`insert into public.entry_parts (entry_id, part_id, user_id, name) values (${await entry()}, ${id}, ${fx.userId}, ${name})`;
    return id;
  }

  type PartRow = { name: string; name_enc: Buffer | null; name_aliases_enc: Buffer | null; description_enc: Buffer | null };
  const readPart = async (id: string) =>
    (await sql<PartRow[]>`select name, name_enc, name_aliases_enc, description_enc from public.parts where id = ${id}`)[0];

  it("renames, then merges, a part a confirm just created, with no sweep between", async () => {
    // No sealer: the confirm's own sealed alias list is what makes the next edits readable.
    const vault = actions({ sealer: null });
    const confirmed = (await call(vault.confirmPartSuggestion, await suggestion("Plain Bramble", "a bramble text", { sealed: true }), {})) as {
      id: string;
    };
    const created = await readPart(confirmed.id);
    expect(openText(keys, { table: "parts", column: "name_aliases" }, created!.name_aliases_enc as Buffer)).toBe("[]");

    await call(vault.renamePart, confirmed.id, { name: "Plain Bramble Two" });
    const other = await part("Plain Thistle", { sealed: true });
    await call(vault.mergeParts, confirmed.id, { secondary_id: other });

    expect(logs).toEqual([]);
    const merged = await readPart(confirmed.id);
    expect(merged?.name).toBe("Plain Bramble Two");
    expect(openText(keys, { table: "parts", column: "name" }, merged!.name_enc as Buffer)).toBe("Plain Bramble Two");
    const aliases = JSON.parse(openText(keys, { table: "parts", column: "name_aliases" }, merged!.name_aliases_enc as Buffer));
    expect([...aliases].sort()).toEqual(["Plain Bramble", "Plain Thistle"]);
  });

  it("confirms a suggestion the sweep has not reached, sealing it first", async () => {
    const id = await suggestion("Plain Dogwood", "a dogwood text", { sealed: false });

    const result = (await call(actions().confirmPartSuggestion, id, {})) as { id: string };

    expect(logs).toEqual([]);
    const created = await readPart(result.id);
    expect(openText(keys, { table: "parts", column: "name" }, created!.name_enc as Buffer)).toBe("Plain Dogwood");
    expect(openText(keys, { table: "parts", column: "description" }, created!.description_enc as Buffer)).toBe("a dogwood text");
    const [s] = await sql<{ status: string }[]>`select status from public.part_suggestions where id = ${id}`;
    expect(s?.status).toBe("confirmed");
  });

  it("renames a part the sweep has not reached, sealing it first", async () => {
    const id = await part("Plain Elder", { sealed: false });

    await call(actions().renamePart, id, { name: "Plain Elder Two" });

    expect(logs).toEqual([]);
    const row = await readPart(id);
    expect(openText(keys, { table: "parts", column: "name" }, row!.name_enc as Buffer)).toBe("Plain Elder Two");
  });

  it("refuses 503 when KMS refuses the on-demand seal, writing nothing and never falling back to plaintext", async () => {
    const id = await suggestion("Plain Fennel", "a fennel text", { sealed: false });
    const coldSealer = new Keyring({ kms: refusingKms, store });

    const attempt = call(actions({ sealer: coldSealer }).confirmPartSuggestion, id, {});

    await expect(attempt).rejects.toBeInstanceOf(VaultHttpError);
    await expect(attempt).rejects.toMatchObject({ status: 503, code: "upstream_unavailable" });
    expect(logs).toContainEqual({ report: "keys_unavailable" });
    const [s] = await sql<{ status: string; name_enc: Buffer | null }[]>`
      select status, name_enc from public.part_suggestions where id = ${id}
    `;
    expect(s).toEqual({ status: "open", name_enc: null });
    const [n] = await sql<{ n: number }[]>`select count(*)::int as n from public.parts where user_id = ${fx.userId}`;
    expect(n?.n).toBe(0);
  });
});
