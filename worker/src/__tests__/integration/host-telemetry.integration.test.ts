import { afterAll, expect, it } from "vitest";
import { sql } from "../../db.ts";
import { createHostSampler, readHostStats, recordHostSample, type HostStats } from "../../host-telemetry.ts";
import { describeDb } from "./harness.ts";

/**
 * Host telemetry's insert against the worker_host_samples migration (GOO-995).
 *
 * The unit tests use a fake port, so they cannot show that a sample read from this real process
 * satisfies the table's checks, or that the daily view picks it up.
 */

const startedAt = new Date();

function spin(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // Burn CPU so the counters move between the two readings.
  }
}

describeDb("host telemetry", () => {
  afterAll(async () => {
    await sql`delete from public.worker_host_samples where sampled_at >= ${startedAt}`;
  });

  it("writes one sample a tick from this process's own counters", async () => {
    const sampler = createHostSampler();
    spin(50);
    await sampler.tick();

    const rows = await sql<{ host_cpu_pct: string; rss_bytes: string; mem_total_bytes: string; window_ms: number }[]>`
      select host_cpu_pct, rss_bytes, mem_total_bytes, window_ms
        from public.worker_host_samples
       where sampled_at >= ${startedAt}
    `;
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.rss_bytes)).toBeGreaterThan(0);
    expect(Number(rows[0]!.mem_total_bytes)).toBeGreaterThan(0);
    expect(rows[0]!.window_ms).toBeGreaterThan(0);

    const daily = await sql<{ samples: number }[]>`
      select samples from public.worker_host_daily where day = (${startedAt}::timestamptz at time zone 'utc')::date
    `;
    expect(daily[0]?.samples).toBeGreaterThanOrEqual(1);
  });

  it("stores the cgroup throttling and memory columns the table's checks accept", async () => {
    // Off Linux there is no cgroup v2, so feed the sampler two readings that carry its files.
    const prev: HostStats = { ...readHostStats(), cpuThrottle: { nrThrottled: 10, throttledUsec: 1_000_000 } };
    spin(20);
    const curr: HostStats = {
      ...readHostStats(),
      at: new Date(prev.at.getTime() + 60_000),
      cpuTotalMs: prev.cpuTotalMs + 120_000,
      cpuThrottle: { nrThrottled: 16, throttledUsec: 7_000_000 },
      cgroupMemory: { currentBytes: 268_435_456, limitBytes: 536_870_912, anonBytes: 167_772_160, fileBytes: 83_886_080 },
    };
    const readings = [prev, curr];
    const sampler = createHostSampler({
      read: () => readings.shift() ?? curr,
      jobsInFlightPeak: () => 0,
      record: recordHostSample,
    });
    await sampler.tick();

    const rows = await sql<Record<string, string | number>[]>`
      select throttled_periods_delta, throttled_usec_delta, throttled_pct,
             cgroup_mem_current_bytes, cgroup_mem_anon_bytes, cgroup_mem_file_bytes, cgroup_mem_pct_of_limit
        from public.worker_host_samples
       where sampled_at = ${curr.at}
    `;
    expect(rows).toEqual([
      {
        throttled_periods_delta: 6,
        throttled_usec_delta: "6000000",
        throttled_pct: "10.00",
        cgroup_mem_current_bytes: "268435456",
        cgroup_mem_anon_bytes: "167772160",
        cgroup_mem_file_bytes: "83886080",
        cgroup_mem_pct_of_limit: "50.00",
      },
    ]);
  });
});
