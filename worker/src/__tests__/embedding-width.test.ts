import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  BEDROCK_WIDTH,
  embeddingColumns,
  embeddingColumnsFor,
  isEmbeddingOfWidth,
  isEmbeddingWidth,
} from "../embedding-width.ts";

/**
 * GOO-874 gave every 1536 column a 1024 sibling; GOO-887 retired the gateway route and its 1536
 * row. The worker now reads and writes the 1024 columns only. These pin the mapping, that boot
 * refuses any other width (the legacy 1536 included), and that no other source file names a
 * width, a 1024 column, or a legacy 1536 column.
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("embeddingColumnsFor", () => {
  it("maps Titan V2's width to the 1024 columns", () => {
    expect(embeddingColumnsFor(1024)).toEqual({
      dimensions: 1024,
      vector: "embedding_1024",
      hash: "embedding_1024_hash",
    });
  });

  it.each([1536, 768, 3072, 0, -1, 1024.5, Number.NaN])("refuses %p, the retired gateway width included", (width) => {
    expect(() => embeddingColumnsFor(width)).toThrow(/has no schema columns the worker may use/);
    expect(isEmbeddingWidth(width)).toBe(false);
  });

  it("is frozen, so no caller can repoint a column at runtime", () => {
    expect(Object.isFrozen(embeddingColumnsFor(BEDROCK_WIDTH))).toBe(true);
  });
});

describe("isEmbeddingOfWidth", () => {
  it("accepts exactly the width, all finite", () => {
    expect(isEmbeddingOfWidth(new Array(1024).fill(0.1), 1024)).toBe(true);
    expect(isEmbeddingOfWidth(new Array(1536).fill(0.1), 1024)).toBe(false);
    expect(isEmbeddingOfWidth([...new Array(1023).fill(0.1), Number.NaN], 1024)).toBe(false);
    expect(isEmbeddingOfWidth([], 1024)).toBe(false);
  });
});

describe("the worker selects its columns at boot", () => {
  it("reads and writes the 1024 columns by default, recall included", async () => {
    expect(embeddingColumns.dimensions).toBe(1024);
    expect(embeddingColumns.vector).toBe("embedding_1024");
    const recall = await import("../recallEvidence.ts");
    expect(recall.RECALL_EMBEDDING_DIM).toBe(1024);
    expect(recall.RECALL_MAX_DISTANCE).toBe(recall.RECALL_MAX_DISTANCE_BY_WIDTH[1024]);
  });

  it.each(["1536", "768"])("EMBEDDING_DIMENSIONS=%s stops the import", async (width) => {
    vi.stubEnv("EMBEDDING_DIMENSIONS", width);
    vi.resetModules();
    await expect(import("../embedding-width.ts")).rejects.toThrow(
      new RegExp(`EMBEDDING_DIMENSIONS=${width} has no schema columns`),
    );
  });
});

describe("embedStage writes the selected column", () => {
  async function runEmbedStage(): Promise<{ identifiers: string[]; texts: string[] }> {
    vi.doMock("../db.ts", () => {
      const sql = vi.fn((strings: TemplateStringsArray | string, ..._values: unknown[]) =>
        typeof strings === "string" ? { identifier: strings } : Promise.resolve([]),
      );
      return { sql };
    });
    vi.doMock("../llm.ts", async (importOriginal) => ({
      ...(await importOriginal<typeof import("../llm.ts")>()),
      embed: vi.fn(async () => [0.1, 0.2]),
    }));
    const { sql } = await import("../db.ts");
    const { embedStage } = await import("../stages/embed.ts");
    await embedStage.run({ entryId: "e", userId: "u", transcript: "words", cleanedTranscript: null });
    const calls = (sql as unknown as Mock).mock.calls;
    return {
      identifiers: calls.filter((c) => typeof c[0] === "string").map((c) => c[0] as string),
      texts: calls.filter((c) => Array.isArray(c[0])).map((c) => (c[0] as string[]).join("?")),
    };
  }

  afterEach(() => {
    vi.doUnmock("../db.ts");
    vi.doUnmock("../llm.ts");
  });

  it("writes embedding_1024 and never touches the legacy 1536 column", async () => {
    vi.resetModules();
    const { identifiers, texts } = await runEmbedStage();
    expect(identifiers).toEqual(["embedding_1024"]);
    expect(texts.some((t) => t.includes("update public.entries"))).toBe(true);
    expect(texts.some((t) => t.includes("= null"))).toBe(false);
  });
});

describe("no other source file names a width or a 1024 column", () => {
  const SRC = join(import.meta.dirname, "..");

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return name === "__tests__" ? [] : sourceFiles(path);
      return path.endsWith(".ts") ? [path] : [];
    });
  }

  const files = sourceFiles(SRC).map((path) => ({ rel: relative(SRC, path), text: readFileSync(path, "utf8") }));

  it("finds the source files it is meant to scan", () => {
    expect(files.map((f) => f.rel)).toEqual(expect.arrayContaining(["stages/embed.ts", "recallEvidence.ts", "retrieval.ts"]));
  });

  it("casts to the unconstrained halfvec everywhere: the column carries the width", () => {
    const offenders = files.filter((f) => /halfvec\(\d+\)/.test(f.text.replace(/^\s*(\/\/|\*).*$/gm, "")));
    expect(offenders.map((f) => f.rel)).toEqual([]);
  });

  it("names the 1024 columns only in embedding-width.ts", () => {
    const offenders = files.filter((f) => f.rel !== "embedding-width.ts" && /["'`]embedding_1024/.test(f.text));
    expect(offenders.map((f) => f.rel)).toEqual([]);
  });

  it("names no legacy 1536 column outside reembed.ts, the contract step's guard mirror", () => {
    // `embedding` and `embedding_hash` as SQL identifiers: the 1536 columns the contract step
    // drops. reembed.ts reads `embedding is not null` on purpose (its pending set is the
    // contract guard's); nothing else in the worker may read or write them (GOO-887).
    const legacy = /\bembedding(?:_hash)?\s+is\s+(?:not\s+)?null|sql\(\s*["'`]embedding(?:_hash)?["'`]\s*\)/;
    // The scan must catch the shapes it exists for, or it proves nothing.
    expect(legacy.test("where embedding is not null")).toBe(true);
    expect(legacy.test('set ${sql("embedding")} = ${v}')).toBe(true);
    expect(legacy.test("where embedding_1024 is null")).toBe(false);
    const offenders = files.filter((f) => f.rel !== "reembed.ts" && legacy.test(f.text));
    expect(offenders.map((f) => f.rel)).toEqual([]);
  });
});
