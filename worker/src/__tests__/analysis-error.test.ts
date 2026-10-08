import { beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * entries.analysis_error is a code plus fixed copy, never free text (GOO-1039, decision 031
 * item 4). The app renders the column verbatim to the person who recorded the entry, and the
 * processEntry catch used to write whatever an exception said into it.
 *
 * The postgres.js client is the double here, as in db-account-lock.test.ts: the rest of the
 * suite mocks db.ts wholesale, so only this level sees what the writers actually send.
 */
const h = vi.hoisted(() => {
  const recorded: { text: string; args: unknown[] }[] = [];
  let respond: (text: string) => unknown[] = () => [];
  function tag(strings: TemplateStringsArray, ...args: unknown[]): Promise<unknown[]> {
    recorded.push({ text: strings.join(" ? "), args });
    return Promise.resolve(respond(strings.join(" ? ")));
  }
  (tag as unknown as { begin: unknown }).begin = async (cb: (tx: typeof tag) => Promise<unknown>) =>
    await cb(tag);
  (tag as unknown as { end: unknown }).end = async () => {};
  return {
    recorded,
    sql: tag,
    setResponder(fn: (text: string) => unknown[]) {
      respond = fn;
    },
    reset() {
      recorded.length = 0;
      respond = () => [];
    },
  };
});

vi.mock("postgres", () => ({ default: () => h.sql }));

import { failEntryAndJob, failTranscription } from "../db.ts";
import { analysisErrorCodeFor, analysisErrorCopy, type AnalysisErrorCode } from "../analysis-error.ts";
import { ANALYSIS_ERROR_COPY } from "../analysis-error-codes.ts";
import { LlmTruncationError } from "../llm/shared.ts";
import { TRANSCRIPTION_TIMEOUT_CODE } from "../util.ts";

const USER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ENTRY = "11111111-1111-1111-1111-111111111111";

beforeEach(() => h.reset());

function entryUpdate() {
  const write = h.recorded.find((q) => q.text.includes("update public.entries"));
  if (!write) throw new Error("no entries update was sent");
  return write;
}

describe("analysisErrorCopy", () => {
  it("returns the manifest's copy for every code", () => {
    for (const code of Object.keys(ANALYSIS_ERROR_COPY) as AnalysisErrorCode[]) {
      expect(analysisErrorCopy(code)).toBe(ANALYSIS_ERROR_COPY[code]);
      expect(analysisErrorCopy(code).length).toBeGreaterThan(0);
    }
    expect(analysisErrorCopy("audio_missing")).toBe(
      "We couldn't find the recording for this entry, so it couldn't be analysed.",
    );
    expect(analysisErrorCopy("analysis_truncated")).toBe(
      "This one was too much for the analysis to finish in one pass. Your recording is safe — try again.",
    );
  });

  it("refuses a value outside the manifest at runtime as well as at compile time", () => {
    // @ts-expect-error -- not an AnalysisErrorCode
    expect(() => analysisErrorCopy("audio missing")).toThrow(/not an analysis error code/);
  });

  it("keeps the transcription-timeout branch on a manifest code", () => {
    expect(Object.keys(ANALYSIS_ERROR_COPY)).toContain(TRANSCRIPTION_TIMEOUT_CODE);
  });
});

describe("analysisErrorCodeFor", () => {
  it("chooses by error class, never by message", () => {
    expect(analysisErrorCodeFor(new LlmTruncationError("operator detail"))).toBe("analysis_truncated");
    expect(analysisErrorCodeFor(new Error("persons roster unavailable"))).toBe("analysis_failed");
    // An ordinary error that happens to SAY truncation is still an ordinary error.
    expect(analysisErrorCodeFor(new Error(analysisErrorCopy("analysis_truncated")))).toBe("analysis_failed");
    expect(analysisErrorCodeFor(new Error("response truncated (finish_reason=length)"))).toBe("analysis_failed");
    expect(analysisErrorCodeFor("a bare string")).toBe("analysis_failed");
    expect(analysisErrorCodeFor(undefined)).toBe("analysis_failed");
  });
});

describe("the two entry-failure writers", () => {
  it("failEntryAndJob writes the code and its copy to the entry and the detail to the job", async () => {
    h.setResponder((text) => (text.includes("returning") ? [{ id: ENTRY, entry_id: ENTRY }] : []));

    expect(await failEntryAndJob(ENTRY, "audio_missing", "audio_path missing", { owner: USER })).toBe(true);

    const entry = entryUpdate();
    expect(entry.text).toMatch(/analysis_error = +\?/);
    expect(entry.text).toMatch(/analysis_error_code = +\?/);
    expect(entry.args).toContain(analysisErrorCopy("audio_missing"));
    expect(entry.args).toContain("audio_missing");
    expect(entry.args).not.toContain("audio_path missing");
    const job = h.recorded.find((q) => q.text.includes("update public.pipeline_jobs"));
    expect(job?.args).toContain("audio_path missing");
  });

  it("failTranscription writes the code and its copy to the entry", async () => {
    h.setResponder((text) => {
      if (text.includes("select user_id from public.entries")) return [{ user_id: USER }];
      if (text.includes("update public.entries")) return [{ id: ENTRY, user_id: USER }];
      return [];
    });

    expect(await failTranscription(ENTRY, "t_9", "transcription_failed", "assemblyai status: error")).toBe(true);

    const entry = entryUpdate();
    expect(entry.text).toMatch(/analysis_error_code = +\?/);
    expect(entry.args).toContain(analysisErrorCopy("transcription_failed"));
    expect(entry.args).toContain("transcription_failed");
    expect(entry.args).not.toContain("assemblyai status: error");
  });

  it("accept only an AnalysisErrorCode, not a sentence", () => {
    // Never awaited: these lines exist for the typechecker (npm run typecheck covers tests).
    const typeOnly = (): unknown[] => [
      // @ts-expect-error -- free text is not an AnalysisErrorCode
      failEntryAndJob(ENTRY, "Pipeline failed repeatedly. Please try again.", "x", { owner: USER }),
      // @ts-expect-error -- an exception message is a string, not an AnalysisErrorCode
      failTranscription(ENTRY, "t_9", new Error("boom").message, "x"),
    ];
    expect(typeof typeOnly).toBe("function");
  });
});

/**
 * The grep half of the guard. The type above stops a string reaching the two writers; this
 * stops a third writer appearing that bypasses them, in SQL or through supabase-js.
 */
describe("only the two writers ever set entries.analysis_error", () => {
  const srcDir = join(import.meta.dirname, "..");
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sources(path);
      return name.endsWith(".ts") ? [path] : [];
    });
  }
  const files = sources(srcDir).map((path) => ({
    rel: path.slice(srcDir.length + 1),
    text: readFileSync(path, "utf8"),
  }));

  it("finds the worker's sources", () => {
    expect(files.map((f) => f.rel)).toEqual(expect.arrayContaining(["db.ts", "pipeline.ts", "worker.ts", "index.ts"]));
  });

  it("writes a non-null analysis_error only as the copy of a typed code, in db.ts", () => {
    const writes = files.flatMap(({ rel, text }) =>
      [...text.matchAll(/\banalysis_error\s*=(?!=)\s*(?!null\b)(\S+)/g)].map((m) => `${rel}: ${m[1]}`),
    );
    // The interpolation as written in the SQL template, `${analysisErrorCopy(code)}`.
    const copyOfCode = "$" + "{analysisErrorCopy(code)},";
    expect(writes).toEqual([`db.ts: ${copyOfCode}`, `db.ts: ${copyOfCode}`]);
  });

  // Every non-null `analysis_error_code = ...` is either the writers' typed `code` or a
  // comparison against TRANSCRIPTION_TIMEOUT_CODE (a where clause, typed against the manifest
  // in util.ts). No literal and no other expression.
  it("sets analysis_error_code only from the typed code", () => {
    const uses = files.flatMap(({ rel, text }) =>
      [...text.matchAll(/\banalysis_error_code\s*=(?!=)\s*(?!null\b)(\S+?)[,)\s]/g)].map((m) => `${rel}: ${m[1]}`),
    );
    const timeout = "$" + "{TRANSCRIPTION_TIMEOUT_CODE}";
    const typedCode = "$" + "{code}";
    expect(uses.filter((u) => !u.endsWith(`: ${timeout}`))).toEqual([`db.ts: ${typedCode}`, `db.ts: ${typedCode}`]);
  });

  it("never names analysis_error as an object key outside a row type", () => {
    const keys = files.flatMap(({ rel, text }) =>
      text
        .split("\n")
        .filter((line) => /["']?\banalysis_error["']?\s*:/.test(line))
        .filter((line) => !/^\s*analysis_error: string \| null;\s*$/.test(line))
        .map((line) => `${rel}: ${line.trim()}`),
    );
    expect(keys).toEqual([]);
  });
});
