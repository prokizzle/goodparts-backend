import type { KeySet } from "../crypto/keyset.ts";
import { isSealingEnabled } from "./enabled.ts";
import { failureCode } from "./failure-code.ts";
import { isPermanentKeyFailure, reportKeysUnavailable, SealingKeysUnavailableError } from "./opener.ts";
import { type KeyVersionReader, readKeyVersions } from "./preload.ts";
import { sharedKeyring } from "./shared-keyring.ts";

/**
 * The keys an entry's echo checks will need, loaded before its first paid stage (GOO-1139 review).
 *
 * analyze and detect-persons open every part and person strictly (names/echo.ts), and a key that
 * cannot be loaded for a reason that may pass hands the entry off to run again from the start.
 * Found there, after the cleanup call (and, for detect-persons, analyze's), the outage would cost
 * those model calls on every hand-off. Found here, it costs none. Only the versions the user's
 * parts and persons are sealed under are loaded, which is what those checks open; a user with
 * nothing sealed needs no key. The keyring caches what this loads, so the checks rarely call out.
 *
 * A key that is gone for good is let through: the echo check fails closed on it, and no retry
 * would load it.
 */

export interface KeyPreflightDeps {
  readonly enabled?: boolean;
  readonly keysFor?: (userId: string, version: number) => Promise<KeySet>;
  readonly readVersions?: KeyVersionReader;
}

export async function preflightEchoKeys(userId: string, deps: KeyPreflightDeps = {}): Promise<void> {
  if (!(deps.enabled ?? isSealingEnabled())) return;
  const keysFor = deps.keysFor ?? ((id: string, version: number) => sharedKeyring().keysFor(id, version));
  const readVersions = deps.readVersions ?? readKeyVersions;
  for (const version of await readVersions(userId, ["parts", "persons"])) {
    try {
      await keysFor(userId, version);
    } catch (err) {
      reportKeysUnavailable(err);
      if (!isPermanentKeyFailure(err)) throw new SealingKeysUnavailableError(failureCode(err));
    }
  }
}
