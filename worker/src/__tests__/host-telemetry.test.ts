import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CGROUP_CPU_MAX_PATH,
  CGROUP_CPU_STAT_PATH,
  CGROUP_MEMORY_CURRENT_PATH,
  CGROUP_MEMORY_MAX_PATH,
  CGROUP_MEMORY_STAT_PATH,
  computeHostSample,
  computeThrottleDelta,
  createHostSampler,
  HOST_SAMPLE_INTERVAL_MS,
  measurableWindow,
  parseCpuMax,
  parseCpuStat,
  parseCgroupMemory,
  parseFlatKeyed,
  parseMemoryLimit,
  readHostStats,
  resetHostTelemetryForTests,
  startHostSampler,
  type HostSampleRow,
  type HostStats,
  type HostTelemetryPort,
} from "../host-telemetry.ts";
import { resetJobTelemetryForTests, takeJobsInFlightPeak, timeJob } from "../job-telemetry.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

function stats(overrides: Partial<HostStats> = {}): HostStats {
  return {
    at: new Date("2026-10-07T10:00:00.000Z"),
    cpuCount: 2,
    cpuTotalMs: 1_000_000,
    cpuIdleMs: 900_000,
    processCpuMicros: 5_000_000,
    loadAvg: [0.5, 0.25, 0.125],
    rssBytes: 150 * 1024 ** 2,
    heapUsedBytes: 60 * 1024 ** 2,
    memTotalBytes: GIB,
    memAvailableBytes: GIB / 2,
    cpuQuotaCores: 0.5,
    memoryLimitBytes: 512 * MIB,
    cpuThrottle: { nrThrottled: 10, throttledUsec: 1_000_000 },
    // The cgroup charges more than the process's RSS: page cache and kernel memory count too.
    cgroupMemory: { currentBytes: 256 * MIB, limitBytes: 512 * MIB, anonBytes: 160 * MIB, fileBytes: 80 * MIB },
    ...overrides,
  };
}

/** A minute later: both cores ran 120 s of CPU time, 30 s of it busy; the process used 6 s. */
const PREV = stats();
const CURR = stats({
  at: new Date("2026-10-07T10:01:00.000Z"),
  cpuTotalMs: 1_120_000,
  cpuIdleMs: 990_000,
  processCpuMicros: 11_000_000,
  loadAvg: [1.234, 0.75, 0.3],
  memAvailableBytes: GIB / 4,
  // Six more throttled periods, six more seconds throttled.
  cpuThrottle: { nrThrottled: 16, throttledUsec: 7_000_000 },
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetHostTelemetryForTests();
  resetJobTelemetryForTests();
});

describe("computeHostSample", () => {
  it("derives the window's CPU shares and copies the point-in-time readings", () => {
    expect(computeHostSample(PREV, CURR, 3)).toEqual({
      sampledAt: CURR.at,
      windowMs: 60_000,
      cpuCount: 2,
      hostCpuPct: 25,
      processCpuPct: 10,
      load1m: 1.23,
      load5m: 0.75,
      load15m: 0.3,
      rssBytes: 150 * 1024 ** 2,
      heapUsedBytes: 60 * 1024 ** 2,
      memTotalBytes: GIB,
      memAvailableBytes: GIB / 4,
      jobsInFlightMax: 3,
      cpuQuotaCores: 0.5,
      memoryLimitBytes: 512 * MIB,
      // 10% of one core against a half-core quota.
      workerCpuPctOfQuota: 20,
      // 150 MiB of 512 MiB.
      rssPctOfLimit: 29.3,
      // 6 s throttled in a 60 s window.
      throttledPeriodsDelta: 6,
      throttledUsecDelta: 6_000_000,
      throttledPct: 10,
      cgroupMemCurrentBytes: 256 * MIB,
      cgroupMemAnonBytes: 160 * MIB,
      cgroupMemFileBytes: 80 * MIB,
      // 256 MiB of 512 MiB: what the OOM killer compares, not RSS's 29.3.
      cgroupMemPctOfLimit: 50,
    } satisfies HostSampleRow);
  });

  it("shows a worker spending its whole quota while the host looks idle", () => {
    // Half a core for the whole minute: the quota is spent, the two-core host is a quarter busy.
    const throttled = {
      ...CURR,
      cpuIdleMs: PREV.cpuIdleMs + 90_000,
      processCpuMicros: PREV.processCpuMicros + 30_000_000,
    };
    expect(computeHostSample(PREV, throttled, 0)).toMatchObject({
      hostCpuPct: 25,
      processCpuPct: 50,
      workerCpuPctOfQuota: 100,
    });
  });

  it("records throttling from cpu.stat, apart from quota utilization", () => {
    // Under its quota on average, yet throttled for 15 s of the minute by bursts.
    const bursty = { ...CURR, cpuThrottle: { nrThrottled: 160, throttledUsec: 16_000_000 } };
    expect(computeHostSample(PREV, bursty, 0)).toMatchObject({
      workerCpuPctOfQuota: 20,
      throttledPeriodsDelta: 150,
      throttledUsecDelta: 15_000_000,
      throttledPct: 25,
    });
  });

  it("leaves throttling null without cpu.stat on either side of the window", () => {
    const none = { throttledPeriodsDelta: null, throttledUsecDelta: null, throttledPct: null };
    expect(computeHostSample({ ...PREV, cpuThrottle: null }, CURR, 0)).toMatchObject(none);
    expect(computeHostSample(PREV, { ...CURR, cpuThrottle: null }, 0)).toMatchObject(none);
  });

  it("leaves the cgroup memory share null without memory.current or a memory.max limit", () => {
    const unlimited = { ...CURR, cgroupMemory: { ...CURR.cgroupMemory!, limitBytes: null } };
    expect(computeHostSample(PREV, unlimited, 0)).toMatchObject({
      cgroupMemCurrentBytes: 256 * MIB,
      cgroupMemPctOfLimit: null,
    });
    expect(computeHostSample(PREV, { ...CURR, cgroupMemory: null }, 0)).toMatchObject({
      cgroupMemCurrentBytes: null,
      cgroupMemAnonBytes: null,
      cgroupMemFileBytes: null,
      cgroupMemPctOfLimit: null,
      // RSS against the limit is a separate figure and stays.
      rssPctOfLimit: 29.3,
    });
  });

  it("leaves the normalized values null without a quota or a limit", () => {
    const unlimited = { ...CURR, cpuQuotaCores: null, memoryLimitBytes: null };
    expect(computeHostSample(PREV, unlimited, 0)).toMatchObject({
      cpuQuotaCores: null,
      memoryLimitBytes: null,
      workerCpuPctOfQuota: null,
      rssPctOfLimit: null,
    });
  });

  it("lets process CPU pass 100% when it uses more than one core", () => {
    const busy = { ...CURR, processCpuMicros: PREV.processCpuMicros + 90_000_000 };
    expect(computeHostSample(PREV, busy, 0)?.processCpuPct).toBe(150);
  });

  it("returns null when the clock or the CPU counters did not move forward", () => {
    expect(measurableWindow(PREV, CURR)).toBe(true);
    expect(measurableWindow(PREV, { ...CURR, at: PREV.at })).toBe(false);
    expect(computeHostSample(PREV, { ...CURR, at: PREV.at }, 0)).toBeNull();
    expect(computeHostSample(PREV, { ...CURR, cpuTotalMs: PREV.cpuTotalMs }, 0)).toBeNull();
    expect(computeHostSample(PREV, { ...CURR, cpuIdleMs: PREV.cpuIdleMs - 1 }, 0)).toBeNull();
    expect(computeHostSample(PREV, { ...CURR, memTotalBytes: 0 }, 0)).toBeNull();
  });

  it("keeps every value inside the table's checks", () => {
    const odd = {
      ...CURR,
      cpuIdleMs: PREV.cpuIdleMs + 500_000, // more idle than total: clamps host CPU to 0
      processCpuMicros: PREV.processCpuMicros - 1, // a counter that went backwards
      loadAvg: [Number.NaN, -1, 0.2] as const,
      memAvailableBytes: 2 * GIB, // more available than installed
      cpuCount: 0,
    };
    const row = computeHostSample(PREV, odd, -2);
    expect(row).toMatchObject({
      hostCpuPct: 0,
      processCpuPct: 0,
      load1m: 0,
      load5m: 0,
      memAvailableBytes: GIB,
      cpuCount: 1,
      jobsInFlightMax: 0,
    });
  });
});

describe("cgroup limits", () => {
  it("reads cpu.max as cores, and none when unlimited or unreadable", () => {
    expect(parseCpuMax("50000 100000\n")).toBe(0.5);
    expect(parseCpuMax("200000 100000")).toBe(2);
    expect(parseCpuMax("max 100000")).toBeNull();
    expect(parseCpuMax("")).toBeNull();
    expect(parseCpuMax(null)).toBeNull();
  });

  it("reads memory.max, falls back to constrainedMemory, and treats 'max' and huge values as none", () => {
    expect(parseMemoryLimit("536870912\n", 0)).toBe(536870912);
    expect(parseMemoryLimit("max\n", 0)).toBeNull();
    expect(parseMemoryLimit(null, 268435456)).toBe(268435456);
    expect(parseMemoryLimit("max", 268435456)).toBe(268435456);
    expect(parseMemoryLimit(null, 0)).toBeNull();
    expect(parseMemoryLimit(null, undefined)).toBeNull();
    expect(parseMemoryLimit(null, 2 ** 63)).toBeNull();
  });
});

describe("cpu.stat throttling", () => {
  const CPU_STAT = [
    "usage_usec 8123456",
    "user_usec 6000000",
    "system_usec 2123456",
    "nr_periods 1200",
    "nr_throttled 37",
    "throttled_usec 4500000",
    "nr_bursts 0",
    "burst_usec 0",
    "",
  ].join("\n");

  it("parses a flat-keyed cgroup file, skipping lines that are not '<key> <number>'", () => {
    const parsed = parseFlatKeyed("anon 10\nfile 20\nbroken\nodd x\n\n");
    expect([...parsed]).toEqual([
      ["anon", 10],
      ["file", 20],
    ]);
    expect(parseFlatKeyed(null).size).toBe(0);
  });

  it("reads nr_throttled and throttled_usec from cpu.stat", () => {
    expect(parseCpuStat(CPU_STAT)).toEqual({ nrThrottled: 37, throttledUsec: 4_500_000 });
  });

  it("returns null when cpu.stat is absent or lacks either key (cgroup v1, no CPU controller)", () => {
    expect(parseCpuStat(null)).toBeNull();
    expect(parseCpuStat("")).toBeNull();
    expect(parseCpuStat("usage_usec 1\nuser_usec 1\nsystem_usec 0\n")).toBeNull();
    expect(parseCpuStat("nr_throttled 3\n")).toBeNull();
    expect(parseCpuStat("throttled_usec 3\n")).toBeNull();
  });

  it("turns two readings into the window's throttled periods, time and share of the window", () => {
    expect(
      computeThrottleDelta({ nrThrottled: 37, throttledUsec: 4_500_000 }, { nrThrottled: 40, throttledUsec: 7_500_000 }, 60_000),
    ).toEqual({ throttledPeriodsDelta: 3, throttledUsecDelta: 3_000_000, throttledPct: 5 });
    expect(
      computeThrottleDelta({ nrThrottled: 1, throttledUsec: 10 }, { nrThrottled: 1, throttledUsec: 10 }, 60_000),
    ).toEqual({ throttledPeriodsDelta: 0, throttledUsecDelta: 0, throttledPct: 0 });
  });

  it("has no delta for the first reading, a counter reset, or an empty window", () => {
    const none = { throttledPeriodsDelta: null, throttledUsecDelta: null, throttledPct: null };
    const reading = { nrThrottled: 37, throttledUsec: 4_500_000 };
    expect(computeThrottleDelta(null, reading, 60_000)).toEqual(none);
    expect(computeThrottleDelta(reading, null, 60_000)).toEqual(none);
    // A recreated cgroup starts its counters again: a decrease is a reset, not negative throttling.
    expect(computeThrottleDelta(reading, { nrThrottled: 2, throttledUsec: 5_000_000 }, 60_000)).toEqual(none);
    expect(computeThrottleDelta(reading, { nrThrottled: 40, throttledUsec: 100 }, 60_000)).toEqual(none);
    expect(computeThrottleDelta(reading, reading, 0)).toEqual(none);
  });
});

describe("cgroup memory", () => {
  const MEMORY_STAT = "anon 167772160\nfile 83886080\nkernel 4194304\nshmem 0\n";

  it("reads memory.current against memory.max, with anon and file from memory.stat", () => {
    expect(parseCgroupMemory("268435456\n", "536870912\n", MEMORY_STAT)).toEqual({
      currentBytes: 256 * MIB,
      limitBytes: 512 * MIB,
      anonBytes: 160 * MIB,
      fileBytes: 80 * MIB,
    });
  });

  it("has no limit when memory.max is 'max', absent or not a real limit", () => {
    expect(parseCgroupMemory("268435456", "max\n", MEMORY_STAT)?.limitBytes).toBeNull();
    expect(parseCgroupMemory("268435456", null, MEMORY_STAT)?.limitBytes).toBeNull();
    expect(parseCgroupMemory("268435456", "0", MEMORY_STAT)?.limitBytes).toBeNull();
    expect(parseCgroupMemory("268435456", String(2 ** 63), MEMORY_STAT)?.limitBytes).toBeNull();
  });

  it("has no anon or file split without memory.stat or its keys", () => {
    expect(parseCgroupMemory("268435456", "536870912", null)).toEqual({
      currentBytes: 256 * MIB,
      limitBytes: 512 * MIB,
      anonBytes: null,
      fileBytes: null,
    });
    expect(parseCgroupMemory("268435456", "536870912", "anon 5\n")).toMatchObject({ anonBytes: 5, fileBytes: null });
  });

  it("is null without a readable memory.current (cgroup v1, not Linux)", () => {
    expect(parseCgroupMemory(null, "536870912", MEMORY_STAT)).toBeNull();
    expect(parseCgroupMemory("", "536870912", MEMORY_STAT)).toBeNull();
    expect(parseCgroupMemory("max", "536870912", MEMORY_STAT)).toBeNull();
    expect(parseCgroupMemory("-1", "536870912", MEMORY_STAT)).toBeNull();
  });
});

describe("readHostStats", () => {
  it("reads the container's limits from the cgroup files it is given", () => {
    const files: Record<string, string> = {
      [CGROUP_CPU_MAX_PATH]: "50000 100000\n",
      [CGROUP_MEMORY_MAX_PATH]: "536870912\n",
      [CGROUP_CPU_STAT_PATH]: "nr_periods 100\nnr_throttled 7\nthrottled_usec 350000\n",
      [CGROUP_MEMORY_CURRENT_PATH]: "268435456\n",
      [CGROUP_MEMORY_STAT_PATH]: "anon 1048576\nfile 2097152\n",
    };
    const read = vi.fn((path: string) => files[path] ?? null);

    const s = readHostStats(read);

    expect(read).toHaveBeenCalledWith(CGROUP_CPU_MAX_PATH);
    expect(read).toHaveBeenCalledWith(CGROUP_MEMORY_MAX_PATH);
    expect(read).toHaveBeenCalledWith(CGROUP_CPU_STAT_PATH);
    expect(s.cpuQuotaCores).toBe(0.5);
    expect(s.memoryLimitBytes).toBe(536870912);
    expect(s.cpuThrottle).toEqual({ nrThrottled: 7, throttledUsec: 350_000 });
    expect(read).toHaveBeenCalledWith(CGROUP_MEMORY_CURRENT_PATH);
    expect(read).toHaveBeenCalledWith(CGROUP_MEMORY_STAT_PATH);
    expect(s.cgroupMemory).toEqual({
      currentBytes: 256 * MIB,
      limitBytes: 512 * MIB,
      anonBytes: MIB,
      fileBytes: 2 * MIB,
    });
  });

  it("reads no throttling and no cgroup memory when the cgroup files are missing", () => {
    const s = readHostStats(() => null);
    expect(s.cpuThrottle).toBeNull();
    expect(s.cgroupMemory).toBeNull();
  });

  it("reads plausible counters from this process", () => {
    const s = readHostStats();
    expect(s.cpuCount).toBeGreaterThan(0);
    expect(s.cpuTotalMs).toBeGreaterThanOrEqual(s.cpuIdleMs);
    expect(s.memTotalBytes).toBeGreaterThan(0);
    expect(s.rssBytes).toBeGreaterThan(0);
    expect(s.loadAvg).toHaveLength(3);
  });
});

function fakePort(readings: HostStats[], overrides: Partial<HostTelemetryPort> = {}) {
  const rows: HostSampleRow[] = [];
  const port: HostTelemetryPort = {
    read: vi.fn(() => {
      const next = readings.shift();
      if (!next) throw new Error("no more readings");
      return next;
    }),
    jobsInFlightPeak: vi.fn(() => 2),
    record: vi.fn(async (row: HostSampleRow) => {
      rows.push(row);
    }),
    ...overrides,
  };
  return { port, rows };
}

describe("createHostSampler", () => {
  it("primes on creation and records the window on each tick", async () => {
    const third = { ...CURR, at: new Date("2026-10-07T10:02:00.000Z"), cpuTotalMs: 1_240_000, cpuIdleMs: 1_100_000 };
    const { port, rows } = fakePort([PREV, CURR, third]);
    const sampler = createHostSampler(port);

    await sampler.tick();
    await sampler.tick();

    expect(rows.map((r) => [r.sampledAt.toISOString(), r.hostCpuPct, r.jobsInFlightMax])).toEqual([
      ["2026-10-07T10:01:00.000Z", 25, 2],
      ["2026-10-07T10:02:00.000Z", 8.33, 2],
    ]);
  });

  it("logs a failed write once, carries on, and keeps the new baseline", async () => {
    const third = { ...CURR, at: new Date("2026-10-07T10:02:00.000Z"), cpuTotalMs: 1_240_000, cpuIdleMs: 1_100_000 };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const record = vi.fn(async () => {
      throw new Error('relation "public.worker_host_samples" does not exist');
    });
    const { port } = fakePort([PREV, CURR, third], { record });
    const sampler = createHostSampler(port);

    await expect(sampler.tick()).resolves.toBeUndefined();
    await expect(sampler.tick()).resolves.toBeUndefined();

    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[1]).toEqual([expect.objectContaining({ windowMs: 60_000 })]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("survives a failed read at creation and on a tick, recording nothing and logging once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { port, rows } = fakePort([]);
    const sampler = createHostSampler(port);

    await expect(sampler.tick()).resolves.toBeUndefined();

    // One read at creation, one on the tick; both threw, so no peak was taken and nothing written.
    expect(port.read).toHaveBeenCalledTimes(2);
    expect(port.jobsInFlightPeak).not.toHaveBeenCalled();
    expect(port.record).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("read failed");
  });

  it("recovers after a failed first read: the next tick primes, the one after records", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const readings = [CURR];
    const read = vi
      .fn<() => HostStats>()
      .mockImplementationOnce(() => {
        throw new Error("EIO");
      })
      .mockImplementationOnce(() => PREV)
      .mockImplementation(() => readings.shift() ?? CURR);
    const { port, rows } = fakePort([], { read });
    const sampler = createHostSampler(port);

    await sampler.tick();
    expect(rows).toEqual([]);
    await sampler.tick();
    expect(rows.map((r) => r.windowMs)).toEqual([60_000]);
  });

  it("skips a window it cannot measure, keeps its jobs peak for the next, and says so once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const later = { ...CURR, at: new Date("2026-10-07T10:02:00.000Z"), cpuTotalMs: 1_240_000, cpuIdleMs: 1_100_000 };
    const { port, rows } = fakePort([PREV, PREV, later]);
    const sampler = createHostSampler(port);

    await sampler.tick();
    expect(rows).toEqual([]);
    expect(port.jobsInFlightPeak).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("unmeasurable window");

    await sampler.tick();
    expect(port.jobsInFlightPeak).toHaveBeenCalledTimes(1);
    expect(rows.map((r) => r.jobsInFlightMax)).toEqual([2]);
  });
});

describe("startHostSampler", () => {
  it("ticks every HOST_SAMPLE_INTERVAL_MS on an unref'd timer, and stop clears it", () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const tick = vi.fn(async () => {});

    const stop = startHostSampler(undefined, { tick });

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), HOST_SAMPLE_INTERVAL_MS);
    const timer = setIntervalSpy.mock.results[0]?.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    vi.advanceTimersByTime(HOST_SAMPLE_INTERVAL_MS - 1);
    expect(tick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(tick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2 * HOST_SAMPLE_INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(3);

    stop();
    vi.advanceTimersByTime(5 * HOST_SAMPLE_INTERVAL_MS);
    expect(tick).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("jobs in flight", () => {
  const telemetryPort = {
    now: () => new Date(),
    stillQueued: async () => false,
    record: async () => {},
  };

  it("reports the peak of concurrent timeJob runs since the last read", async () => {
    const releases: Array<() => void> = [];
    const hold = () => new Promise<void>((resolve) => releases.push(resolve));
    const runs = [1, 2, 3].map((msgId) =>
      timeJob("entry_pipeline", { msgId, readCt: 1 }, null, hold, telemetryPort),
    );
    await Promise.resolve();

    expect(takeJobsInFlightPeak()).toBe(3);

    for (const release of releases.splice(0, 2)) release();
    await Promise.all(runs.slice(0, 2));
    // The second window began with all three running.
    expect(takeJobsInFlightPeak()).toBe(3);

    for (const release of releases) release();
    await Promise.all(runs);
    // The third began with one still running; the fourth with none.
    expect(takeJobsInFlightPeak()).toBe(1);
    expect(takeJobsInFlightPeak()).toBe(0);
  });

  it("counts a run that throws as finished", async () => {
    await expect(
      timeJob("seed_prompts", { msgId: 9, readCt: 1 }, null, async () => {
        throw new Error("boom");
      }, telemetryPort),
    ).rejects.toThrow("boom");
    expect(takeJobsInFlightPeak()).toBe(1);
    expect(takeJobsInFlightPeak()).toBe(0);
  });
});
