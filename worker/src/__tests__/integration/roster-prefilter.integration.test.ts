import { afterEach, beforeEach, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sql } from "../../db.ts";
import { sealUser } from "../../sealing/sealer.ts";
import { SEALED_EMPTY_ARRAY_BYTES } from "../../sealing/sealed-length.ts";
import { isTainted, withTaintScope } from "../../sealing/taint.ts";
import { loadPartsRoster } from "../../stages/parts-roster.ts";
import { loadPersonsRoster } from "../../stages/persons-roster.ts";
import { FakeKeyStore, FakeKms } from "../crypto/fakes.ts";
import { describeDb, type Fixture, seedUser, teardown } from "./harness.ts";

/**
 * GOO-1130: the roster queries keep only rows that may be a correction, by ciphertext length
 * and the set_by flags, and the rosters come out as they did when every row was read and
 * filtered after opening. A user with 100 parts, 11 of them corrections, and 30 people, 4 of
 * them renamed. Synthetic names only.
 */

const PARTS = 100;
const PERSONS = 30;
const ALIASED_PARTS = [3, 17, 42, 58, 77, 96];
const USER_DESCRIPTION_PARTS = [8, 51, 90];
const USER_ROLE_PARTS = [25, 63];
const ALIASED_PERSONS = [2, 11, 19, 27];
/**
 * Each case seeds 130 rows one insert at a time and seals the account; under a loaded full-suite
 * run that has passed the 30 s default (the beforeEach hook timed out on main). These cases guard
 * Nick's option B privacy rule (a sealed-only read taints), so they get room, never a skip.
 */
const HEAVY_TIMEOUT_MS = 120_000;

describeDb("roster prefilter (GOO-1130): fewer rows read, same rosters", () => {
  let fx: Fixture;
  let keyring: Keyring;

  const withKeys = () => ({ enabled: true, keysFor: (id: string, v: number) => keyring.keysFor(id, v) });

  async function seed(): Promise<void> {
    for (let i = 0; i < PARTS; i++) {
      const aliases = ALIASED_PARTS.includes(i) ? [`Old Part ${i}`] : [];
      const descriptionSetBy = USER_DESCRIPTION_PARTS.includes(i) ? "user" : "model";
      const roleSetBy = USER_ROLE_PARTS.includes(i) ? "user" : "model";
      await sql`
        insert into public.parts (user_id, name, canonical_name, role_category, frequency, name_aliases,
                                  description, description_set_by, role_category_set_by, created_at)
        values (${fx.userId}, ${`Part ${i}`}, ${`part_${i}`}, 'MANAGER', 1, ${aliases}::text[],
                ${`A description of part ${i}, long enough to weigh something in the read.`},
                ${descriptionSetBy}, ${roleSetBy}, now() - make_interval(secs => ${PARTS - i}))
      `;
    }
    for (let i = 0; i < PERSONS; i++) {
      const aliases = ALIASED_PERSONS.includes(i) ? [`Old Person ${i}`] : [];
      await sql`
        insert into public.persons (user_id, name, canonical_name, kind, frequency, name_aliases)
        values (${fx.userId}, ${`Person ${i}`}, ${`person_${i}`}, 'person', ${PERSONS - i}, ${aliases}::text[])
      `;
    }
  }

  /** Rows and bytes of the roster's columns, all rows against the prefiltered ones. */
  async function readVolume(table: "parts" | "persons"): Promise<{ rows: number; bytes: number; kept: number; keptBytes: number }> {
    // The loaders' prefilters, arm for arm.
    const extra =
      table === "parts"
        ? sql`or role_category_set_by = 'user' or description_set_by = 'user'
              or (description is null and description_enc is not null)
              or (name is null and name_enc is not null) or (name_aliases is null and name_aliases_enc is not null)`
        : sql`or (name is null and name_enc is not null) or (name_aliases is null and name_aliases_enc is not null)`;
    const width =
      table === "parts"
        ? sql`coalesce(octet_length(name), 0) + coalesce(octet_length(name_enc), 0) + coalesce(octet_length(name_aliases::text), 0)
              + coalesce(octet_length(name_aliases_enc), 0) + coalesce(octet_length(description), 0) + coalesce(octet_length(description_enc), 0)`
        : sql`coalesce(octet_length(name), 0) + coalesce(octet_length(name_enc), 0) + coalesce(octet_length(name_aliases::text), 0)
              + coalesce(octet_length(name_aliases_enc), 0)`;
    const [row] = await sql<{ rows: number; bytes: number; kept: number; kept_bytes: number }[]>`
      select count(*)::int as rows, coalesce(sum(${width}), 0)::int as bytes,
             (count(*) filter (where k))::int as kept, coalesce(sum(${width}) filter (where k), 0)::int as kept_bytes
      from (select *, (name_aliases_enc is null or octet_length(name_aliases_enc) <> ${SEALED_EMPTY_ARRAY_BYTES} ${extra}) as k
            from ${sql(`public.${table}`)} where user_id = ${fx.userId}) t
    `;
    const r = row as { rows: number; bytes: number; kept: number; kept_bytes: number };
    return { rows: r.rows, bytes: r.bytes, kept: r.kept, keptBytes: r.kept_bytes };
  }

  beforeEach(async () => {
    fx = await seedUser();
    keyring = new Keyring({ kms: new FakeKms(), store: new FakeKeyStore() });
    await seed();
  }, HEAVY_TIMEOUT_MS);

  afterEach(async () => {
    await teardown(fx);
  }, HEAVY_TIMEOUT_MS);

  const expectedParts = () => {
    const userOwned = [...USER_ROLE_PARTS, ...USER_DESCRIPTION_PARTS].sort((a, b) => a - b);
    return [...userOwned, ...ALIASED_PARTS].map((i) => `Part ${i}`);
  };

  it("keeps the same parts roster, before sealing and after", { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const before = await loadPartsRoster(fx.userId, withKeys());
    expect(before.parts.map((p) => p.name)).toEqual(expectedParts());

    await sealUser(sql, keyring, fx.userId);
    const after = await loadPartsRoster(fx.userId, withKeys());
    expect(after).toEqual(before);
    expect(await loadPartsRoster(fx.userId, { enabled: false })).toEqual(before);
  });

  it("keeps the same persons roster, before sealing and after", { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const before = await loadPersonsRoster(fx.userId, withKeys());
    expect(before.map((p) => p.name)).toEqual(ALIASED_PERSONS.map((i) => `Person ${i}`));

    await sealUser(sql, keyring, fx.userId);
    expect(await loadPersonsRoster(fx.userId, withKeys())).toEqual(before);
    expect(await loadPersonsRoster(fx.userId, { enabled: false })).toEqual(before);
  });

  it("reads only the corrections once the rows are sealed", { timeout: HEAVY_TIMEOUT_MS }, async () => {
    await sealUser(sql, keyring, fx.userId);
    const parts = await readVolume("parts");
    const persons = await readVolume("persons");
    console.info(JSON.stringify({ measurement: "GOO-1130 roster read", parts, persons }));
    expect(parts.rows).toBe(PARTS);
    expect(parts.kept).toBe(ALIASED_PARTS.length + USER_DESCRIPTION_PARTS.length + USER_ROLE_PARTS.length);
    expect(persons.rows).toBe(PERSONS);
    expect(persons.kept).toBe(ALIASED_PERSONS.length);
  });

  /**
   * Replace one row's sealed aliases with a malformed copy shorter than a sealed `[]`: the format
   * byte and key version 1, as the CHECK requires, then a zero nonce and tag and no ciphertext.
   * 31 bytes (MIN_FIELD_BYTES), which no list ever seals to, and which does not open.
   */
  const MALFORMED = Buffer.concat([Buffer.from([0x01, 0x00, 0x01]), Buffer.alloc(28)]);
  async function truncateAliases(table: "parts" | "persons", name: string): Promise<void> {
    await sql.begin(async (tx) => {
      await tx`select set_config('app.seal_only', 'on', true)`;
      // parts_preserve_user_corrections puts back a part's sealed aliases otherwise (columns.ts).
      await tx`select set_config('app.part_corrections', 'rpc', true)`;
      await tx`update ${sql(`public.${table}`)} set name_aliases_enc = ${MALFORMED}
               where user_id = ${fx.userId} and name = ${name}`;
    });
  }

  it("still reads a row whose sealed aliases are malformed and short, and falls back to the plaintext", { timeout: HEAVY_TIMEOUT_MS }, async () => {
    await sealUser(sql, keyring, fx.userId);
    const parts = await loadPartsRoster(fx.userId, withKeys());
    const persons = await loadPersonsRoster(fx.userId, withKeys());
    // A truncated copy is shorter than a sealed [], so a `>` test would skip the row unread.
    expect(MALFORMED.length).toBeLessThan(SEALED_EMPTY_ARRAY_BYTES);
    await truncateAliases("parts", `Part ${ALIASED_PARTS[0]}`);
    await truncateAliases("persons", `Person ${ALIASED_PERSONS[0]}`);
    expect(await loadPartsRoster(fx.userId, withKeys())).toEqual(parts);
    expect(await loadPersonsRoster(fx.userId, withKeys())).toEqual(persons);
  });

  /** One row's `column` as a production sealed-only write leaves it: plaintext null, sealed copy set. */
  async function writeSealedOnly(table: "parts" | "persons", column: string, name: string, text: string): Promise<void> {
    const sealed = sealText(await keyring.currentKeys(fx.userId), { table, column }, text);
    // One statement setting both, as the sealed-only writes do; app.seal_only refuses a plaintext change.
    await sql`update ${sql(`public.${table}`)} set ${sql(column)} = null, ${sql(`${column}_enc`)} = ${sealed}
              where user_id = ${fx.userId} and name = ${name}`;
  }

  /** Whether loading the roster, in a scope of its own, tainted it. */
  const taintedBy = (load: () => Promise<unknown>): Promise<boolean> =>
    withTaintScope(async () => {
      await load();
      return isTainted();
    });

  it("opens a row with a field written sealed-only, though it is no correction, so the read still taints", { timeout: HEAVY_TIMEOUT_MS }, async () => {
    await sealUser(sql, keyring, fx.userId);
    const parts = await loadPartsRoster(fx.userId, withKeys());
    const persons = await loadPersonsRoster(fx.userId, withKeys());
    // In sync: nothing the rosters open differs from its plaintext.
    expect(await taintedBy(() => loadPartsRoster(fx.userId, withKeys()))).toBe(false);
    expect(await taintedBy(() => loadPersonsRoster(fx.userId, withKeys()))).toBe(false);

    // Part 0 and person 0 are neither corrected nor renamed: only their sealed-only field reads them.
    await writeSealedOnly("parts", "description", "Part 0", "a sealed-only description");
    expect(await taintedBy(() => loadPartsRoster(fx.userId, withKeys()))).toBe(true);
    expect(await loadPartsRoster(fx.userId, withKeys())).toEqual(parts);
    // persons.name, persons.name_aliases, parts.name and parts.name_aliases are NOT NULL, so no
    // write leaves them sealed-only yet: their arms of the prefilter wait for a migration that does.
    expect(await loadPersonsRoster(fx.userId, withKeys())).toEqual(persons);
  });
});
