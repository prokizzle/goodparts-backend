import { afterEach, expect, it } from "vitest";
import { sql } from "../../db.ts";
import { cloudVoiceEnabled, featureEnabled } from "../../kill-switches.ts";
import { describeDb } from "./harness.ts";

/**
 * GOO-1019: the worker's read of the kill switches against the real migration. The table is
 * global, so every test puts the seeded row back.
 */
describeDb("kill switches: the worker's read", () => {
  afterEach(async () => {
    await sql`update public.kill_switches set enabled = true, reason = null where app = 'goodparts'`;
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
