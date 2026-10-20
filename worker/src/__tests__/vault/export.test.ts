import { describe, expect, it } from "vitest";
import { sealText } from "../../crypto/field.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { createSealedCodec, plaintextCodec } from "../../vault/codec.ts";
import { VaultHttpError } from "../../vault/errors.ts";
import { openExport } from "../../vault/export.ts";
import { FakeKeyStore, FakeKms, USER_A, USER_B } from "../crypto/fakes.ts";

/**
 * GOO-1153: the vault opens the sealed values of export_account_data_sealed()'s document under the
 * caller's key, so a sealed-only value (plaintext null) exports as what it holds. The document that
 * leaves has no `_enc` key and no key_version: export_account_data()'s shape. Synthetic names only.
 */

function rig() {
  const store = new FakeKeyStore();
  const keyring = new Keyring({ kms: new FakeKms(), store });
  return { keyring, store, codec: createSealedCodec(keyring) };
}

async function sealFor(keyring: Keyring, userId: string, table: string, column: string, text: string) {
  const keys = await keyring.currentKeys(userId);
  return `\\x${sealText(keys, { table, column }, text).toString("hex")}`;
}

describe("openExport", () => {
  it("opens each section's sealed values and strips the siblings and key_version", async () => {
    const { keyring, codec } = rig();
    const doc = {
      format: "goodparts-account-export",
      format_version: 1,
      account: { id: USER_A },
      profile: { display_name: "Quillon profile" },
      entries: [
        {
          id: "e1",
          summary: null,
          summary_enc: await sealFor(keyring, USER_A, "entries", "summary", "A sealed-only summary."),
          themes: null,
          themes_enc: await sealFor(keyring, USER_A, "entries", "themes", '["rest","work"]'),
          title: "Plain title",
          key_version: 1,
        },
      ],
      parts: [{ id: "p1", name: "Plain Critic", name_enc: await sealFor(keyring, USER_A, "parts", "name", "Plain Critic"), key_version: 1 }],
      forecast: { user_id: USER_A, mood_trajectory: null, mood_trajectory_enc: await sealFor(keyring, USER_A, "forecasts", "mood_trajectory", "steady"), key_version: 1 },
      memory: null,
      reflections: [{ id: "r1", body: "unsealed" }],
    };

    const { document, unreadable } = await openExport(codec, USER_A, doc);

    expect(unreadable).toEqual([]);
    expect(document).toEqual({
      format: "goodparts-account-export",
      format_version: 1,
      account: { id: USER_A },
      profile: { display_name: "Quillon profile" },
      entries: [{ id: "e1", summary: "A sealed-only summary.", themes: ["rest", "work"], title: "Plain title" }],
      parts: [{ id: "p1", name: "Plain Critic" }],
      forecast: { user_id: USER_A, mood_trajectory: "steady" },
      memory: null,
      reflections: [{ id: "r1", body: "unsealed" }],
    });
  });

  it("opens a merge snapshot and the rows in it, each under its own table", async () => {
    const { keyring, codec } = rig();
    const snapshot = {
      primary: { id: "p1", name: "Plain Critic", name_enc: await sealFor(keyring, USER_A, "parts", "name", "Sealed Critic"), key_version: 1 },
      secondary: { id: "p2", name: null, name_enc: await sealFor(keyring, USER_A, "parts", "name", "Sealed Exile"), key_version: 1 },
      entry_parts: [{ id: "ep1", quote: null, quote_enc: await sealFor(keyring, USER_A, "entry_parts", "quote", "a quote"), key_version: 1 }],
      relationships: [{ id: "r1", evidence: null, evidence_enc: await sealFor(keyring, USER_A, "part_relationships", "evidence", "seen together"), key_version: 1 }],
      visits: ["v1"],
    };
    const doc = {
      part_merge_history: [
        {
          id: "m1",
          snapshot: null,
          snapshot_enc: await sealFor(keyring, USER_A, "part_merge_history", "snapshot", JSON.stringify(snapshot)),
          key_version: 1,
        },
      ],
    };

    const { document, unreadable } = await openExport(codec, USER_A, doc);

    expect(unreadable).toEqual([]);
    expect(document).toEqual({
      part_merge_history: [
        {
          id: "m1",
          snapshot: {
            primary: { id: "p1", name: "Sealed Critic" },
            secondary: { id: "p2", name: "Sealed Exile" },
            entry_parts: [{ id: "ep1", quote: "a quote" }],
            relationships: [{ id: "r1", evidence: "seen together" }],
            visits: ["v1"],
          },
        },
      ],
    });
  });

  it("falls back to the plaintext for a value that does not open", async () => {
    const { keyring, codec } = rig();
    // Sealed for another user: it does not authenticate under the caller's key.
    const doc = { entries: [{ id: "e1", title: "Plain title", title_enc: await sealFor(keyring, USER_B, "entries", "title", "x"), key_version: 1 }] };

    const { document, unreadable } = await openExport(codec, USER_A, doc);

    expect(document).toEqual({ entries: [{ id: "e1", title: "Plain title" }] });
    expect(unreadable).toEqual([]);
  });

  it("names a value that does not open and has no plaintext, never passing it off as empty", async () => {
    const { keyring, codec } = rig();
    const doc = {
      entries: [{ id: "e1", summary: null, summary_enc: await sealFor(keyring, USER_B, "entries", "summary", "x"), key_version: 1 }],
      memory: { user_id: USER_A, summary: null, summary_enc: "\\x0100", key_version: 1 },
      part_merge_history: [
        {
          id: "m1",
          snapshot: { primary: { id: "p1", name: null, name_enc: "\\x0100", key_version: 1 } },
        },
      ],
    };

    const { document, unreadable } = await openExport(codec, USER_A, doc);

    expect(document).toEqual({
      entries: [{ id: "e1", summary: null }],
      memory: { user_id: USER_A, summary: null },
      part_merge_history: [{ id: "m1", snapshot: { primary: { id: "p1", name: null } } }],
    });
    expect(unreadable).toEqual([
      { section: "entries", id: "e1", column: "summary", reason: "does_not_open" },
      { section: "memory", id: USER_A, column: "summary", reason: "does_not_open" },
      { section: "part_merge_history", id: "m1", column: "snapshot.primary.name", reason: "does_not_open" },
    ]);
  });

  it("lets a crypto-shredded account's 410 through: there is no export to give", async () => {
    const { keyring, codec } = rig();
    const sealed = await sealFor(keyring, USER_A, "entries", "summary", "x");
    await keyring.shred(USER_A);
    const err = await openExport(codec, USER_A, { entries: [{ id: "e1", summary: null, summary_enc: sealed, key_version: 1 }] }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(VaultHttpError);
    expect((err as VaultHttpError).status).toBe(410);
  });

  it("fails the export when the keys cannot be had for now, never marking those values unreadable", async () => {
    const codec = {
      async openField() {
        throw new VaultHttpError(503, "upstream_unavailable");
      },
    };
    const err = await openExport(codec, USER_A, { entries: [{ id: "e1", summary: null, summary_enc: "\\x01", key_version: 1 }] }).catch(
      (e: unknown) => e,
    );
    expect((err as VaultHttpError).status).toBe(503);
  });

  it("names a sealed-only value even with sealing off, when nothing can open it", async () => {
    // plaintextCodec ignores the sealed copy: a sealed-only value comes back null.
    const doc = { entries: [{ id: "e1", summary: null, summary_enc: "\\x01", key_version: 1 }] };
    const { document, unreadable } = await openExport(plaintextCodec, USER_A, doc);
    expect(document).toEqual({ entries: [{ id: "e1", summary: null }] });
    expect(unreadable).toEqual([{ section: "entries", id: "e1", column: "summary", reason: "does_not_open" }]);
  });

  it("names a merge snapshot that does not open when its plaintext is only the SQL's empty placeholder", async () => {
    const codec = {
      async openField() {
        throw new VaultHttpError(500, "decrypt_failed");
      },
    };
    const doc = { part_merge_history: [{ id: "m1", snapshot: {}, snapshot_enc: "\\x01", key_version: 1 }] };
    const { document, unreadable } = await openExport(codec, USER_A, doc);
    expect(document).toEqual({ part_merge_history: [{ id: "m1", snapshot: null }] });
    expect(unreadable).toEqual([{ section: "part_merge_history", id: "m1", column: "snapshot", reason: "does_not_open" }]);
  });

  it("names a sealed-only merge snapshot with sealing off, the SQL's empty placeholder exported as null", async () => {
    const doc = { part_merge_history: [{ id: "m1", snapshot: {}, snapshot_enc: "\\x01", key_version: 1 }] };
    const { document, unreadable } = await openExport(plaintextCodec, USER_A, doc);
    expect(document).toEqual({ part_merge_history: [{ id: "m1", snapshot: null }] });
    expect(unreadable).toEqual([{ section: "part_merge_history", id: "m1", column: "snapshot", reason: "does_not_open" }]);
  });

  it("keeps a merge snapshot that opens to an empty object", async () => {
    const { keyring, codec } = rig();
    const doc = {
      part_merge_history: [
        { id: "m1", snapshot: {}, snapshot_enc: await sealFor(keyring, USER_A, "part_merge_history", "snapshot", "{}"), key_version: 1 },
      ],
    };
    const { document, unreadable } = await openExport(codec, USER_A, doc);
    expect(document).toEqual({ part_merge_history: [{ id: "m1", snapshot: {} }] });
    expect(unreadable).toEqual([]);
  });

  it("exports an empty merge snapshot with no sealed copy as it is", async () => {
    const { codec } = rig();
    const { document, unreadable } = await openExport(codec, USER_A, { part_merge_history: [{ id: "m1", snapshot: {} }] });
    expect(document).toEqual({ part_merge_history: [{ id: "m1", snapshot: {} }] });
    expect(unreadable).toEqual([]);
  });

  it("keeps a plaintext empty payload whose sealed copy does not open, and names nothing", async () => {
    const codec = {
      async openField() {
        throw new VaultHttpError(500, "decrypt_failed");
      },
    };
    const doc = { prompts: [{ id: "q1", payload: {}, payload_enc: "\\x01", key_version: 1 }] };
    const { document, unreadable } = await openExport(codec, USER_A, doc);
    expect(document).toEqual({ prompts: [{ id: "q1", payload: {} }] });
    expect(unreadable).toEqual([]);
  });

  it("with the plaintext codec, exports the plaintext and still strips the siblings", async () => {
    const doc = { entries: [{ id: "e1", title: "Plain title", title_enc: "\\x01", key_version: 1 }] };
    const { document } = await openExport(plaintextCodec, USER_A, doc);
    expect(document).toEqual({ entries: [{ id: "e1", title: "Plain title" }] });
  });

  it("does not change the document it is given", async () => {
    const doc = { entries: [{ id: "e1", title: "t", title_enc: "\\x01", key_version: 1 }] };
    const before = JSON.stringify(doc);
    await openExport(plaintextCodec, USER_A, doc);
    expect(JSON.stringify(doc)).toBe(before);
  });
});
