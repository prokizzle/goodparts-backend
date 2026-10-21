import { afterEach, beforeEach, expect, it } from "vitest";
import { sql } from "../../db.ts";
import { cloudVoiceEnabled, featureEnabled } from "../../kill-switches.ts";
import { describeDb } from "./harness.ts";

/**
 * GOO-1019: the worker's read of the kill switches against the real migration. The table is
 * global, so every test puts the rows back as it found them: not every seeded switch is on
 * (vault_reads and vault_writes ship off, GOO-1034), and a pgTAP run on the same stack pins them.
 */
describeDb("kill switches: the worker's read", () => {
  type Seeded = { key: string; enabled: boolean; reason: string | null };
  let seeded: Seeded[] = [];

  beforeEach(async () => {
    seeded = await sql<Seeded[]>`select key, enabled, reason from public.kill_switches where app = 'goodparts'`;
  });
  afterEach(async () => {
    for (const row of seeded) {
      await sql`update public.kill_switches set enabled = ${row.enabled}, reason = ${row.reason}
                 where app = 'goodparts' and key = ${row.key}`;
    }
  });

  it("reads a seeded switch as on", async () => {
    await expect(cloudVoiceEnabled()).resolves.toBe(true);
  });

  it("reads a flipped switch as off", async () => {
    await sql`update public.kill_switches set enabled = false, reason = 'integration test' where app = 'goodparts' and key = 'cloud_voice'`;
    await expect(cloudVoiceEnabled()).resolves.toBe(false);
    await expect(featureEnabled("goodparts", "paywall")).resolves.toBe(true);
  });

  it("reads a missing row as on", async () => {
    await expect(featureEnabled("becomingone", "cloud_voice")).resolves.toBe(true);
  });

  it("reads a database without the switch function (42883, before the migration) as on", async () => {
    // A worker released ahead of the migration must keep transcribing, not hold every take.
    const preMigration = () =>
      Promise.reject(Object.assign(new Error("function private.feature_enabled does not exist"), { code: "42883" }));
    await expect(featureEnabled("goodparts", "cloud_voice", preMigration)).resolves.toBe(true);
  });

  it("reports a failed read as unknown, never as on", async () => {
    const broken = () => Promise.reject(Object.assign(new Error("connection reset"), { code: "08006" }));
    await expect(featureEnabled("goodparts", "cloud_voice", broken)).resolves.toBe("unknown");
  });
});
