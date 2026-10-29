import { type AwsJsonCall, AwsJsonError } from "./aws-json.ts";
import { KEY_BYTES } from "./keyset.ts";
import type { DekEncryptionContext, KmsPort, UserKeyRecord, UserKeyStore } from "./ports.ts";

/**
 * The keyring's AWS adapters (decision 031, GOO-1027): KMS against `alias/goodparts-content`
 * and the DynamoDB table `goodparts-user-keys`, both from `aws/infrastructure.yaml` (GOO-1024).
 *
 * The item:
 *
 *   user_id          S  partition key
 *   status           S  'active' | 'deleted'
 *   current_version  N  the version new values seal under; 0 on a tombstone
 *   wrapped_deks     M  { "<version>": B }, absent on a tombstone
 *
 * The wraps sit in one map so the tombstone is one `REMOVE wrapped_deks`: removing every
 * version's wrap cannot miss one that a concurrent writer added under a name we did not read.
 */

export const CONTENT_KEY_ID = "alias/goodparts-content";
export const USER_KEYS_TABLE = "goodparts-user-keys";

/** A record the table holds that this code did not write: refuse it rather than guess. */
export class UserKeyRecordError extends Error {
  constructor(reason: string) {
    super(`user key record: ${reason}`);
    this.name = "UserKeyRecordError";
  }
}

function bytesFrom(value: unknown, what: string): Uint8Array {
  if (typeof value !== "string" || value === "") throw new UserKeyRecordError(`${what} missing`);
  return new Uint8Array(Buffer.from(value, "base64"));
}

function dataKey(value: unknown): Uint8Array {
  const key = bytesFrom(value, "plaintext data key");
  if (key.length !== KEY_BYTES) {
    key.fill(0);
    throw new UserKeyRecordError("plaintext data key has the wrong length");
  }
  return key;
}

export function createKmsPort(call: AwsJsonCall, keyId: string = CONTENT_KEY_ID): KmsPort {
  return {
    async generateDataKey(context: DekEncryptionContext) {
      const res = (await call("kms", "GenerateDataKey", {
        KeyId: keyId,
        KeySpec: "AES_256",
        EncryptionContext: { ...context },
      })) as { Plaintext?: unknown; CiphertextBlob?: unknown };
      return { plaintext: dataKey(res.Plaintext), wrapped: bytesFrom(res.CiphertextBlob, "wrapped data key") };
    },
    async decrypt(wrapped: Uint8Array, context: DekEncryptionContext) {
      // KeyId pins the key: KMS refuses a blob some other key wrapped instead of decrypting it.
      const res = (await call("kms", "Decrypt", {
        KeyId: keyId,
        CiphertextBlob: Buffer.from(wrapped).toString("base64"),
        EncryptionContext: { ...context },
      })) as { Plaintext?: unknown };
      return dataKey(res.Plaintext);
    },
  };
}

interface DynamoItem {
  readonly user_id?: { S?: string };
  readonly status?: { S?: string };
  readonly current_version?: { N?: string };
  readonly wrapped_deks?: { M?: Record<string, { B?: string }> };
}

function versionNumber(raw: string, what: string): number {
  if (!/^\d{1,5}$/.test(raw)) throw new UserKeyRecordError(`${what} is not a version`);
  const n = Number(raw);
  if (n > 65535) throw new UserKeyRecordError(`${what} is out of range`);
  return n;
}

/** Parse an item, exported for tests. Throws on anything this code would not have written. */
export function parseUserKeyItem(userId: string, item: DynamoItem): UserKeyRecord {
  if (item.user_id?.S !== userId) throw new UserKeyRecordError("user_id does not match the key");
  const status = item.status?.S;
  if (status === "deleted") {
    // A tombstone keeps no wraps, whatever else is on it: the shredding is their absence.
    return { userId, status: "deleted", currentVersion: 0, wrappedDeks: new Map() };
  }
  if (status !== "active") throw new UserKeyRecordError("unknown status");
  const currentVersion = versionNumber(item.current_version?.N ?? "", "current_version");
  if (currentVersion === 0) throw new UserKeyRecordError("an active record has no version 0");
  const wrappedDeks = new Map<number, Uint8Array>();
  for (const [version, value] of Object.entries(item.wrapped_deks?.M ?? {})) {
    wrappedDeks.set(versionNumber(version, "wrapped_deks key"), bytesFrom(value.B, "wrapped data key"));
  }
  if (!wrappedDeks.has(currentVersion)) throw new UserKeyRecordError("no wrap for the current version");
  return { userId, status: "active", currentVersion, wrappedDeks };
}

export function createDynamoKeyStore(call: AwsJsonCall, table: string = USER_KEYS_TABLE): UserKeyStore {
  const key = (userId: string) => ({ user_id: { S: userId } });
  return {
    async get(userId) {
      const res = (await call("dynamodb", "GetItem", {
        TableName: table,
        Key: key(userId),
        ConsistentRead: true,
      })) as { Item?: DynamoItem };
      return res.Item ? parseUserKeyItem(userId, res.Item) : null;
    },
    async createIfAbsent(userId, wrappedDek) {
      try {
        await call("dynamodb", "PutItem", {
          TableName: table,
          Item: {
            ...key(userId),
            status: { S: "active" },
            current_version: { N: "1" },
            wrapped_deks: { M: { "1": { B: Buffer.from(wrappedDek).toString("base64") } } },
          },
          // Fails on a tombstone too: no key is ever created again for a deleted id.
          ConditionExpression: "attribute_not_exists(user_id)",
        });
        return true;
      } catch (err) {
        if (err instanceof AwsJsonError && err.type === "ConditionalCheckFailedException") return false;
        throw err;
      }
    },
    async markDeleted(userId) {
      await call("dynamodb", "UpdateItem", {
        TableName: table,
        Key: key(userId),
        UpdateExpression: "SET #status = :deleted, current_version = :zero REMOVE wrapped_deks",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":deleted": { S: "deleted" }, ":zero": { N: "0" } },
      });
    },
    async addVersion(userId, fromVersion, toVersion, wrappedDek) {
      return conditional(() =>
        call("dynamodb", "UpdateItem", {
          TableName: table,
          Key: key(userId),
          UpdateExpression: "SET current_version = :to, wrapped_deks.#to = :wrap",
          // Never on a tombstone (ports.ts), and only from the version the caller read.
          ConditionExpression: "#status = :active AND current_version = :from AND attribute_not_exists(wrapped_deks.#to)",
          ExpressionAttributeNames: { "#status": "status", "#to": String(toVersion) },
          ExpressionAttributeValues: {
            ":active": { S: "active" },
            ":from": { N: String(fromVersion) },
            ":to": { N: String(toVersion) },
            ":wrap": { B: Buffer.from(wrappedDek).toString("base64") },
          },
        }),
      );
    },
    async removeVersion(userId, version) {
      return conditional(() =>
        call("dynamodb", "UpdateItem", {
          TableName: table,
          Key: key(userId),
          UpdateExpression: "REMOVE wrapped_deks.#v",
          // Never on a tombstone, and never the version new values seal under.
          ConditionExpression: "#status = :active AND current_version > :v",
          ExpressionAttributeNames: { "#status": "status", "#v": String(version) },
          ExpressionAttributeValues: { ":active": { S: "active" }, ":v": { N: String(version) } },
        }),
      );
    },
  };
}

/** True when the conditional write ran, false when its condition failed; anything else throws. */
async function conditional(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (err) {
    if (err instanceof AwsJsonError && err.type === "ConditionalCheckFailedException") return false;
    throw err;
  }
}
