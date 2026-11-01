import { afterEach, beforeEach, expect, it } from "vitest";
import { blindIndex, nameBlindIndex } from "../../crypto/blind-index.ts";
import { open, openText, sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { SEAL_CHUNK_ROWS, sealUser } from "../../sealing/sealer.ts";
import { loadNameKeys } from "../../sealing/name-keys.ts";
import { insertPromptSealed } from "../../sealing/prompt-insert.ts";
import { createSealedCodec, openRows } from "../../vault/codec.ts";
import { ENTRY_SHAPE, PROMPT_SHAPE } from "../../vault/queries.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { axisVector, describeDb, type Fixture, seedUser, teardown, VECTOR_COLUMN } from "./harness.ts";

/**
 * Decision 031 step 6 (GOO-1027): the sealer against the real schema, guard and triggers, with
 * an in-memory KMS and key table. What a sweep writes must open, through the vault's own codec,
 * to exactly what Postgres stores in plaintext; it must not move updated_at; and it must leave
 * alone what it may not touch.
 */

const OLD = "2026-01-01T00:00:00.000Z";

describeDb("sealer: dual-write by per-user sweep", () => {
  let fx: Fixture;
  let kms: FakeKms;
  let store: FakeKeyStore;
  let keyring: Keyring;
  let entryId: string;
  let partId: string;
  let promptId: string;

  beforeEach(async () => {
    fx = await seedUser();
    kms = new FakeKms();
    store = new FakeKeyStore();
    keyring = new Keyring({ kms, store });
    const vector = `[${axisVector(3).join(",")}]`;
    const [entry] = await sql<{ id: string }[]>`
      insert into public.entries (user_id, transcript, title, themes, mood_score, status, ${sql(VECTOR_COLUMN)})
      values (${fx.userId}, 'a synthetic take about lists', 'Lists', array['order', 'calm'], 0.50, 'enriched',
              ${vector}::extensions.halfvec)
      returning id
    `;
    entryId = (entry as { id: string }).id;
    const [part] = await sql<{ id: string }[]>`
      insert into public.parts (user_id, name, canonical_name, description, description_set_by, name_aliases)
      values (${fx.userId}, 'Synthetic Planner', 'synthetic_planner', 'keeps lists, the user said', 'user',
              array['The List Keeper', 'list keeper'])
      returning id
    `;
    partId = (part as { id: string }).id;
    const [prompt] = await sql<{ id: string }[]>`
      insert into public.prompts (user_id, type, text, payload)
      values (${fx.userId}, 'reflect', 'a synthetic question', ${JSON.stringify({ reason: "synthetic" })}::text::jsonb)
      returning id
    `;
    promptId = (prompt as { id: string }).id;
    await sql`insert into public.memory (user_id, summary, key_insights) values (${fx.userId}, 'a synthetic summary', array['one'])`;
    // An old updated_at, past the triggers that write now().
    await sql.begin(async (tx) => {
      await tx`alter table public.entries disable trigger entries_updated_at`;
      await tx`alter table public.prompts disable trigger prompts_set_updated_at`;
      await tx`update public.entries set updated_at = ${OLD} where id = ${entryId}`;
      await tx`update public.prompts set updated_at = ${OLD} where id = ${promptId}`;
      await tx`alter table public.entries enable trigger entries_updated_at`;
      await tx`alter table public.prompts enable trigger prompts_set_updated_at`;
    });
  });

  afterEach(async () => {
    await teardown(fx);
  });

  const sealedCount = (tables: readonly { sealed: number }[]) => tables.reduce((n, t) => n + t.sealed, 0);

  it("seals every pending row, and the vault codec opens it to the stored plaintext", async () => {
    const result = await sealUser(sql, keyring, fx.userId);
    expect(result.deleteBegun).toBe(false);
    expect(sealedCount(result.tables)).toBe(4);
    expect(result.tables.every((t) => t.failed.length === 0 && t.raced === 0)).toBe(true);
    expect(kms.generateCalls).toBe(1);

    const codec = createSealedCodec(keyring);
    const [entry] = await sql`
      select null::text as transcript, null::text as title, null::text[] as themes, transcript_enc::text as transcript_enc,
             title_enc::text as title_enc, themes_enc::text as themes_enc, key_version
        from public.entries where id = ${entryId}`;
    const opened = (await openRows(codec, ENTRY_SHAPE, fx.userId, entry)) as Record<string, unknown>;
    expect(opened.transcript).toBe("a synthetic take about lists");
    expect(opened.title).toBe("Lists");
    expect(opened.themes).toEqual(["order", "calm"]);

    const [prompt] = await sql`
      select null::text as text, null::jsonb as payload, text_enc::text as text_enc, payload_enc::text as payload_enc, key_version
        from public.prompts where id = ${promptId}`;
    const openedPrompt = (await openRows(codec, PROMPT_SHAPE, fx.userId, prompt)) as Record<string, unknown>;
    expect(openedPrompt).toMatchObject({ text: "a synthetic question", payload: { reason: "synthetic" } });
  });

  it("seals numbers with their stored digits and vectors as their exact halfvec bytes", async () => {
    await sealUser(sql, keyring, fx.userId);
    const [row] = await sql`
      select mood_score_enc, embedding_1024_enc, extensions.halfvec_send(${sql(VECTOR_COLUMN)}) as vec
        from public.entries where id = ${entryId}`;
    const keys = await keyring.currentKeys(fx.userId);
    expect(openText(keys, { table: "entries", column: "mood_score" }, row?.mood_score_enc)).toBe("0.50");
    expect(open(keys, { table: "entries", column: "embedding_1024" }, row?.embedding_1024_enc)).toEqual(Buffer.from(row?.vec));
  });

  it("keeps updated_at: sealing is not an edit", async () => {
    await sealUser(sql, keyring, fx.userId);
    const [e] = await sql`select updated_at from public.entries where id = ${entryId}`;
    const [p] = await sql`select updated_at from public.prompts where id = ${promptId}`;
    expect(new Date(e?.updated_at).toISOString()).toBe(OLD);
    expect(new Date(p?.updated_at).toISOString()).toBe(OLD);
  });

  it("seals a user's corrected description and indexes the name and aliases", async () => {
    await sealUser(sql, keyring, fx.userId);
    const [part] = await sql`
      select description, description_set_by, description_enc, name_bidx, alias_bidx from public.parts where id = ${partId}`;
    const keys = await keyring.currentKeys(fx.userId);
    expect(part?.description).toBe("keeps lists, the user said");
    expect(part?.description_set_by).toBe("user");
    expect(openText(keys, { table: "parts", column: "description" }, part?.description_enc)).toBe("keeps lists, the user said");
    expect(Buffer.from(part?.name_bidx)).toEqual(blindIndex(keys, "parts.name", "synthetic_planner"));
    expect(((part?.alias_bidx ?? []) as Buffer[]).map((b) => Buffer.from(b))).toEqual([
      nameBlindIndex(keys, "parts.name", "The List Keeper"),
      nameBlindIndex(keys, "parts.name", "list keeper"),
    ]);
  });

  /** Set a part's summary sealed-only, as a tainted model answer leaves it (GOO-1146). */
  async function sealOnlySummary(keys: Awaited<ReturnType<Keyring["currentKeys"]>>, text: string): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set summary_enc = ${sealText(keys, { table: "parts", column: "summary" }, text)}
                where id = ${partId} and summary is null`;
    });
  }

  it("keeps a sealed-only value when another column makes its row pending (GOO-1146)", async () => {
    await sealUser(sql, keyring, fx.userId);
    await sealOnlySummary(await keyring.currentKeys(fx.userId), "A sealed-only summary.");
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set description = 'keeps lists, revised' where id = ${partId}`;
    });

    const result = await sealUser(sql, keyring, fx.userId);

    expect(result.tables.find((t) => t.table === "parts")).toMatchObject({ sealed: 1, failed: [] });
    const [part] = await sql`select summary, summary_enc, description_enc, key_version from public.parts where id = ${partId}`;
    const keys = await keyring.currentKeys(fx.userId);
    expect(part?.summary).toBeNull();
    expect(openText(keys, { table: "parts", column: "summary" }, part?.summary_enc)).toBe("A sealed-only summary.");
    expect(openText(keys, { table: "parts", column: "description" }, part?.description_enc)).toBe("keeps lists, revised");
  });

  it("reseals such a row under its own key version, never moving it off the sealed-only value's (GOO-1146)", async () => {
    await sealUser(sql, keyring, fx.userId);
    const v1 = await keyring.currentKeys(fx.userId);
    await sealOnlySummary(v1, "A sealed-only summary.");
    // A second key version becomes current; the row stays under version 1.
    const record = await store.get(fx.userId);
    const wrapped = record?.wrappedDeks.get(1) as Uint8Array;
    store.put({ userId: fx.userId, status: "active", currentVersion: 2, wrappedDeks: new Map([[1, wrapped], [2, wrapped]]) });
    const rotated = new Keyring({ kms, store });
    await sql.begin(async (tx) => {
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update public.parts set description = 'keeps lists, revised' where id = ${partId}`;
    });

    const result = await sealUser(sql, rotated, fx.userId);

    expect(result.tables.find((t) => t.table === "parts")).toMatchObject({ sealed: 1, failed: [] });
    const [part] = await sql`select summary_enc, description_enc, key_version from public.parts where id = ${partId}`;
    const keysV1 = await rotated.keysFor(fx.userId, 1);
    expect(part?.key_version).toBe(1);
    expect(openText(keysV1, { table: "parts", column: "summary" }, part?.summary_enc)).toBe("A sealed-only summary.");
    expect(openText(keysV1, { table: "parts", column: "description" }, part?.description_enc)).toBe("keeps lists, revised");
  });

  it("lists no prompt a writer dual-wrote at insert, and its copies open to the write (goodparts-cje)", async () => {
    // The guard accepts the insert with both copies and the key version (rule D keeps it: something
    // is sealed), the predicate `(col is not null and col_enc is null)` never lists the row, and the
    // writer's one-statement not-exists guard still holds.
    const text = "a synthetic question written with its sealed copy";
    const payload = { reason: "synthetic", entryId };
    const keys = await loadNameKeys(fx.userId, { enabled: true, keyring });
    let id: string | null = null;
    let again: string | null = null;
    try {
      await sql.begin(async (tx) => {
        const prompt = { userId: fx.userId, type: "disambiguate", text, targetKind: "part", targetId: partId, payload, priority: 4, sourceEntryId: entryId };
        const options = {
          unless: (db: typeof tx) =>
            db`select 1 from public.prompts where user_id = ${fx.userId}::uuid and type = 'disambiguate' and target_id = ${partId}::uuid`,
        };
        id = await insertPromptSealed(tx, keys, prompt, options);
        again = await insertPromptSealed(tx, keys, prompt, options);
      });
    } finally {
      keys.release();
    }
    expect(id).not.toBeNull();
    expect(again).toBeNull();

    const result = await sealUser(sql, keyring, fx.userId);

    // The fixture's plaintext prompt was pending; the dual-written one never was.
    expect(result.tables.find((t) => t.table === "prompts")).toMatchObject({ sealed: 1, failed: [] });
    const [row] = await sql`select text, text_enc, payload, payload_enc, key_version, source_entry_id from public.prompts where id = ${id}`;
    const current = await keyring.currentKeys(fx.userId);
    expect(row?.text).toBe(text);
    expect(openText(current, { table: "prompts", column: "text" }, row?.text_enc)).toBe(text);
    expect(row?.payload).toEqual(payload);
    expect(JSON.parse(openText(current, { table: "prompts", column: "payload" }, row?.payload_enc) as string)).toEqual(payload);
    expect(row?.key_version).toBe(1);
    expect(row?.source_entry_id).toBe(entryId);
  });

  it("finds nothing on a second sweep, and reseals what a later plaintext write made stale", async () => {
    await sealUser(sql, keyring, fx.userId);
    expect(sealedCount((await sealUser(sql, keyring, fx.userId)).tables)).toBe(0);

    await sql`update public.entries set title = 'Lists, revised' where id = ${entryId}`;
    const [stale] = await sql`select title_enc, transcript_enc from public.entries where id = ${entryId}`;
    expect(stale?.title_enc).toBeNull();
    expect(stale?.transcript_enc).not.toBeNull();

    const again = await sealUser(sql, keyring, fx.userId);
    expect(sealedCount(again.tables)).toBe(1);
    const [row] = await sql`select title_enc from public.entries where id = ${entryId}`;
    const keys = await keyring.currentKeys(fx.userId);
    expect(openText(keys, { table: "entries", column: "title" }, row?.title_enc)).toBe("Lists, revised");
  });

  it("seals nothing, and makes no key, once a delete is begun on the account", async () => {
    await sql`update public.entries set deleting_at = now() where id = ${entryId}`;
    const result = await sealUser(sql, keyring, fx.userId);
    expect(result.deleteBegun).toBe(true);
    expect(kms.generateCalls).toBe(0);
    const [row] = await sql`select transcript_enc from public.entries where id = ${entryId}`;
    expect(row?.transcript_enc).toBeNull();
  });

  it("makes no key for a user with nothing pending", async () => {
    await teardown(fx);
    fx = await seedUser();
    await sealUser(sql, keyring, fx.userId);
    expect(kms.generateCalls).toBe(0);
    expect(store.records.size).toBe(0);
  });

  it("seals more than one chunk of a table in one sweep", async () => {
    const n = SEAL_CHUNK_ROWS + 5;
    await sql`
      insert into public.insights (user_id, title, body, type)
      select ${fx.userId}, 'title ' || g, 'body ' || g, 'pattern' from generate_series(1, ${n}) g
    `;
    const result = await sealUser(sql, keyring, fx.userId);
    expect(result.tables.find((t) => t.table === "insights")?.sealed).toBe(n);
    const [left] = await sql`select count(*)::int as n from public.insights where user_id = ${fx.userId} and title_enc is null`;
    expect(left?.n).toBe(0);
  });

  it("stops between committed chunks once the caller's deadline passes, and the next sweep goes on (GOO-1035 review)", async () => {
    const n = SEAL_CHUNK_ROWS + 5;
    await sql`
      insert into public.insights (user_id, title, body, type)
      select ${fx.userId}, 'title ' || g, 'body ' || g, 'pattern' from generate_series(1, ${n}) g
    `;
    // One chunk may start; every later check reads the clock at the deadline.
    let checks = 0;
    const now = () => (checks++ === 0 ? 0 : 1_000);
    const stopped = await sealUser(sql, keyring, fx.userId, { deadline: 1_000, now });
    expect(stopped.outOfTime).toBe(true);
    const sealedFirst = stopped.tables.reduce((sum, t) => sum + t.sealed, 0);
    expect(sealedFirst).toBeLessThanOrEqual(SEAL_CHUNK_ROWS);
    const [pending] = await sql`select count(*)::int as n from public.insights where user_id = ${fx.userId} and title_enc is null`;
    expect(pending?.n).toBeGreaterThan(0);

    const rest = await sealUser(sql, keyring, fx.userId);
    expect(rest.outOfTime).toBeFalsy();
    const [left] = await sql`select count(*)::int as n from public.insights where user_id = ${fx.userId} and title_enc is null`;
    expect(left?.n).toBe(0);
  });

  it("gives way to the user's own write holding the account lock, and seals nothing meanwhile", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const holder = sql.begin(async (tx) => {
      await tx`select public.lock_account_for_write(${fx.userId}::uuid)`;
      locked();
      await held;
    });
    await isLocked;
    try {
      const started = Date.now();
      const result = await sealUser(sql, keyring, fx.userId);
      expect(result.busy).toBe(true);
      expect(Date.now() - started).toBeLessThan(8_000);
      const [row] = await sql`select transcript_enc from public.entries where id = ${entryId}`;
      expect(row?.transcript_enc).toBeNull();
    } finally {
      release();
      await holder;
    }
    expect(sealedCount((await sealUser(sql, keyring, fx.userId)).tables)).toBe(4);
  });

  it("fetches keys before taking the account lock: a hung KMS never holds it", async () => {
    let unblock: () => void = () => {};
    kms.gate = new Promise<void>((r) => {
      unblock = r;
    });
    const sweep = sealUser(sql, keyring, fx.userId);
    // While KMS hangs, the user's own write takes the lock at once.
    await new Promise((r) => setTimeout(r, 100));
    await sql.begin(async (tx) => {
      await tx`select set_config('lock_timeout', '500ms', true)`;
      await tx`select public.lock_account_for_write(${fx.userId}::uuid)`;
    });
    unblock();
    expect(sealedCount((await sweep).tables)).toBe(4);
  });

  it("never touches another user's rows", async () => {
    const other = await seedUser();
    try {
      await sql`insert into public.insights (user_id, title, body, type) values (${other.userId}, 't', 'b', 'pattern')`;
      await sealUser(sql, keyring, fx.userId);
      const [row] = await sql`select title_enc from public.insights where user_id = ${other.userId}`;
      expect(row?.title_enc).toBeNull();
    } finally {
      await teardown(other);
    }
  });
});
