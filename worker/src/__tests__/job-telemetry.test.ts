import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetJobTelemetryForTests,
  timeJob,
  type JobRunRow,
  type JobTelemetryPort,
} from "../job-telemetry.ts";

const T0 = new Date("2026-10-07T10:00:00.000Z");
const T1 = new Date("2026-10-07T10:00:12.500Z");
const ENQUEUED = new Date("2026-10-07T09:59:58.000Z");

function fakePort(overrides: Partial<JobTelemetryPort> = {}): JobTelemetryPort & { rows: JobRunRow[] } {
  const rows: JobRunRow[] = [];
  const clock = [T0, T1];
  return {
    rows,
    now: () => clock.shift() ?? T1,
    stillQueued: vi.fn(async () => false),
    record: vi.fn(async (row: JobRunRow) => {
      rows.push(row);
    }),
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetJobTelemetryForTests();
});

describe("timeJob", () => {
  it("records the run's start, finish, wait inputs and a retired outcome", async () => {
    const port = fakePort();
    const run = vi.fn(async () => {});

    await timeJob("entry_pipeline", { msgId: 7, readCt: 1, enqueuedAt: ENQUEUED }, 4, run, port);

    expect(run).toHaveBeenCalledTimes(1);
    expect(port.stillQueued).toHaveBeenCalledWith("entry_pipeline", 7);
    expect(port.rows).toEqual([
      {
        queue: "entry_pipeline",
        msgId: 7,
        readCt: 1,
        enqueuedAt: ENQUEUED,
        startedAt: T0,
        finishedAt: T1,
        outcome: "retired",
        queueLength: 4,
      },
    ]);
  });

  it("calls a message still in its queue left for redelivery", async () => {
    const port = fakePort({ stillQueued: vi.fn(async () => true) });

    await timeJob("transcription", { msgId: 8, readCt: 3, enqueuedAt: ENQUEUED }, 1, async () => {}, port);

    expect(port.rows[0]?.outcome).toBe("left");
    expect(port.rows[0]?.readCt).toBe(3);
  });

  it("records a throw as an error, without asking the queue, and rethrows it", async () => {
    const port = fakePort();
    const boom = new Error("boom");

    await expect(
      timeJob("seed_prompts", { msgId: 9, readCt: 1 }, null, async () => {
        throw boom;
      }, port),
    ).rejects.toBe(boom);

    expect(port.stillQueued).not.toHaveBeenCalled();
    expect(port.rows[0]).toMatchObject({ outcome: "error", enqueuedAt: null, queueLength: null });
  });

  it("records unknown when the queue cannot be asked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const port = fakePort({
      stillQueued: vi.fn(async () => {
        throw new Error("db down");
      }),
    });

    await timeJob("post_enrichment", { msgId: 10, readCt: 1, enqueuedAt: ENQUEUED }, 2, async () => {}, port);

    expect(port.rows[0]?.outcome).toBe("unknown");
  });

  it("never fails the job when the row cannot be written, and warns once per process", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const port = fakePort({
      record: vi.fn(async () => {
        throw new Error('relation "public.worker_job_runs" does not exist');
      }),
    });
    const run = vi.fn(async () => {});

    await expect(
      timeJob("entry_pipeline", { msgId: 11, readCt: 1, enqueuedAt: ENQUEUED }, 1, run, port),
    ).resolves.toBeUndefined();
    await timeJob("entry_pipeline", { msgId: 12, readCt: 1, enqueuedAt: ENQUEUED }, 1, run, port);

    expect(run).toHaveBeenCalledTimes(2);
    expect(port.record).toHaveBeenCalledTimes(2);
    const telemetryWarnings = warn.mock.calls.filter((call) => String(call[0]).includes("job telemetry"));
    expect(telemetryWarnings).toHaveLength(1);
  });

  it("keeps a run's own result when telemetry fails after a throw", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const boom = new Error("stage failed");
    const port = fakePort({
      record: vi.fn(async () => {
        throw new Error("insert failed");
      }),
    });

    await expect(
      timeJob("entry_pipeline", { msgId: 13, readCt: 1 }, 1, async () => {
        throw boom;
      }, port),
    ).rejects.toBe(boom);
  });
});
