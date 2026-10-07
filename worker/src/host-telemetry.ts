import { readFileSync } from "node:fs";
import os from "node:os";
import { sql } from "./db.ts";
import { takeJobsInFlightPeak } from "./job-telemetry.ts";

/**
 * Host telemetry (GOO-995, GOO-948 part b): once a minute the worker process samples the host it
 * runs on (an EC2 t4g.micro since GOO-945) and writes one public.worker_host_samples row. CPU,
 * load, memory and peak jobs in flight sit next to worker_job_runs, so "the box was saturated
 * while queue wait climbed" reads off data. No agent and no paid service: the numbers come from
 * Node itself.
 *
 * The row is content-free: host numbers only, never an account, entry, message or hostname.
 *
 * The worker runs in a container with its own CPU quota and memory limit (host-release.sh), which
 * host-wide numbers cannot show: a worker using its whole quota reads a quarter of a two-core
 * host, and it is OOM-killed while the host still has memory free. So each sample also records
 * the cgroup v2 limits and the worker's CPU and RSS against them. Off Linux, or with no limit,
 * those are null.
 *
 * CPU against the quota is utilization, not throttling: a worker averaging half its quota can
 * still be throttled by bursts inside each 100 ms period. Throttling comes from cpu.stat's
 * nr_throttled and throttled_usec counters, recorded per window.
 *
 * Likewise RSS is not what the OOM killer compares with memory.max: the cgroup is charged for
 * page cache, kernel memory and every process in it. So each sample also records memory.current
 * (with memory.stat's anon and file split) and its share of memory.max. RSS stays a figure of its
 * own.
 *
 * Best-effort, like job-telemetry.ts: a failure to sample or to write is logged once per kind per
 * process and swallowed, so the worker is safe to deploy before the migration.
 */

export const HOST_SAMPLE_INTERVAL_MS = 60_000;

export const CGROUP_CPU_MAX_PATH = "/sys/fs/cgroup/cpu.max";
export const CGROUP_MEMORY_MAX_PATH = "/sys/fs/cgroup/memory.max";
export const CGROUP_CPU_STAT_PATH = "/sys/fs/cgroup/cpu.stat";
export const CGROUP_MEMORY_CURRENT_PATH = "/sys/fs/cgroup/memory.current";
export const CGROUP_MEMORY_STAT_PATH = "/sys/fs/cgroup/memory.stat";

/** Above this a memory "limit" means none: cgroup v1 and some runtimes report ~2^63 for unlimited. */
const UNLIMITED_MEMORY_BYTES = 2 ** 60;

/** cgroup v2 cpu.stat's throttling counters: both cumulative since the cgroup was created. */
export interface CpuThrottleCounters {
  /** Enforcement periods in which the cgroup was throttled. */
  nrThrottled: number;
  /** Time the cgroup's runqueues spent throttled, summed over CPUs, in microseconds. */
  throttledUsec: number;
}

/** The throttling in one window; every field null when it cannot be measured. */
export interface CpuThrottleDelta {
  throttledPeriodsDelta: number | null;
  throttledUsecDelta: number | null;
  /** throttledUsecDelta as a share of the window. Summed over CPUs, so it can pass 100. */
  throttledPct: number | null;
}

/** The cgroup's memory charge, from memory.current, memory.max and memory.stat. */
export interface CgroupMemory {
  /** memory.current: everything the cgroup is charged for, the figure memory.max limits. */
  currentBytes: number;
  /** memory.max, or null when it is "max", absent or not a real limit. */
  limitBytes: number | null;
  /** memory.stat anon (not reclaimable without swap) and file (page cache), when present. */
  anonBytes: number | null;
  fileBytes: number | null;
}

/** One reading of the counters. CPU figures are cumulative, so a sample needs two readings. */
export interface HostStats {
  at: Date;
  cpuCount: number;
  /** Sum over every core of os.cpus() times, in ms: all modes, and idle alone. */
  cpuTotalMs: number;
  cpuIdleMs: number;
  /** process.cpuUsage() user + system, in microseconds. */
  processCpuMicros: number;
  loadAvg: readonly [number, number, number];
  rssBytes: number;
  heapUsedBytes: number;
  memTotalBytes: number;
  memAvailableBytes: number;
  /** The container's CPU quota in cores, or null when unlimited or unknown. */
  cpuQuotaCores: number | null;
  /** The container's memory limit, or null when unlimited or unknown. */
  memoryLimitBytes: number | null;
  /** cpu.stat's throttling counters, or null without cgroup v2's CPU controller. */
  cpuThrottle: CpuThrottleCounters | null;
  /** The cgroup's memory charge, or null without memory.current. */
  cgroupMemory: CgroupMemory | null;
}

export interface HostSampleRow {
  sampledAt: Date;
  windowMs: number;
  cpuCount: number;
  hostCpuPct: number;
  processCpuPct: number;
  load1m: number;
  load5m: number;
  load15m: number;
  rssBytes: number;
  heapUsedBytes: number;
  memTotalBytes: number;
  memAvailableBytes: number;
  jobsInFlightMax: number;
  cpuQuotaCores: number | null;
  memoryLimitBytes: number | null;
  /**
   * Process CPU as a share of the quota: utilization, where 100 means the whole quota was used.
   * Not throttling, which can happen well below 100; see throttledPct. Null without a quota.
   */
  workerCpuPctOfQuota: number | null;
  /** RSS as a share of the memory limit: the process alone, not the cgroup. Null without a limit. */
  rssPctOfLimit: number | null;
  throttledPeriodsDelta: number | null;
  throttledUsecDelta: number | null;
  throttledPct: number | null;
  cgroupMemCurrentBytes: number | null;
  cgroupMemAnonBytes: number | null;
  cgroupMemFileBytes: number | null;
  /** memory.current as a share of memory.max: 100 means the OOM killer. Null without either. */
  cgroupMemPctOfLimit: number | null;
}

export interface HostTelemetryPort {
  read(): HostStats;
  jobsInFlightPeak(): number;
  record(row: HostSampleRow): Promise<void>;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const nonNegative = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

/** cgroup v2 cpu.max ("<quota> <period>", or "max <period>") as cores, or null when unlimited. */
export function parseCpuMax(text: string | null): number | null {
  const [quota, period] = (text ?? "").trim().split(/\s+/);
  const cores = Number(quota) / Number(period);
  return Number.isFinite(cores) && cores > 0 ? cores : null;
}

/**
 * A cgroup v2 flat-keyed file (cpu.stat, memory.stat: one "<key> <value>" per line) as numbers.
 * Lines that are not a key and one finite number are skipped; a missing file is an empty map.
 */
export function parseFlatKeyed(text: string | null): ReadonlyMap<string, number> {
  const entries = (text ?? "")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length === 2 && parts[0] !== "" && Number.isFinite(Number(parts[1])))
    .map((parts) => [parts[0] as string, Number(parts[1])] as const);
  return new Map(entries);
}

/** cpu.stat's throttling counters, or null when the file or either key is absent. */
export function parseCpuStat(text: string | null): CpuThrottleCounters | null {
  const stat = parseFlatKeyed(text);
  const nrThrottled = stat.get("nr_throttled");
  const throttledUsec = stat.get("throttled_usec");
  if (nrThrottled === undefined || throttledUsec === undefined) return null;
  return { nrThrottled, throttledUsec };
}

const NO_THROTTLE_DELTA: CpuThrottleDelta = {
  throttledPeriodsDelta: null,
  throttledUsecDelta: null,
  throttledPct: null,
};

/**
 * The throttling between two cpu.stat readings. Null with no previous reading, with none now, or
 * when either counter went down: a recreated cgroup restarts them, and that is not negative time.
 */
export function computeThrottleDelta(
  prev: CpuThrottleCounters | null,
  curr: CpuThrottleCounters | null,
  windowMs: number,
): CpuThrottleDelta {
  if (prev === null || curr === null || !(windowMs > 0)) return NO_THROTTLE_DELTA;
  const periods = curr.nrThrottled - prev.nrThrottled;
  const usec = curr.throttledUsec - prev.throttledUsec;
  if (!(periods >= 0 && usec >= 0)) return NO_THROTTLE_DELTA;
  return {
    throttledPeriodsDelta: Math.round(periods),
    throttledUsecDelta: Math.round(usec),
    throttledPct: round2((100 * usec) / (windowMs * 1000)),
  };
}

/** A cgroup v2 byte count ("<bytes>"), or null when absent, "max" or not a non-negative number. */
function parseCgroupBytes(text: string | null): number | null {
  const trimmed = (text ?? "").trim();
  const bytes = Number(trimmed);
  return trimmed !== "" && Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
}

/**
 * The cgroup's memory charge from memory.current, memory.max and memory.stat. Null without a
 * readable memory.current; the limit is null when memory.max names none.
 */
export function parseCgroupMemory(
  current: string | null,
  max: string | null,
  stat: string | null,
): CgroupMemory | null {
  const currentBytes = parseCgroupBytes(current);
  if (currentBytes === null) return null;
  const memoryStat = parseFlatKeyed(stat);
  return {
    currentBytes,
    limitBytes: parseMemoryLimit(max, undefined),
    anonBytes: memoryStat.get("anon") ?? null,
    fileBytes: memoryStat.get("file") ?? null,
  };
}

/** The cgroup memory columns of a sample: all null without memory.current. */
function cgroupMemoryColumns(memory: CgroupMemory | null) {
  if (memory === null) {
    return { cgroupMemCurrentBytes: null, cgroupMemAnonBytes: null, cgroupMemFileBytes: null, cgroupMemPctOfLimit: null };
  }
  const whole = (n: number | null): number | null => (n === null ? null : Math.round(nonNegative(n)));
  const currentBytes = Math.round(nonNegative(memory.currentBytes));
  return {
    cgroupMemCurrentBytes: currentBytes,
    cgroupMemAnonBytes: whole(memory.anonBytes),
    cgroupMemFileBytes: whole(memory.fileBytes),
    cgroupMemPctOfLimit:
      memory.limitBytes !== null && memory.limitBytes > 0 ? round2((100 * currentBytes) / memory.limitBytes) : null,
  };
}

/**
 * The memory limit: cgroup v2 memory.max ("<bytes>" or "max"), else process.constrainedMemory().
 * Null when neither names a real limit.
 */
export function parseMemoryLimit(memoryMax: string | null, constrained: number | undefined): number | null {
  const real = (n: number): boolean => Number.isFinite(n) && n > 0 && n < UNLIMITED_MEMORY_BYTES;
  const fromCgroup = Number((memoryMax ?? "").trim());
  if ((memoryMax ?? "").trim() !== "" && real(fromCgroup)) return fromCgroup;
  return constrained !== undefined && real(constrained) ? constrained : null;
}

/**
 * Whether two readings span a window that can be measured: the clock moved forward, the CPU
 * counters advanced without going backwards, and the host reported its memory.
 */
export function measurableWindow(prev: HostStats, curr: HostStats): boolean {
  const windowMs = curr.at.getTime() - prev.at.getTime();
  const totalMs = curr.cpuTotalMs - prev.cpuTotalMs;
  const idleMs = curr.cpuIdleMs - prev.cpuIdleMs;
  return windowMs > 0 && totalMs > 0 && idleMs >= 0 && nonNegative(curr.memTotalBytes) > 0;
}

/** The sample for the window between two readings, or null when measurableWindow says there is none. */
export function computeHostSample(prev: HostStats, curr: HostStats, jobsInFlightMax: number): HostSampleRow | null {
  if (!measurableWindow(prev, curr)) return null;
  const windowMs = curr.at.getTime() - prev.at.getTime();
  const totalMs = curr.cpuTotalMs - prev.cpuTotalMs;
  const idleMs = curr.cpuIdleMs - prev.cpuIdleMs;
  const processMs = (curr.processCpuMicros - prev.processCpuMicros) / 1000;
  const processCpuPct = nonNegative((100 * processMs) / windowMs);
  const memTotalBytes = nonNegative(curr.memTotalBytes);
  const rssBytes = Math.round(nonNegative(curr.rssBytes));
  const cpuQuotaCores = curr.cpuQuotaCores !== null && curr.cpuQuotaCores > 0 ? curr.cpuQuotaCores : null;
  const memoryLimitBytes =
    curr.memoryLimitBytes !== null && curr.memoryLimitBytes > 0 ? Math.round(curr.memoryLimitBytes) : null;
  return {
    sampledAt: curr.at,
    windowMs,
    cpuCount: Math.max(1, curr.cpuCount),
    hostCpuPct: round2(clamp((100 * (totalMs - idleMs)) / totalMs, 0, 100)),
    processCpuPct: round2(nonNegative((100 * processMs) / windowMs)),
    load1m: round2(nonNegative(curr.loadAvg[0])),
    load5m: round2(nonNegative(curr.loadAvg[1])),
    load15m: round2(nonNegative(curr.loadAvg[2])),
    rssBytes,
    heapUsedBytes: Math.round(nonNegative(curr.heapUsedBytes)),
    memTotalBytes: Math.round(memTotalBytes),
    memAvailableBytes: Math.round(clamp(nonNegative(curr.memAvailableBytes), 0, memTotalBytes)),
    jobsInFlightMax: Math.max(0, Math.trunc(jobsInFlightMax)),
    cpuQuotaCores: cpuQuotaCores === null ? null : round2(cpuQuotaCores),
    memoryLimitBytes,
    workerCpuPctOfQuota: cpuQuotaCores === null ? null : round2(processCpuPct / cpuQuotaCores),
    rssPctOfLimit: memoryLimitBytes === null ? null : round2((100 * rssBytes) / memoryLimitBytes),
    ...computeThrottleDelta(prev.cpuThrottle, curr.cpuThrottle, windowMs),
    ...cgroupMemoryColumns(curr.cgroupMemory),
  };
}

/** A file's contents, or null when it cannot be read (no cgroup v2 here, or not Linux). */
function readOptional(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * The live counters from Node, plus the container's limits through `readFile` (injected for tests).
 * os.freemem() is MemAvailable on Linux.
 */
export function readHostStats(readFile: (path: string) => string | null = readOptional): HostStats {
  const memoryMax = readFile(CGROUP_MEMORY_MAX_PATH);
  const cpus = os.cpus();
  const times = cpus.reduce(
    (acc, cpu) => {
      const t = cpu.times;
      return {
        total: acc.total + t.user + t.nice + t.sys + t.idle + t.irq,
        idle: acc.idle + t.idle,
      };
    },
    { total: 0, idle: 0 },
  );
  const usage = process.cpuUsage();
  const memory = process.memoryUsage();
  const [load1, load5, load15] = os.loadavg();
  return {
    at: new Date(),
    cpuCount: cpus.length,
    cpuTotalMs: times.total,
    cpuIdleMs: times.idle,
    processCpuMicros: usage.user + usage.system,
    loadAvg: [load1 ?? 0, load5 ?? 0, load15 ?? 0],
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    memTotalBytes: os.totalmem(),
    memAvailableBytes: os.freemem(),
    cpuQuotaCores: parseCpuMax(readFile(CGROUP_CPU_MAX_PATH)),
    memoryLimitBytes: parseMemoryLimit(memoryMax, process.constrainedMemory()),
    cpuThrottle: parseCpuStat(readFile(CGROUP_CPU_STAT_PATH)),
    cgroupMemory: parseCgroupMemory(
      readFile(CGROUP_MEMORY_CURRENT_PATH),
      memoryMax,
      readFile(CGROUP_MEMORY_STAT_PATH),
    ),
  };
}

/** The real write: one row into public.worker_host_samples as the worker's postgres role. */
export async function recordHostSample(row: HostSampleRow): Promise<void> {
  await sql`
    insert into public.worker_host_samples
      (sampled_at, window_ms, cpu_count, host_cpu_pct, process_cpu_pct, load_1m, load_5m, load_15m,
       rss_bytes, heap_used_bytes, mem_total_bytes, mem_available_bytes, jobs_in_flight_max,
       cpu_quota_cores, memory_limit_bytes, worker_cpu_pct_of_quota, rss_pct_of_limit,
       throttled_periods_delta, throttled_usec_delta, throttled_pct,
       cgroup_mem_current_bytes, cgroup_mem_anon_bytes, cgroup_mem_file_bytes, cgroup_mem_pct_of_limit)
    values
      (${row.sampledAt}, ${row.windowMs}, ${row.cpuCount}, ${row.hostCpuPct}, ${row.processCpuPct},
       ${row.load1m}, ${row.load5m}, ${row.load15m}, ${row.rssBytes}, ${row.heapUsedBytes},
       ${row.memTotalBytes}, ${row.memAvailableBytes}, ${row.jobsInFlightMax},
       ${row.cpuQuotaCores}, ${row.memoryLimitBytes}, ${row.workerCpuPctOfQuota}, ${row.rssPctOfLimit},
       ${row.throttledPeriodsDelta}, ${row.throttledUsecDelta}, ${row.throttledPct},
       ${row.cgroupMemCurrentBytes}, ${row.cgroupMemAnonBytes}, ${row.cgroupMemFileBytes}, ${row.cgroupMemPctOfLimit})
  `;
}

const databasePort: HostTelemetryPort = {
  read: readHostStats,
  jobsInFlightPeak: takeJobsInFlightPeak,
  record: recordHostSample,
};

/** Failure kinds already logged this process: a missing table must not log once a minute. */
let warned: ReadonlySet<string> = new Set();

function warnOnce(kind: string, error: unknown): void {
  if (warned.has(kind)) return;
  warned = new Set([...warned, kind]);
  console.warn(`host telemetry: ${kind} failed (non-fatal, logged once)`, error);
}

export interface HostSampler {
  /** Take a reading, and record the window since the previous one. Never throws. */
  tick(): Promise<void>;
}

/**
 * A sampler primed with its first reading. Each tick reads the counters, records the window since
 * the previous reading, and keeps the new reading as the next baseline even when the write fails,
 * so one failed insert never stretches the next window.
 */
export function createHostSampler(port: HostTelemetryPort = databasePort): HostSampler {
  let prev: HostStats | null = null;
  try {
    prev = port.read();
  } catch (error) {
    warnOnce("read", error);
  }
  return {
    async tick() {
      let curr: HostStats;
      try {
        curr = port.read();
      } catch (error) {
        warnOnce("read", error);
        return;
      }
      const base = prev;
      prev = curr;
      if (!base) return;
      // Ask for the jobs peak only when a row will be written: reading it resets the gauge's
      // window, so a window that cannot be measured must leave its peak for the next one.
      if (!measurableWindow(base, curr)) {
        warnOnce("unmeasurable window", new Error("CPU counters or clock did not advance"));
        return;
      }
      const row = computeHostSample(base, curr, port.jobsInFlightPeak());
      if (!row) return;
      try {
        await port.record(row);
      } catch (error) {
        warnOnce("record", error);
      }
    },
  };
}

/** Sample every HOST_SAMPLE_INTERVAL_MS beside the poll loop. unref: never keeps the process alive. */
export function startHostSampler(
  intervalMs: number = HOST_SAMPLE_INTERVAL_MS,
  sampler: HostSampler = createHostSampler(),
): () => void {
  const timer = setInterval(() => void sampler.tick(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Test seam: forget which failures were already logged. */
export function resetHostTelemetryForTests(): void {
  warned = new Set();
}
