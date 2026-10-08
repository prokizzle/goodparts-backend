/**
 * GOO-973 guardrails, held at the source: the Jev client is not wired into production. Neither
 * the person-duplicates stage, nor pipeline.ts, nor either worker entry point reaches src/jev/,
 * directly or through any chain of relative imports. And no JEV_* variable is read at boot:
 * config.ts never names one, and importing the client reads none.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const JEV_DIR = join(SRC, "jev");

/**
 * Relative specifiers of every static import/export-from and dynamic import() in a source,
 * quoted or written as a no-substitution template literal.
 */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'`])(\.{1,2}\/[^"'`$]+)\1/g;

/**
 * Every import() call whose argument is not a single literal the walker can read: a variable,
 * a concatenation, or a template with a substitution. No static walker can resolve those, so
 * the guarded graph must not contain one at all.
 */
const COMPUTED_IMPORT = /\bimport\s*\((?!\s*(["'`])[^"'`$]*\1\s*\))[^)]*\)?/g;

/** End of the string or template literal opening at `start`; '/" literals stop at a newline. */
function literalEnd(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length && source[i] !== quote && (quote === "`" || source[i] !== "\n")) {
    i += source[i] === "\\" ? 2 : 1;
  }
  return i + 1;
}

/** The source with its comments blanked, so prose like "import (a journal export)" is not code. */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const pair = source.slice(i, i + 2);
    if (pair === "//") {
      const eol = source.indexOf("\n", i);
      i = eol < 0 ? source.length : eol;
    } else if (pair === "/*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
      out += " ";
    } else if (source[i] === '"' || source[i] === "'" || source[i] === "`") {
      const end = literalEnd(source, i);
      out += source.slice(i, end);
      i = end;
    } else {
      out += source[i];
      i += 1;
    }
  }
  return out;
}

const computedImports = (source: string): string[] =>
  [...stripComments(source).matchAll(COMPUTED_IMPORT)].map((m) => m[0]);

const isFile = (path: string): boolean => existsSync(path) && statSync(path).isFile();

/**
 * The source file a relative specifier loads, as NodeNext resolves it: `./x.js`, `.mjs` and
 * `.cjs` name `./x.ts` (rewriteRelativeImportExtensions), and a bare `./x` is `./x.ts` or
 * `./x/index.ts`. A specifier that resolves to nothing is kept as written, so a path into
 * src/jev/ is still reported even when no file matches it.
 */
function resolveSpecifier(fromFile: string, specifier: string): string {
  const path = resolve(dirname(fromFile), specifier);
  const candidates = /\.[cm]?js$/.test(path)
    ? [path.replace(/\.[cm]?js$/, ".ts"), path.replace(/\.[cm]?js$/, ".tsx")]
    : [path, `${path}.ts`, `${path}.tsx`, join(path, "index.ts")];
  return candidates.find(isFile) ?? path;
}

function relativeImports(file: string, source: string): string[] {
  return [...source.matchAll(SPECIFIER)].map((m) => resolveSpecifier(file, m[2]!));
}

/** Every path reachable from `entry` (whose source may be given) through relative imports. */
function importGraph(entry: string, entrySource?: string): Set<string> {
  const seen = new Set<string>();
  const queue: Array<[string, string | undefined]> = [[entry, entrySource]];
  while (queue.length > 0) {
    const [file, given] = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = given ?? (isFile(file) && /\.tsx?$/.test(file) ? readFileSync(file, "utf8") : "");
    for (const next of relativeImports(file, source)) queue.push([next, undefined]);
  }
  return seen;
}

const inJev = (path: string): boolean => path === JEV_DIR || path.startsWith(JEV_DIR + "/");

const reachesJev = (entry: string, entrySource?: string): string[] =>
  [...importGraph(entry, entrySource)].filter(inJev).map((f) => relative(SRC, f));

const stageFiles = readdirSync(join(SRC, "stages"))
  .filter((name) => name.startsWith("detect-person-duplicates") && name.endsWith(".ts"))
  .map((name) => join(SRC, "stages", name));

describe("the Jev client stays out of production", () => {
  it("the graph walker sees real imports (sanity: pipeline reaches the stage, the client reaches its contract)", () => {
    expect(stageFiles.length).toBeGreaterThan(0);
    const pipeline = importGraph(join(SRC, "pipeline.ts"));
    expect(pipeline.has(join(SRC, "stages/detect-person-duplicates.ts"))).toBe(true);
    expect(pipeline.has(join(SRC, "observability.ts"))).toBe(true);
    expect(reachesJev(join(SRC, "jev/client.ts"))).toContain("jev/contract.ts");
  });

  it.each([
    ['import { askJev } from "./jev/client.ts";', "jev/client.ts"],
    ['import { askJev } from "./jev/client.js";', "jev/client.ts"],
    ['import { askJev } from "./jev/client.mjs";', "jev/client.ts"],
    ['import { askJev } from "./jev/client";', "jev/client.ts"],
    ['export { askJev } from "./jev/client.js";', "jev/client.ts"],
    ['const jev = await import("./jev/client.js");', "jev/client.ts"],
    ["const jev = await import(`./jev/client.js`);", "jev/client.ts"],
    ["const jev = await import(`./jev/client.ts`);", "jev/client.ts"],
    ["void import( `../src/jev/client` );", "jev/client.ts"],
    ['import * as jev from "./jev";', "jev"],
  ])("the walker catches a Jev import however it is spelled: %s", (line, reached) => {
    const found = reachesJev(join(SRC, "pipeline.ts"), `${readFileSync(join(SRC, "pipeline.ts"), "utf8")}\n${line}\n`);
    expect(found).toContain(reached);
  });

  it.each([
    ...stageFiles.map((f) => relative(SRC, f)),
    "pipeline.ts",
    "worker.ts",
    "index.ts",
  ])("%s does not import src/jev/, directly or transitively", (file) => {
    expect(reachesJev(join(SRC, file))).toEqual([]);
  });

  it.each([
    "const m = './jev/client.js'; await import(m);",
    // A template with a substitution; split so the test line itself is not one.
    "await import(`./jev/$" + "{name}.js`);",
    "await import('./jev/' + name);",
  ])("a computed import() specifier fails the guard instead of slipping past it: %s", (line) => {
    expect(computedImports(`${readFileSync(join(SRC, "pipeline.ts"), "utf8")}\n${line}\n`)).toHaveLength(1);
  });

  it.each([
    ...stageFiles.map((f) => relative(SRC, f)),
    "pipeline.ts",
    "worker.ts",
    "index.ts",
  ])("%s reaches no import() whose specifier the walker cannot read", (file) => {
    const computed = [...importGraph(join(SRC, file))]
      .filter((f) => isFile(f) && /\.tsx?$/.test(f))
      .flatMap((f) => computedImports(readFileSync(f, "utf8")).map((call) => `${relative(SRC, f)}: ${call}`));
    expect(computed).toEqual([]);
  });

  it("names no JEV_* variable in the boot config", () => {
    expect(readFileSync(join(SRC, "config.ts"), "utf8")).not.toContain("JEV_");
  });
});

describe("no JEV_* read at import", () => {
  const realEnv = process.env;
  afterEach(() => {
    process.env = realEnv;
    vi.resetModules();
  });

  it("importing the client, its config and its contract reads no JEV_* variable", async () => {
    const touched = new Set<string>();
    const note = (key: string | symbol) => {
      if (typeof key === "string") touched.add(key);
    };
    process.env = new Proxy(realEnv, {
      get(target, key, receiver) {
        note(key);
        return Reflect.get(target, key, receiver);
      },
      has(target, key) {
        note(key);
        return Reflect.has(target, key);
      },
      getOwnPropertyDescriptor(target, key) {
        note(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    vi.resetModules();
    await import("../jev/client.ts");
    await import("../jev/config.ts");
    await import("../jev/contract.ts");
    await import("../jev/pricing.ts");
    // Sanity: the proxy does see reads (config.ts reads DATABASE_URL at import).
    expect(touched.has("DATABASE_URL")).toBe(true);
    expect([...touched].filter((k) => k.startsWith("JEV_"))).toEqual([]);
  });
});
