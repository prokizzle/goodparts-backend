import { describe, expect, it, vi } from "vitest";
import { createDynamoKeyStore, createKmsPort, parseUserKeyItem, UserKeyRecordError } from "../../crypto/aws-adapters.ts";
import { type AwsJsonCall, AwsJsonError, awsErrorType, createAwsJsonClient, type FetchLike } from "../../crypto/aws-json.ts";
import { Keyring } from "../../crypto/keyring.ts";
import type { CachedCredentials } from "../../llm/aws-credentials.ts";
import { USER_A } from "./fakes.ts";

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const KEY32 = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

function creds(): CachedCredentials {
  const fn = (async () => ({ accessKeyId: "AKIATEST", secretAccessKey: "test-secret" })) as CachedCredentials;
  fn.invalidate = vi.fn();
  return fn;
}

function response(status: number, body: unknown, errorType: string | null = null) {
  return {
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    headers: { get: (name: string) => (name === "x-amzn-errortype" ? errorType : null) },
  };
}

describe("AWS JSON client", () => {
  it("signs a KMS call with the JSON 1.1 target and sends it to the regional host only", async () => {
    const fetch = vi.fn<FetchLike>(async () => response(200, { ok: true }));
    const call = createAwsJsonClient({ credentials: creds(), fetch, now: () => new Date("2026-10-10T00:00:00Z") });
    await expect(call("kms", "Decrypt", { a: 1 })).resolves.toEqual({ ok: true });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("https://kms.us-east-1.amazonaws.com/");
    expect(init?.headers["x-amz-target"]).toBe("TrentService.Decrypt");
    expect(init?.headers["content-type"]).toBe("application/x-amz-json-1.1");
    expect(init?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIATEST\/20261010\/us-east-1\/kms\/aws4_request/);
    expect(init?.body).toBe('{"a":1}');
  });

  it("uses DynamoDB's JSON 1.0 protocol", async () => {
    const fetch = vi.fn<FetchLike>(async () => response(200, {}));
    await createAwsJsonClient({ credentials: creds(), fetch })("dynamodb", "GetItem", {});
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe("https://dynamodb.us-east-1.amazonaws.com/");
    expect(init?.headers["x-amz-target"]).toBe("DynamoDB_20120810.GetItem");
    expect(init?.headers["content-type"]).toBe("application/x-amz-json-1.0");
  });

  it("reports the error type and status, never the body", async () => {
    const fetch = vi.fn<FetchLike>(async () =>
      response(400, { __type: "com.amazonaws.kms#InvalidCiphertextException", message: "echo of a synthetic secret" }),
    );
    const err = (await createAwsJsonClient({ credentials: creds(), fetch })("kms", "Decrypt", {}).catch((e: unknown) => e)) as AwsJsonError;
    expect(err).toBeInstanceOf(AwsJsonError);
    expect(err.type).toBe("InvalidCiphertextException");
    expect(err.status).toBe(400);
    expect(String(err.message)).not.toContain("synthetic secret");
  });

  it("refreshes stale credentials once and retries", async () => {
    const c = creds();
    const fetch = vi
      .fn<FetchLike>()
      .mockResolvedValueOnce(response(400, {}, "ExpiredTokenException:http://internal"))
      .mockResolvedValueOnce(response(200, { ok: 1 }));
    await expect(createAwsJsonClient({ credentials: c, fetch })("kms", "Decrypt", {})).resolves.toEqual({ ok: 1 });
    expect(c.invalidate).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors", async () => {
    const c = creds();
    const fetch = vi.fn<FetchLike>(async () => response(400, {}, "AccessDeniedException"));
    await expect(createAwsJsonClient({ credentials: c, fetch })("kms", "Decrypt", {})).rejects.toMatchObject({
      type: "AccessDeniedException",
    });
    expect(c.invalidate).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("gives every call a deadline, so a stalled endpoint cannot hold its caller", async () => {
    const fetch: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    const started = Date.now();
    await expect(createAwsJsonClient({ credentials: creds(), fetch, timeoutMs: 30 })("kms", "Decrypt", {})).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("reads the error type from the header or the body", () => {
    expect(awsErrorType("ConditionalCheckFailedException:http://x", "")).toBe("ConditionalCheckFailedException");
    expect(awsErrorType(null, '{"__type":"com.amazonaws.dynamodb.v20120810#ResourceNotFoundException"}')).toBe(
      "ResourceNotFoundException",
    );
    expect(awsErrorType(null, "not json")).toBeNull();
  });
});

describe("KMS port", () => {
  it("asks for an AES-256 key under the content key and its encryption context", async () => {
    const call = vi.fn<AwsJsonCall>(async () => ({ Plaintext: b64(KEY32), CiphertextBlob: b64(new Uint8Array([9, 9])) }));
    const kms = createKmsPort(call);
    const context = { app: "goodparts", purpose: "user-dek", user_id: USER_A } as const;
    const { plaintext, wrapped } = await kms.generateDataKey(context);
    expect([...plaintext]).toEqual([...KEY32]);
    expect([...wrapped]).toEqual([9, 9]);
    expect(call).toHaveBeenCalledWith("kms", "GenerateDataKey", {
      KeyId: "alias/goodparts-content",
      KeySpec: "AES_256",
      EncryptionContext: context,
    });
  });

  it("pins the key id and context on Decrypt", async () => {
    const call = vi.fn<AwsJsonCall>(async () => ({ Plaintext: b64(KEY32) }));
    const context = { app: "goodparts", purpose: "user-dek", user_id: USER_A } as const;
    await createKmsPort(call).decrypt(new Uint8Array([1, 2]), context);
    expect(call).toHaveBeenCalledWith("kms", "Decrypt", {
      KeyId: "alias/goodparts-content",
      CiphertextBlob: b64(new Uint8Array([1, 2])),
      EncryptionContext: context,
    });
  });

  it("refuses a data key of the wrong length", async () => {
    const call = vi.fn<AwsJsonCall>(async () => ({ Plaintext: b64(new Uint8Array(16)) }));
    await expect(
      createKmsPort(call).decrypt(new Uint8Array([1]), { app: "goodparts", purpose: "user-dek", user_id: USER_A }),
    ).rejects.toBeInstanceOf(UserKeyRecordError);
  });
});

describe("DynamoDB key store", () => {
  const active = {
    user_id: { S: USER_A },
    status: { S: "active" },
    current_version: { N: "1" },
    wrapped_deks: { M: { "1": { B: b64(new Uint8Array([7])) } } },
  };

  it("reads strongly consistent, by user id", async () => {
    const call = vi.fn<AwsJsonCall>(async () => ({ Item: active }));
    const record = await createDynamoKeyStore(call).get(USER_A);
    expect(call).toHaveBeenCalledWith("dynamodb", "GetItem", {
      TableName: "goodparts-user-keys",
      Key: { user_id: { S: USER_A } },
      ConsistentRead: true,
    });
    expect(record?.status).toBe("active");
    expect(record?.currentVersion).toBe(1);
    expect([...(record?.wrappedDeks.get(1) ?? [])]).toEqual([7]);
  });

  it("returns null for a user id never written", async () => {
    await expect(createDynamoKeyStore(vi.fn<AwsJsonCall>(async () => ({}))).get(USER_A)).resolves.toBeNull();
  });

  it("creates only where no item exists, tombstones included", async () => {
    const call = vi.fn<AwsJsonCall>(async () => ({}));
    await expect(createDynamoKeyStore(call).createIfAbsent(USER_A, new Uint8Array([7]))).resolves.toBe(true);
    expect(call).toHaveBeenCalledWith("dynamodb", "PutItem", {
      TableName: "goodparts-user-keys",
      Item: active,
      ConditionExpression: "attribute_not_exists(user_id)",
    });
  });

  it("answers false when the conditional create loses", async () => {
    const call = vi.fn<AwsJsonCall>(async () => {
      throw new AwsJsonError("dynamodb", "PutItem", 400, "ConditionalCheckFailedException");
    });
    await expect(createDynamoKeyStore(call).createIfAbsent(USER_A, new Uint8Array([7]))).resolves.toBe(false);
  });

  it("rethrows any other create failure", async () => {
    const call = vi.fn<AwsJsonCall>(async () => {
      throw new AwsJsonError("dynamodb", "PutItem", 400, "AccessDeniedException");
    });
    await expect(createDynamoKeyStore(call).createIfAbsent(USER_A, new Uint8Array([7]))).rejects.toBeInstanceOf(AwsJsonError);
  });

  it("tombstones with one UpdateItem that removes every wrap", async () => {
    const call = vi.fn<AwsJsonCall>(async () => ({}));
    await createDynamoKeyStore(call).markDeleted(USER_A);
    expect(call).toHaveBeenCalledWith("dynamodb", "UpdateItem", {
      TableName: "goodparts-user-keys",
      Key: { user_id: { S: USER_A } },
      UpdateExpression: "SET #status = :deleted, current_version = :zero REMOVE wrapped_deks",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":deleted": { S: "deleted" }, ":zero": { N: "0" } },
    });
  });

  it("rotates with one UpdateItem, only on an active record still on the version read (GOO-1136)", async () => {
    const call = vi.fn<AwsJsonCall>(async () => ({}));
    await expect(createDynamoKeyStore(call).addVersion(USER_A, 1, 2, KEY32)).resolves.toBe(true);
    expect(call).toHaveBeenCalledWith("dynamodb", "UpdateItem", {
      TableName: "goodparts-user-keys",
      Key: { user_id: { S: USER_A } },
      UpdateExpression: "SET current_version = :to, wrapped_deks.#to = :wrap",
      ConditionExpression: "#status = :active AND current_version = :from AND attribute_not_exists(wrapped_deks.#to)",
      ExpressionAttributeNames: { "#status": "status", "#to": "2" },
      ExpressionAttributeValues: {
        ":active": { S: "active" },
        ":from": { N: "1" },
        ":to": { N: "2" },
        ":wrap": { B: b64(KEY32) },
      },
    });
  });

  it("retires one old wrap, never the current one and never on a tombstone (GOO-1136)", async () => {
    const call = vi.fn<AwsJsonCall>(async () => ({}));
    await expect(createDynamoKeyStore(call).removeVersion(USER_A, 1)).resolves.toBe(true);
    expect(call).toHaveBeenCalledWith("dynamodb", "UpdateItem", {
      TableName: "goodparts-user-keys",
      Key: { user_id: { S: USER_A } },
      UpdateExpression: "REMOVE wrapped_deks.#v",
      ConditionExpression: "#status = :active AND current_version > :v",
      ExpressionAttributeNames: { "#status": "status", "#v": "1" },
      ExpressionAttributeValues: { ":active": { S: "active" }, ":v": { N: "1" } },
    });
  });

  it("answers false when a rotation's or retirement's condition fails, and throws anything else", async () => {
    const refused = vi.fn<AwsJsonCall>(async (_service, action) => {
      throw new AwsJsonError("dynamodb", action, 400, "ConditionalCheckFailedException");
    });
    await expect(createDynamoKeyStore(refused).addVersion(USER_A, 1, 2, KEY32)).resolves.toBe(false);
    await expect(createDynamoKeyStore(refused).removeVersion(USER_A, 1)).resolves.toBe(false);
    const throttled = vi.fn<AwsJsonCall>(async (_service, action) => {
      throw new AwsJsonError("dynamodb", action, 400, "ProvisionedThroughputExceededException");
    });
    await expect(createDynamoKeyStore(throttled).addVersion(USER_A, 1, 2, KEY32)).rejects.toBeInstanceOf(AwsJsonError);
  });

  it("reads a tombstone as deleted with no wraps, whatever else is on it", () => {
    const record = parseUserKeyItem(USER_A, { ...active, status: { S: "deleted" } });
    expect(record.status).toBe("deleted");
    expect(record.wrappedDeks.size).toBe(0);
  });

  it.each([
    ["another user's item", { ...active, user_id: { S: "00000000-0000-4000-8000-00000000000b" } }],
    ["an unknown status", { ...active, status: { S: "paused" } }],
    ["a version that is not a number", { ...active, current_version: { N: "1.5" } }],
    ["no wrap for the current version", { ...active, current_version: { N: "2" } }],
    ["an active version 0", { ...active, current_version: { N: "0" } }],
  ])("refuses %s", (_label, item) => {
    expect(() => parseUserKeyItem(USER_A, item)).toThrow(UserKeyRecordError);
  });

  it("drives the keyring end to end: one create, one unwrap, and the tombstone refuses", async () => {
    const items = new Map<string, Record<string, unknown>>();
    const call: AwsJsonCall = async (service, action, payload) => {
      const p = payload as { Key?: { user_id: { S: string } }; Item?: { user_id: { S: string } } & Record<string, unknown> };
      if (service === "kms") return action === "GenerateDataKey" ? { Plaintext: b64(KEY32), CiphertextBlob: b64(new Uint8Array([5])) } : { Plaintext: b64(KEY32) };
      const id = (p.Key ?? p.Item)?.user_id.S as string;
      if (action === "GetItem") return items.has(id) ? { Item: items.get(id) } : {};
      if (action === "PutItem") {
        if (items.has(id)) throw new AwsJsonError("dynamodb", action, 400, "ConditionalCheckFailedException");
        items.set(id, p.Item as Record<string, unknown>);
        return {};
      }
      items.set(id, { user_id: { S: id }, status: { S: "deleted" }, current_version: { N: "0" } });
      return {};
    };
    const keyring = new Keyring({ kms: createKmsPort(call), store: createDynamoKeyStore(call) });
    const keys = await keyring.currentKeys(USER_A);
    expect(keys.version).toBe(1);
    await keyring.shred(USER_A);
    await expect(keyring.currentKeys(USER_A)).rejects.toThrow();
  });
});
