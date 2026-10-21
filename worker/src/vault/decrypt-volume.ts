/**
 * The vault's decrypt-volume signal (decision 031 "Alarms", GOO-1166): how many sealed values one
 * `sub` had opened through the vault in the last minute, at most, across every caller.
 *
 * Every content value a vault route returns or a write re-reads goes through the codec, so the
 * count is taken there (`countingCodec`): one per sealed sibling opened, none for a plaintext
 * fallback. Each minute the worker publishes the largest per-`sub` count, and only that number,
 * to CloudWatch (`metrics.ts`); `DecryptVolumeAlarm` in `aws/infrastructure.yaml` fires above
 * `DECRYPT_VOLUME_ALARM_PER_MINUTE`. No uid leaves the process: the alarm says that some account
 * crossed the line, and the host's `vault: decrypt_volume_high {uid}` line says which.
 *
 * Memory is bounded like the rate limiters: at most `maxTrackedSubs` counters per window. A sub
 * that arrives once the map is full is still counted into the window's maximum, just not kept.
 */
import type { FieldCodec } from "./codec.ts";
import type { VaultLog } from "./log.ts";

/**
 * The alarm threshold: sealed values one `sub` opens in one minute. The largest production
 * account held about 1,700 sealed values in all on 2026-10-21 (73 entries, 18 parts, 22 persons,
 * 7 insights, 240 appearances and mentions), so a cold start plus a full export opens under
 * 3,500. 10,000 leaves room for that account to grow about threefold. A token scripted at the
 * per-`sub` rate limit (120 requests a minute) against the same account opens about 100,000: its
 * entry list alone is one page of about 900 values.
 * Mirrored by `Threshold` on `DecryptVolumeAlarm`; deploy.test.mjs holds the two equal.
 */
export const DECRYPT_VOLUME_ALARM_PER_MINUTE = 10_000;
export const DECRYPT_VOLUME_WINDOW_MS = 60_000;

export interface DecryptVolumeSnapshot {
  /** The largest count any one `sub` reached in the window; 0 for a quiet window. */
  readonly maxPerSub: number;
  /** Every sealed value opened in the window. */
  readonly total: number;
}

export class DecryptVolume {
  readonly #maxTrackedSubs: number;
  #counts = new Map<string, number>();
  #max = 0;
  #total = 0;
  #reported = new Set<string>();
  readonly #log: VaultLog;

  constructor(options: { readonly log: VaultLog; readonly maxTrackedSubs?: number }) {
    this.#log = options.log;
    this.#maxTrackedSubs = options.maxTrackedSubs ?? 10_000;
  }

  /** Count `n` sealed values opened for `sub`. */
  record(sub: string, n = 1): void {
    const tracked = this.#counts.get(sub);
    const next = (tracked ?? 0) + n;
    if (tracked !== undefined || this.#counts.size < this.#maxTrackedSubs) this.#counts.set(sub, next);
    this.#total += n;
    if (next > this.#max) this.#max = next;
    if (next > DECRYPT_VOLUME_ALARM_PER_MINUTE && !this.#reported.has(sub)) {
      this.#reported.add(sub);
      this.#log("decrypt_volume_high", { uid: sub });
    }
  }

  /** The window so far, and a fresh one from now. */
  rollover(): DecryptVolumeSnapshot {
    const snapshot = { maxPerSub: this.#max, total: this.#total };
    this.#counts = new Map();
    this.#reported = new Set();
    this.#max = 0;
    this.#total = 0;
    return snapshot;
  }
}

/** `codec`, counting each sealed value it opens for the caller. A value that fails is not counted. */
export function countingCodec(codec: FieldCodec, volume: DecryptVolume): FieldCodec {
  return {
    async openField(input) {
      const opened = await codec.openField(input);
      if (input.sealed !== undefined && input.sealed !== null) volume.record(input.userId);
      return opened;
    },
  };
}

export type PublishVolume = (snapshot: DecryptVolumeSnapshot) => Promise<void>;

/**
 * Publish a window every `DECRYPT_VOLUME_WINDOW_MS`, quiet ones too: a steady 0 shows the signal is
 * alive, so a missing datapoint after the vault is on means the publisher broke (README step 1).
 * A failed publish is logged with its code and dropped; the next window carries on.
 */
export function startDecryptVolumePublisher(
  volume: DecryptVolume,
  publish: PublishVolume,
  log: VaultLog,
  intervalMs: number = DECRYPT_VOLUME_WINDOW_MS,
): () => void {
  const timer = setInterval(() => {
    publish(volume.rollover()).catch((err: unknown) => {
      log("decrypt_volume_publish_failed", { code: err instanceof Error ? err.name : "unknown" });
    });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
