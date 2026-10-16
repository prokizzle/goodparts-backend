import { createDynamoKeyStore, createKmsPort } from "../crypto/aws-adapters.ts";
import { createAwsJsonClient } from "../crypto/aws-json.ts";
import { Keyring } from "../crypto/keyring.ts";

/**
 * The process's one Keyring against the live KMS key and DynamoDB table (decision 031). Sealing,
 * the backfill and the read side (opener.ts) share it, so a user's DEK is unwrapped once per cache
 * lifetime whichever path asks first. Created on first use: nothing here touches AWS at import.
 */

let keyring: Keyring | null = null;

export function sharedKeyring(): Keyring {
  if (keyring === null) {
    const call = createAwsJsonClient();
    keyring = new Keyring({ kms: createKmsPort(call), store: createDynamoKeyStore(call) });
  }
  return keyring;
}

/** For tests: zero and drop the shared keyring. */
export function resetSharedKeyringForTests(): void {
  keyring?.clear();
  keyring = null;
}
