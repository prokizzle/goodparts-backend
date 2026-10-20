import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AwsJsonError } from "../../crypto/aws-json.ts";
import { UserKeyRecordError } from "../../crypto/aws-adapters.ts";
import { KeyNotFoundError, KeyShreddedError } from "../../crypto/errors.ts";
import { seal, sealText } from "../../crypto/field.ts";
import { KeySet } from "../../crypto/keyset.ts";
import {
  isPermanentKeyFailure,
  KeyNotPreloadedError,
  keylessOpener,
  openerFor,
  resetOpenerReportsForTests,
  SealingKeysUnavailableError,
} from "../../sealing/opener.ts";
import { encodeHalfvec } from "../../vector-search.ts";
import { FIXED_DEK, USER_A, USER_B } from "../crypto/fakes.ts";

/**
 * The read side of sealing (decision 031 step 9, GOO-1030): a sealed value opens with the owner's
 * keys, an unsealed one reads as its plaintext, and a value that cannot be opened falls back to the
 * plaintext while the plaintext columns still exist.
 */

const SUMMARY = { table: "entries", column: "summary" } as const;
const THEMES = { table: "entries", column: "themes" } as const;
const VECTOR = { table: "entries", column: "embedding_1024" } as const;

let keysV1: KeySet;
let keysV2: KeySet;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  keysV1 = KeySet.fromDek(FIXED_DEK, USER_A, 1);
  keysV2 = KeySet.fromDek(FIXED_DEK, USER_A, 2);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  resetOpenerReportsForTests();
});
afterEach(() => warn.mockRestore());

/** A keysFor double that serves the versions it holds and counts its calls. */
function keyDeps(sets: KeySet[]) {
  const calls: [string, number][] = [];
  return {
    calls,
    deps: {
      enabled: true,
      keysFor: async (userId: string, version: number) => {
        calls.push([userId, version]);
        const found = sets.find((k) => k.userId === userId && k.version === version);
        if (!found) throw new KeyNotFoundError(version);
        return found;
      },
    },
  };
}

describe("openerFor", () => {
  it("opens sealed text, json and halfvec values with the owner's keys", async () => {
    const summary = sealText(keysV1, SUMMARY, "a synthetic summary");
    const themes = sealText(keysV1, THEMES, '["work", "rest"]');
    const vector = seal(keysV1, VECTOR, encodeHalfvec([1, -2, 0.5]));
    const { deps } = keyDeps([keysV1]);

    const opener = await openerFor(USER_A, [summary, themes, vector], deps);

    expect(opener.text(SUMMARY, summary, "stale plaintext")).toBe("a synthetic summary");
    expect(opener.json(THEMES, themes, null)).toEqual(["work", "rest"]);
    expect(Array.from(opener.vector(VECTOR, vector, null)!)).toEqual([1, -2, 0.5]);
    expect(opener.unreadable).toBe(0);
  });

  it("loads each key version the values name, once", async () => {
    const a = sealText(keysV1, SUMMARY, "one");
    const b = sealText(keysV2, SUMMARY, "two");
    const c = sealText(keysV2, SUMMARY, "three");
    const { deps, calls } = keyDeps([keysV1, keysV2]);

    const opener = await openerFor(USER_A, [a, b, c, null], deps);

    expect(calls).toEqual([
      [USER_A, 1],
      [USER_A, 2],
    ]);
    expect([a, b, c].map((f) => opener.text(SUMMARY, f, null))).toEqual(["one", "two", "three"]);
  });

  it("reads an unsealed value as its plaintext, without loading keys", async () => {
    const { deps, calls } = keyDeps([keysV1]);
    const opener = await openerFor(USER_A, [null], deps);

    expect(opener.text(SUMMARY, null, "plain")).toBe("plain");
    expect(opener.json(THEMES, null, ["plain"])).toEqual(["plain"]);
    expect(Array.from(opener.vector(VECTOR, null, encodeHalfvec([0.5]))!)).toEqual([0.5]);
    expect(opener.text(SUMMARY, null, null)).toBeNull();
    expect(calls).toEqual([]);
    expect(opener.unreadable).toBe(0);
  });

  it("falls back to the plaintext when the keys cannot be had, and counts what neither reads", async () => {
    const sealed = sealText(keysV1, SUMMARY, "secret");
    const { deps } = keyDeps([]);

    const opener = await openerFor(USER_A, [sealed], deps);

    expect(opener.text(SUMMARY, sealed, "plain copy")).toBe("plain copy");
    expect(opener.unreadable).toBe(0);
    expect(opener.text(SUMMARY, sealed, null)).toBeNull();
    expect(opener.unreadable).toBe(1);
    // Reported by code once, never by value.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
  });

  it("refuses another user's ciphertext: it fails authentication and the plaintext is used", async () => {
    const theirs = KeySet.fromDek(FIXED_DEK, USER_B, 1);
    const sealed = sealText(theirs, SUMMARY, "not yours");
    const { deps } = keyDeps([keysV1]);

    const opener = await openerFor(USER_A, [sealed], deps);

    expect(opener.text(SUMMARY, sealed, "own plaintext")).toBe("own plaintext");
    expect(opener.text(SUMMARY, sealed, null)).toBeNull();
    expect(opener.unreadable).toBe(1);
  });

  it("refuses a value sealed for another column", async () => {
    const sealed = sealText(keysV1, { table: "entries", column: "title" }, "a title");
    const { deps } = keyDeps([keysV1]);
    const opener = await openerFor(USER_A, [sealed], deps);
    expect(opener.text(SUMMARY, sealed, null)).toBeNull();
  });

  it("treats a malformed sealed json or vector as unreadable, never as a value", async () => {
    const json = sealText(keysV1, THEMES, "not json");
    const vector = seal(keysV1, VECTOR, Uint8Array.from([0, 9, 0, 0]));
    const { deps } = keyDeps([keysV1]);
    const opener = await openerFor(USER_A, [json, vector], deps);

    expect(opener.json(THEMES, json, null)).toBeNull();
    expect(opener.vector(VECTOR, vector, null)).toBeNull();
    expect(opener.unreadable).toBe(2);
  });

  it("opens nothing while sealing is off: the plaintext is the value", async () => {
    const sealed = sealText(keysV1, SUMMARY, "sealed");
    const keysFor = vi.fn();
    const opener = await openerFor(USER_A, [sealed], { enabled: false, keysFor });

    expect(opener.text(SUMMARY, sealed, "plain")).toBe("plain");
    expect(keysFor).not.toHaveBeenCalled();
  });

  it("does not load keys for a header it cannot read", async () => {
    const { deps, calls } = keyDeps([keysV1]);
    const garbage = Uint8Array.from([0x09, 0, 1]);
    const opener = await openerFor(USER_A, [garbage], deps);
    expect(calls).toEqual([]);
    expect(opener.text(SUMMARY, garbage, null)).toBeNull();
    expect(opener.unreadable).toBe(1);
  });

  it("falls back when a KeySet was zeroed after it was loaded", async () => {
    const sealed = sealText(keysV1, SUMMARY, "sealed");
    const { deps } = keyDeps([keysV1]);
    const opener = await openerFor(USER_A, [sealed], deps);
    keysV1.destroy();
    expect(opener.text(SUMMARY, sealed, "plain")).toBe("plain");
  });
});

describe("keylessOpener", () => {
  it("reads plaintext only", () => {
    const opener = keylessOpener();
    expect(opener.text(SUMMARY, Uint8Array.from([1, 2, 3]), "plain")).toBe("plain");
    expect(opener.text(SUMMARY, Uint8Array.from([1, 2, 3]), null)).toBeNull();
    expect(opener.unreadable).toBe(1);
  });
});

describe("strictKeys (GOO-1139): a key that may come back throws instead of falling back", () => {
  const failing = (err: Error) => ({
    enabled: true,
    strictKeys: true,
    keysFor: async () => {
      throw err;
    },
  });

  it("throws a content-free error for a failure that may pass", async () => {
    const sealed = sealText(keysV1, SUMMARY, "a sealed summary");
    const outage = new Error("connect ETIMEDOUT kms.example: arn:aws:kms:key/secret-detail");
    const thrown = await openerFor(USER_A, [sealed], failing(outage)).catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(SealingKeysUnavailableError);
    expect((thrown as Error).message).not.toMatch(/ETIMEDOUT|arn|secret/);
  });

  it("still falls back for a key that is gone for good: retrying could never open it", async () => {
    const sealed = sealText(keysV1, SUMMARY, "a sealed summary");
    for (const gone of [new KeyNotFoundError(1), new KeyShreddedError(), new KeyNotPreloadedError()]) {
      const opener = await openerFor(USER_A, [sealed], failing(gone));
      expect(opener.text(SUMMARY, sealed, "plain")).toBe("plain");
      expect(opener.unopened).toBe(1);
    }
  });

  it("is off by default: the same failure falls back to the plaintext", async () => {
    const sealed = sealText(keysV1, SUMMARY, "a sealed summary");
    const { strictKeys: _, ...lenient } = failing(new Error("ETIMEDOUT"));
    const opener = await openerFor(USER_A, [sealed], lenient);
    expect(opener.text(SUMMARY, sealed, "plain")).toBe("plain");
  });
});

describe("isPermanentKeyFailure (GOO-1139 review)", () => {
  it("reads a key that is gone, a damaged record and a refused request as permanent", () => {
    for (const err of [
      new KeyNotFoundError(1),
      new KeyShreddedError(),
      new KeyNotPreloadedError(),
      new UserKeyRecordError("version missing"),
      new AwsJsonError("kms", "Decrypt", 400, "InvalidCiphertextException"),
      new AwsJsonError("kms", "Decrypt", 400, "AccessDeniedException"),
      new AwsJsonError("dynamodb", "GetItem", 400, "ResourceNotFoundException"),
    ]) {
      expect(isPermanentKeyFailure(err), err.message).toBe(true);
    }
  });

  it("reads throttling, a server fault and a network fault as passing", () => {
    for (const err of [
      new AwsJsonError("kms", "Decrypt", 400, "ThrottlingException"),
      new AwsJsonError("dynamodb", "GetItem", 400, "ProvisionedThroughputExceededException"),
      new AwsJsonError("kms", "Decrypt", 429, null),
      new AwsJsonError("kms", "Decrypt", 500, "KMSInternalException"),
      new AwsJsonError("kms", "Decrypt", 503, "DependencyTimeoutException"),
      // Stale credentials and a slow request are the caller's state, not the request's.
      new AwsJsonError("kms", "Decrypt", 400, "ExpiredTokenException"),
      new AwsJsonError("dynamodb", "GetItem", 400, "UnrecognizedClientException"),
      new AwsJsonError("kms", "Decrypt", 400, "InvalidSignatureException"),
      new AwsJsonError("dynamodb", "GetItem", 408, "RequestTimeout"),
      new Error("connect ETIMEDOUT"),
    ]) {
      expect(isPermanentKeyFailure(err), err.message).toBe(false);
    }
  });
});

