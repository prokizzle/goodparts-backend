import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  BEDROCK_WIDTH,
  GATEWAY_WIDTH,
  embeddingColumns,
  embeddingColumnsFor,
  isEmbeddingOfWidth,
  isEmbeddingWidth,
} from "../embedding-width.ts";

/**
 * GOO-874: the worker picks its embedding columns from EMBEDDING_DIMENSIONS through one helper,
 * so the 1536 (gateway) and 1024 (Bedrock) vectors never meet. These pin the mapping, what each
 * route selects at boot, and that no other source file names a width or a 1024 column.
 */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("embeddingColumnsFor", () => {
  it("maps the gateway width to the original columns", () => {
    expect(embeddingColumnsFor(1536)).toEqual({
      dimensions: 1536,
      vector: "embedding",
      hash: "embedding_hash",
      staleOnEntryWrite: "embedding_1024",
    });
  });

  it("maps the Bedrock width to the 1024 siblings, and leaves the 1536 column alone on write", () => {
    expect(embeddingColumnsFor(1024)).toEqual({
      dimensions: 1024,
      vector: "embedding_1024",
      hash: "embedding_1024_hash",
      staleOnEntryWrite: null,
    });
  });

  it.each([768, 3072, 0, -1, 1024.5, Number.NaN])("refuses %p, for which the schema has no column", (width) => {
    expect(() => embeddingColumnsFor(width)).toThrow(/has no schema columns/);
    expect(isEmbeddingWidth(width)).toBe(false);
  });

  it("is frozen, so no caller can repoint a column at runtime", () => {
    expect(Object.isFrozen(embeddingColumnsFor(GATEWAY_WIDTH))).toBe(true);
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

describe("the route selects its columns at boot", () => {
  it("the gateway (the unit suite's default) reads and writes the 1536 columns", () => {
    expect(embeddingColumns.dimensions).toBe(1536);
    expect(embeddingColumns.vector).toBe("embedding");
  });

  it("Bedrock reads and writes the 1024 columns, recall included", async () => {
    vi.stubEnv("LLM_PROVIDER", "bedrock");
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.resetModules();
    const width = await import("../embedding-width.ts");
    expect(width.embeddingColumns.vector).toBe("embedding_1024");
    const recall = await import("../recallEvidence.ts");
    expect(recall.RECALL_EMBEDDING_DIM).toBe(1024);
    expect(recall.RECALL_MAX_DISTANCE).toBe(recall.RECALL_MAX_DISTANCE_BY_WIDTH[1024]);
  });

  it("an EMBEDDING_DIMENSIONS with no columns stops the import", async () => {
    vi.stubEnv("EMBEDDING_DIMENSIONS", "768");
    vi.resetModules();
    await expect(import("../embedding-width.ts")).rejects.toThrow(/EMBEDDING_DIMENSIONS=768 has no schema columns/);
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

  it("the gateway writes embedding and nulls the stale 1024 sibling", async () => {
    vi.resetModules();
    const { identifiers, texts } = await runEmbedStage();
    expect(identifiers).toEqual(["embedding", "embedding_1024"]);
    expect(texts.some((t) => t.includes("update public.entries"))).toBe(true);
    expect(texts.some((t) => t.includes("= null"))).toBe(true);
  });

  it("Bedrock writes embedding_1024 and leaves embedding alone", async () => {
    vi.stubEnv("LLM_PROVIDER", "bedrock");
    vi.stubEnv("AI_GATEWAY_API_KEY", "");
    vi.resetModules();
    const { identifiers, texts } = await runEmbedStage();
    expect(identifiers).toEqual(["embedding_1024"]);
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
});
