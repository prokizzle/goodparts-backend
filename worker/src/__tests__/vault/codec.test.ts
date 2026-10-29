import { describe, expect, it } from "vitest";
import { AwsJsonError } from "../../crypto/aws-json.ts";
import { Keyring } from "../../crypto/keyring.ts";
import { sealText } from "../../crypto/field.ts";
import {
  createSealedCodec,
  exportCodecFor,
  type FieldCodec,
  openRows,
  plaintextCodec,
  sealingOffCodec,
  type RowShape,
} from "../../vault/codec.ts";
import { VaultHttpError } from "../../vault/errors.ts";
import { FakeKeyStore, FakeKms, USER_A, USER_B } from "../crypto/fakes.ts";

const SECRET_TEXT = "a synthetic sentence that must stay inside the response";

function rig() {
  const kms = new FakeKms();
  const store = new FakeKeyStore();
  const keyring = new Keyring({ kms, store });
  return { kms, store, keyring, codec: createSealedCodec(keyring) };
}

async function sealFor(keyring: Keyring, userId: string, table: string, column: string, text: string) {
  const keys = await keyring.currentKeys(userId);
  return `\\x${sealText(keys, { table, column }, text).toString("hex")}`;
}

async function caught(promise: Promise<unknown>): Promise<VaultHttpError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof VaultHttpError) return err;
    throw err;
  }
  throw new Error("expected a VaultHttpError");
}

describe("plaintextCodec", () => {
  it("returns the plaintext as it came, whatever its type", async () => {
    for (const plaintext of ["text", null, ["a", "b"], { k: 1 }, 3]) {
      await expect(
        plaintextCodec.openField({ table: "entries", column: "title", userId: USER_A, plaintext }),
      ).resolves.toEqual(plaintext);
    }
  });

  it("ignores a sealed value: it has no keys", async () => {
    await expect(
      plaintextCodec.openField({ table: "entries", column: "title", userId: USER_A, plaintext: "p", sealed: "\\x01" }),
    ).resolves.toBe("p");
  });
});

describe("sealedCodec (tests only: _enc columns arrive with step 5)", () => {
  it("opens a value sealed for the same user, table and column, and prefers it over plaintext", async () => {
    const { keyring, codec } = rig();
    const sealed = await sealFor(keyring, USER_A, "entries", "transcript", SECRET_TEXT);
    await expect(
      codec.openField({ table: "entries", column: "transcript", userId: USER_A, plaintext: "stale", sealed }),
    ).resolves.toBe(SECRET_TEXT);
  });

  it("falls back to plaintext when there is no sealed value", async () => {
    const { codec } = rig();
    for (const sealed of [undefined, null]) {
      await expect(
        codec.openField({ table: "entries", column: "transcript", userId: USER_A, plaintext: "plain", sealed }),
      ).resolves.toBe("plain");
    }
  });

  it("decodes a json column after opening", async () => {
    const { keyring, codec } = rig();
    const sealed = await sealFor(keyring, USER_A, "entries", "themes", JSON.stringify(["calm", "work"]));
    await expect(
      codec.openField({
        table: "entries",
        column: "themes",
        userId: USER_A,
        plaintext: null,
        sealed,
        encoding: "json",
      }),
    ).resolves.toEqual(["calm", "work"]);
  });

  it("fails with 500 decrypt_failed for another user, without leaking", async () => {
    const { keyring, codec } = rig();
    const sealed = await sealFor(keyring, USER_A, "entries", "transcript", SECRET_TEXT);
    await keyring.currentKeys(USER_B);
    const err = await caught(
      codec.openField({ table: "entries", column: "transcript", userId: USER_B, plaintext: null, sealed }),
    );
    expect([err.status, err.code]).toEqual([500, "decrypt_failed"]);
    expect(`${err.message} ${err.stack}`).not.toContain(SECRET_TEXT);
  });

  it.each([
    ["column", "entries", "summary"],
    ["table", "parts", "transcript"],
  ])("fails with 500 decrypt_failed under the wrong %s AAD", async (_label, table, column) => {
    const { keyring, codec } = rig();
    const sealed = await sealFor(keyring, USER_A, "entries", "transcript", SECRET_TEXT);
    const err = await caught(codec.openField({ table, column, userId: USER_A, plaintext: null, sealed }));
    expect([err.status, err.code]).toEqual([500, "decrypt_failed"]);
  });

  it("fails with 500 decrypt_failed when the row's key_version disagrees with the header", async () => {
    const { keyring, codec } = rig();
    const sealed = await sealFor(keyring, USER_A, "entries", "transcript", SECRET_TEXT);
    const err = await caught(
      codec.openField({ table: "entries", column: "transcript", userId: USER_A, plaintext: null, sealed, keyVersion: 2 }),
    );
    expect(err.code).toBe("decrypt_failed");
  });

  it.each(["01ab", "\\xzz", "\\x0", "", "\\x"])("fails with decrypt_failed on a malformed bytea %j", async (sealed) => {
    const { codec } = rig();
    const err = await caught(
      codec.openField({ table: "entries", column: "transcript", userId: USER_A, plaintext: null, sealed }),
    );
    expect(err.code).toBe("decrypt_failed");
  });

  it("fails with decrypt_failed for a user with no key", async () => {
    const { codec } = rig();
    const header = "\\x010001" + "00".repeat(12 + 16);
    const err = await caught(
      codec.openField({ table: "entries", column: "transcript", userId: USER_B, plaintext: null, sealed: header }),
    );
    expect(err.code).toBe("decrypt_failed");
  });

  it("answers 410 gone for a crypto-shredded user", async () => {
    const { keyring, codec } = rig();
    const sealed = await sealFor(keyring, USER_A, "entries", "transcript", SECRET_TEXT);
    await keyring.shred(USER_A);
    const err = await caught(
      codec.openField({ table: "entries", column: "transcript", userId: USER_A, plaintext: null, sealed }),
    );
    expect([err.status, err.code]).toEqual([410, "gone"]);
  });
});

const ENTRY_SHAPE: RowShape = {
  table: "entries",
  text: ["title", "summary"],
  json: ["themes"],
  embeds: {
    entry_parts: { table: "entry_parts", text: ["quote"], embeds: { parts: { table: "parts", text: ["name"] } } },
  },
};

describe("openRows", () => {
  it("runs every declared content column, at every depth, through the codec", async () => {
    const seen: string[] = [];
    const upper: FieldCodec = {
      async openField({ table, column, plaintext }) {
        seen.push(`${table}.${column}`);
        return typeof plaintext === "string" ? plaintext.toUpperCase() : plaintext;
      },
    };
    const rows = [
      {
        id: "e1",
        title: "t",
        summary: null,
        themes: ["x"],
        status: "done",
        entry_parts: [{ quote: "q", sentiment: 1, parts: { name: "n", role_category: "manager" } }, { quote: "r", parts: null }],
      },
    ];
    const out = await openRows(upper, ENTRY_SHAPE, USER_A, rows);
    expect(out).toEqual([
      {
        id: "e1",
        title: "T",
        summary: null,
        themes: ["x"],
        status: "done",
        entry_parts: [{ quote: "Q", sentiment: 1, parts: { name: "N", role_category: "manager" } }, { quote: "R", parts: null }],
      },
    ]);
    expect(seen.sort()).toEqual(
      ["entries.themes", "entries.title", "entries.summary", "entry_parts.quote", "entry_parts.quote", "parts.name"].sort(),
    );
  });

  it("does not mutate its input", async () => {
    const rows = [{ id: "e1", title: "t", entry_parts: [{ quote: "q", parts: { name: "n" } }] }];
    const before = JSON.stringify(rows);
    await openRows(plaintextCodec, ENTRY_SHAPE, USER_A, rows);
    expect(JSON.stringify(rows)).toBe(before);
  });

  it("opens sealed siblings and strips *_enc and key_version from the output", async () => {
    const { keyring, codec } = rig();
    const sealed = await sealFor(keyring, USER_A, "entries", "title", SECRET_TEXT);
    const out = await openRows(codec, ENTRY_SHAPE, USER_A, [{ id: "e1", title: null, title_enc: sealed, key_version: 1 }]);
    expect(out).toEqual([{ id: "e1", title: SECRET_TEXT }]);
  });

  it("opens a single row object as well as a list", async () => {
    const out = await openRows(plaintextCodec, ENTRY_SHAPE, USER_A, { id: "e1", title: "t" });
    expect(out).toEqual({ id: "e1", title: "t" });
  });

  it("propagates the codec's refusal", async () => {
    const failing: FieldCodec = {
      async openField() {
        throw new VaultHttpError(500, "decrypt_failed");
      },
    };
    await expect(openRows(failing, ENTRY_SHAPE, USER_A, [{ title: "t" }])).rejects.toBeInstanceOf(VaultHttpError);
  });
});

describe("exportCodecFor (GOO-1153)", () => {
  it("is the sealing-off codec while sealing is off, and builds no keyring", () => {
    let built = 0;
    expect(
      exportCodecFor(false, () => {
        built++;
        return rig().keyring;
      }),
    ).toBe(sealingOffCodec);
    expect(built).toBe(0);
  });

  it("while sealing is off, passes plaintext through but refuses 503 for a sealed value with none beside it (Copilot on #1253)", async () => {
    const codec = exportCodecFor(false, () => rig().keyring);
    await expect(codec.openField({ table: "entries", column: "title", userId: USER_A, plaintext: "p", sealed: "\\x01" })).resolves.toBe("p");
    await expect(codec.openField({ table: "entries", column: "title", userId: USER_A, plaintext: null })).resolves.toBeNull();
    // Since P4 the vault selects only the sealed column: without keys it cannot answer, and a 200
    // with the field null would show the user an empty entry.
    const refusal = await codec
      .openField({ table: "entries", column: "title", userId: USER_A, plaintext: null, sealed: "\\x01" })
      .catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(VaultHttpError);
    expect(refusal).toMatchObject({ status: 503, code: "upstream_unavailable" });
  });

  it("opens sealed values under the caller's key while sealing is on", async () => {
    const { keyring } = rig();
    const sealed = await sealFor(keyring, USER_A, "entries", "summary", SECRET_TEXT);
    const codec = exportCodecFor(true, () => keyring);
    await expect(
      codec.openField({ table: "entries", column: "summary", userId: USER_A, plaintext: null, sealed }),
    ).resolves.toBe(SECRET_TEXT);
  });
});

describe("sealedCodec when the keys cannot be had (GOO-1153)", () => {
  /** A key store whose reads fail with `err`, after the value was sealed. */
  async function failingAfterSeal(err: Error) {
    const kms = new FakeKms();
    const store = new FakeKeyStore();
    const sealer = new Keyring({ kms, store });
    const sealed = await sealFor(sealer, USER_A, "entries", "summary", SECRET_TEXT);
    const reader = new Keyring({
      kms,
      store: Object.assign(Object.create(store), {
        get: async () => {
          throw err;
        },
      }),
    });
    return { codec: createSealedCodec(reader), sealed };
  }

  it("answers 503 for a failure that may pass, so the caller retries rather than reads it as unreadable", async () => {
    const { codec, sealed } = await failingAfterSeal(new AwsJsonError("dynamodb", "GetItem", 500, "InternalServerError"));
    const err = await caught(codec.openField({ table: "entries", column: "summary", userId: USER_A, plaintext: null, sealed }));
    expect([err.status, err.code]).toEqual([503, "upstream_unavailable"]);
  });

  it("is decrypt_failed for a refusal no retry mends", async () => {
    const { codec, sealed } = await failingAfterSeal(new AwsJsonError("kms", "Decrypt", 400, "AccessDeniedException"));
    const err = await caught(codec.openField({ table: "entries", column: "summary", userId: USER_A, plaintext: null, sealed }));
    expect([err.status, err.code]).toEqual([500, "decrypt_failed"]);
  });

  it("is decrypt_failed for a header that is not a field's", async () => {
    const { codec } = rig();
    const err = await caught(codec.openField({ table: "entries", column: "summary", userId: USER_A, plaintext: null, sealed: "\\x09" }));
    expect([err.status, err.code]).toEqual([500, "decrypt_failed"]);
  });
});

