import { afterEach, describe, expect, it, vi } from "vitest";
import type { FieldCodec } from "../../vault/codec.ts";
import {
  countingCodec,
  DECRYPT_VOLUME_ALARM_PER_MINUTE,
  DECRYPT_VOLUME_WINDOW_MS,
  DecryptVolume,
  startDecryptVolumePublisher,
} from "../../vault/decrypt-volume.ts";
import { createVaultFromEnv } from "../../vault/http.ts";
import type { VaultLogFields } from "../../vault/log.ts";
import { ANON_KEY, SUPABASE_URL, USER_A, USER_B } from "./helpers.ts";

function logged() {
  const lines: Array<{ event: string; fields: VaultLogFields }> = [];
  return { lines, log: (event: string, fields: VaultLogFields) => lines.push({ event, fields }) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("DecryptVolume", () => {
  it("keeps the largest per-sub count and the total, then starts a fresh window", () => {
    const volume = new DecryptVolume({ log: () => {} });
    volume.record(USER_A, 3);
    volume.record(USER_B);
    volume.record(USER_A);
    expect(volume.rollover()).toEqual({ maxPerSub: 4, total: 5 });
    expect(volume.rollover()).toEqual({ maxPerSub: 0, total: 0 });
  });

  it("logs the uid once per window when a sub crosses the alarm threshold", () => {
    const { lines, log } = logged();
    const volume = new DecryptVolume({ log });
    volume.record(USER_A, DECRYPT_VOLUME_ALARM_PER_MINUTE);
    expect(lines).toEqual([]);
    volume.record(USER_A);
    volume.record(USER_A);
    expect(lines).toEqual([{ event: "decrypt_volume_high", fields: { uid: USER_A } }]);
    volume.rollover();
    volume.record(USER_A, DECRYPT_VOLUME_ALARM_PER_MINUTE + 1);
    expect(lines).toHaveLength(2);
  });

  it("stays bounded: a sub beyond maxTrackedSubs still counts toward the total and maximum", () => {
    const volume = new DecryptVolume({ log: () => {}, maxTrackedSubs: 1 });
    volume.record(USER_A);
    volume.record(USER_B, 7);
    expect(volume.rollover()).toEqual({ maxPerSub: 7, total: 8 });
  });
});

describe("countingCodec", () => {
  const inner: FieldCodec = { openField: async ({ sealed, plaintext }) => (sealed ? "opened" : plaintext) };
  const input = { table: "entries", column: "title", userId: USER_A, plaintext: "plain" };

  it("counts a sealed value opened, not a plaintext fallback, and returns what the codec returned", async () => {
    const volume = new DecryptVolume({ log: () => {} });
    const codec = countingCodec(inner, volume);
    expect(await codec.openField({ ...input, sealed: "\\x00" })).toBe("opened");
    expect(await codec.openField({ ...input, sealed: null })).toBe("plain");
    expect(await codec.openField(input)).toBe("plain");
    expect(volume.rollover()).toEqual({ maxPerSub: 1, total: 1 });
  });

  it("does not count a value that failed to open", async () => {
    const volume = new DecryptVolume({ log: () => {} });
    const failing: FieldCodec = { openField: () => Promise.reject(new Error("decrypt_failed")) };
    await expect(countingCodec(failing, volume).openField({ ...input, sealed: "\\x00" })).rejects.toThrow();
    expect(volume.rollover().total).toBe(0);
  });
});

describe("startDecryptVolumePublisher", () => {
  it("publishes every window, quiet ones too, and logs a failed publish by its name only", async () => {
    vi.useFakeTimers();
    const { lines, log } = logged();
    const volume = new DecryptVolume({ log });
    const publish = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new TypeError("synthetic"));
    const stop = startDecryptVolumePublisher(volume, publish, log);
    volume.record(USER_A, 2);
    await vi.advanceTimersByTimeAsync(DECRYPT_VOLUME_WINDOW_MS);
    await vi.advanceTimersByTimeAsync(DECRYPT_VOLUME_WINDOW_MS);
    stop();
    expect(publish.mock.calls).toEqual([[{ maxPerSub: 2, total: 2 }], [{ maxPerSub: 0, total: 0 }]]);
    expect(lines).toEqual([{ event: "decrypt_volume_publish_failed", fields: { code: "TypeError" } }]);
  });

  it("starts with the vault and never without it", async () => {
    vi.useFakeTimers();
    const publishVolume = vi.fn().mockResolvedValue(undefined);
    createVaultFromEnv({ VAULT_ENABLED: "false" }, { publishVolume });
    createVaultFromEnv({ VAULT_ENABLED: "true", SUPABASE_URL, SUPABASE_ANON_KEY: ANON_KEY }, { publishVolume, log: () => {} });
    await vi.advanceTimersByTimeAsync(DECRYPT_VOLUME_WINDOW_MS);
    expect(publishVolume).toHaveBeenCalledTimes(1);
    expect(publishVolume).toHaveBeenCalledWith({ maxPerSub: 0, total: 0 });
  });
});
