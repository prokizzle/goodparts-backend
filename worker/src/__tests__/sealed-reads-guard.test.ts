import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { SEALED_TABLES, type SealedTableName } from "../sealing/columns.ts";

/**
 * Decision 031 step 9b (GOO-1120): no worker module reads a plaintext sealed column for content
 * without its sealed copy, so the contract migration (step 15, GOO-1036) can drop the plaintext.
 *
 * Static, over every sql``, tx`` and db`` template outside sealing/ and the tests. A template
 * that names a sealed table (columns.ts) and uses one of its sealed columns is a finding unless:
 *
 * - in a select or returning list, the template also selects `<column>_enc` (opened through
 *   openRows or openerFor, with the plaintext as the step-15 fallback);
 * - in a predicate or order by, it is the enc-aware null test `col is [not] null or|and col_enc
 *   is [not] null`.
 *
 * Writes are not reads: an insert's column list and an update's SET clause are skipped.
 *
 * `canonical_name` is name data too (GOO-1129): not sealed, but derived from the name and dropped
 * at step 15. Selecting it is not a finding; matching on it in a predicate is (`=`, `<>`, `in`,
 * `any(...)`, a join's `on`), so name matches run in memory over opened names instead.
 *
 * Everything else is listed in ALLOWED with the reason, one entry per occurrence, and the list
 * must match exactly, so a fixed site has to leave it. `step10` entries are content predicates
 * (name equality, ilike) that move to GOO-1031's blind-index and ciphertext RPCs.
 */

const SRC = join(import.meta.dirname, "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "__tests__" || entry.name === "node_modules" || entry.name === "sealing") return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

/** The literal text of each sql``, tx`` or db`` template, with `${…}` interpolations blanked. */
function sqlTemplates(source: string): string[] {
  const out: string[] = [];
  // The worker's postgres.js handles: the pool, and a transaction's `tx` or `db`.
  const start = /\b(?:sql|tx|db)(?=[<`])/g;
  for (let m = start.exec(source); m !== null; m = start.exec(source)) {
    let i = m.index + m[0].length;
    // A type argument, `sql<{ a: string; b: number }[]>`: skip it, nesting and `=>` included.
    if (source[i] === "<") {
      let depth = 0;
      for (; i < source.length; i++) {
        if (source[i] === "<") depth++;
        else if (source[i] === ">" && source[i - 1] !== "=" && --depth === 0) break;
      }
      i++;
    }
    if (source[i] !== "`") continue;
    i++;
    let text = "";
    for (; i < source.length; i++) {
      const c = source[i];
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === "`") break;
      if (c === "$" && source[i + 1] === "{") {
        // Skip the interpolation, nested templates and braces included.
        let depth = 0;
        for (i += 1; i < source.length; i++) {
          if (source[i] === "{") depth++;
          else if (source[i] === "}" && --depth === 0) break;
          else if (source[i] === "`") {
            for (i++; i < source.length && source[i] !== "`"; i++) if (source[i] === "\\") i++;
          }
        }
        text += " $x ";
        continue;
      }
      text += c;
    }
    out.push(text);
  }
  return out;
}

const TABLE_NAMES = Object.keys(SEALED_TABLES) as SealedTableName[];

interface Finding {
  readonly where: "select" | "predicate";
  readonly column: string;
}

/**
 * A comparison on `canonical_name`, either side of it: `x.canonical_name = …`, `… = canonical_name`,
 * `canonical_name in (…)`, `… = any(canonical_name)`. One finding per comparison; a join that
 * compares two canonicals is one.
 */
const NAME_DATA_MATCH =
  /(?<![\w$])(?:\w+\.)?canonical_name\s*(?:=|<>|!=|\bin\b|\bis\s+(?:not\s+)?distinct\b)|(?:=|<>|!=)\s*(?:any\s*\(\s*)?(?:\w+\.)?canonical_name(?![\w])/g;

/** The plaintext sealed-column reads of one template. */
function findPlaintextReads(template: string): Finding[] {
  const text = template
    .replace(/--[^\n]*/g, " ")
    .replace(/'(?:[^']|'')*'/g, " '' ")
    .toLowerCase();
  const tables = TABLE_NAMES.filter((t) => new RegExp(`\\b(?:from|join|update)\\s+(?:public\\.)?${t}\\b`).test(text));
  if (tables.length === 0) return [];
  const columns = [...new Set(tables.flatMap((t) => Object.keys(SEALED_TABLES[t].columns)))];

  // Writes are not reads.
  const reads = text
    .replace(/\binsert\s+into\s+[\w.]+\s*\([^)]*\)/g, " ")
    .replace(/\bset\b[\s\S]*?(?=\bwhere\b|\breturning\b|$)/g, " ");
  const selectLists: string[] = [];
  const rest = reads
    .replace(/\bselect\b([\s\S]*?)\bfrom\b/g, (_m, list: string) => {
      selectLists.push(list);
      return " from ";
    })
    .replace(/\breturning\b([\s\S]*)$/g, (_m, list: string) => {
      selectLists.push(list);
      return " ";
    });
  const selected = selectLists.join(" , ");

  const findings: Finding[] = [];
  // A star, or a whole row as json, reads every column, sealed ones included.
  const wholeRows = selected.replace(/\bcount\s*\(\s*\*\s*\)/g, " ").match(/(?:^|[\s,(.])\*|\bto_jsonb?\s*\(\s*\w+\s*\)|\brow_to_json\s*\(/g);
  for (const _ of wholeRows ?? []) findings.push({ where: "select", column: "*" });
  for (const column of columns) {
    // Not a cast: `::text` names a type, never the prompts.text column.
    const word = new RegExp(`(?<![\\w$]|::)(?:\\w+\\.)?${column}(?![\\w])`, "g");
    const enc = new RegExp(`(?<![\\w])(?:\\w+\\.)?${column}_enc(?![\\w])`);
    for (const _ of selected.match(word) ?? []) {
      if (!enc.test(selected)) findings.push({ where: "select", column });
    }
    const nullTest = new RegExp(
      `(?:\\w+\\.)?${column}\\s+is\\s+(?:not\\s+)?null\\s+(?:or|and)\\s+(?:\\w+\\.)?${column}_enc\\s+is\\s+(?:not\\s+)?null`,
      "g",
    );
    for (const _ of rest.replace(nullTest, " ").match(word) ?? []) findings.push({ where: "predicate", column });
  }
  for (const _ of rest.match(NAME_DATA_MATCH) ?? []) findings.push({ where: "predicate", column: "canonical_name" });
  return findings;
}

/** `dual`: a plaintext arm kept beside its sealed or blind-index arm until step 15 drops the column. */
type Reason = "pending" | "step10" | "not-content" | "dual";

/** `<file> <select|predicate> <column>` → why it stays, one entry per occurrence. */
const ALLOWED: readonly (readonly [string, Reason])[] = [
  // suggest-parts' same-run draft lookup on part_suggestions matches the run's name_bidx OR, until
  // step 15 drops the column, the plaintext canonical name (rows not sealed yet have no index).
  ["stages/suggest-parts.ts predicate canonical_name", "dual"],
  ["stages/suggest-parts.ts predicate canonical_name", "dual"],
  // The asynchronous person rename's plaintext arm (GOO-1144 PR3) reads the plaintext prose that
  // propagate_person_rename rewrote, to rewrite it the same way; person-rename-sealed.ts is its
  // sealed arm. Both go when step 15 drops the plaintext columns.
  ["names/propagate-person-rename.ts select name", "dual"],
  ["names/propagate-person-rename.ts select summary", "dual"],
  // A merge survivor's summary, which may carry the renamed person's (#1213).
  ["names/propagate-person-rename.ts select summary", "dual"],
  ["names/propagate-person-rename.ts select title", "dual"],
  ["names/propagate-person-rename.ts select summary", "dual"],
  ["names/propagate-person-rename.ts select cleaned_transcript", "dual"],
  ["names/propagate-person-rename.ts select summary", "dual"],
  ["names/propagate-person-rename.ts select description", "dual"],
  ["names/propagate-person-rename.ts select text", "dual"],
];

function key(file: string, f: Finding): string {
  return `${file} ${f.where} ${f.column}`;
}

describe("the sealed-read scanner", () => {
  it("flags a plaintext select of a sealed column with no _enc", () => {
    expect(findPlaintextReads("select p.id, p.name from public.parts p where p.user_id = $1")).toEqual([
      { where: "select", column: "name" },
    ]);
  });

  it("accepts a select that carries the sealed copy", () => {
    expect(findPlaintextReads("select p.name, p.name_enc from public.parts p")).toEqual([]);
  });

  it("flags a content predicate, and accepts the enc-aware null test", () => {
    expect(findPlaintextReads("select id from entries where summary ilike $x")).toEqual([
      { where: "predicate", column: "summary" },
    ]);
    expect(findPlaintextReads("select id from entries where (summary is not null or summary_enc is not null)")).toEqual(
      [],
    );
  });

  it("skips writes, string literals, comments, and columns of tables the template does not read", () => {
    expect(findPlaintextReads("update public.parts set summary = $x where id = $x")).toEqual([]);
    expect(findPlaintextReads("update public.entries set status = $x where transcript is null")).toEqual([
      { where: "predicate", column: "transcript" },
    ]);
    expect(findPlaintextReads("insert into public.parts (user_id, name) values ($x, $x)")).toEqual([]);
    expect(findPlaintextReads("select payload->>'name' as n from public.profiles -- name")).toEqual([]);
    expect(findPlaintextReads("select canonical_name from public.parts")).toEqual([]);
  });

  it("flags a match on canonical_name, one per comparison, but not a select or a conflict target", () => {
    const predicate = [{ where: "predicate", column: "canonical_name" }];
    expect(findPlaintextReads("select id from public.parts where user_id = $x and canonical_name = $x")).toEqual(predicate);
    expect(findPlaintextReads("select id from public.persons where canonical_name = any( $x ::text[])")).toEqual(predicate);
    expect(findPlaintextReads("select id from public.parts where $x = any(canonical_name)")).toEqual(predicate);
    expect(findPlaintextReads("select id from public.parts where canonical_name in ( $x )")).toEqual(predicate);
    expect(
      findPlaintextReads("select p.id from public.persons p join public.parts pt on pt.canonical_name = p.canonical_name"),
    ).toEqual(predicate);
    expect(
      findPlaintextReads("insert into public.parts (user_id, canonical_name) values ($x, $x) on conflict (user_id, canonical_name) do nothing"),
    ).toEqual([]);
    expect(findPlaintextReads("update public.parts set canonical_name = $x where id = $x")).toEqual([]);
  });

  it("flags a star or a whole row as json from a sealed table, but not count(*)", () => {
    expect(findPlaintextReads("select p.* from public.parts p")).toEqual([{ where: "select", column: "*" }]);
    expect(findPlaintextReads("select to_jsonb(p) from public.parts p")).toEqual([{ where: "select", column: "*" }]);
    expect(findPlaintextReads("select count(*) from public.parts")).toEqual([]);
  });

  it("reads past a type argument holding `;` or `=>`, and skips a ::text cast", () => {
    const [a] = sqlTemplates("await sql<{ a: string; b: () => void }[]>`select name from parts`;");
    expect(findPlaintextReads(a!)).toEqual([{ where: "select", column: "name" }]);
    expect(findPlaintextReads("select id::text from prompts where target_id::text = $x")).toEqual([]);
  });

  it("reads a transaction's tx`` and db`` templates too", () => {
    const [a, b] = sqlTemplates("await tx`select name from parts`; await db`select summary from memory`;");
    expect(findPlaintextReads(a!)).toEqual([{ where: "select", column: "name" }]);
    expect(findPlaintextReads(b!)).toEqual([{ where: "select", column: "summary" }]);
  });

  it("reads past an interpolation, nested templates included", () => {
    // Built from pieces, so the source holds no template-looking string.
    const source = ["sql`select ", "$", "{sql`x`} name from public.parts where id = ", "$", "{id}`"].join("");
    const [template] = sqlTemplates(source);
    expect(findPlaintextReads(template!)).toEqual([{ where: "select", column: "name" }]);
  });
});

describe("worker reads of sealed columns (GOO-1120)", () => {
  it("open every sealed column they read, bar the listed exceptions", () => {
    const found: string[] = [];
    for (const path of sourceFiles(SRC)) {
      const file = relative(SRC, path);
      for (const template of sqlTemplates(readFileSync(path, "utf8"))) {
        for (const f of findPlaintextReads(template)) found.push(key(file, f));
      }
    }
    // Compared as multisets, and reported as the difference, so a failure names the sites.
    const left = [...ALLOWED.map(([k]) => k)];
    const unlisted: string[] = [];
    for (const k of found) {
      const i = left.indexOf(k);
      if (i === -1) unlisted.push(k);
      else left.splice(i, 1);
    }
    expect({ unlisted: unlisted.sort(), stale: left.sort() }).toEqual({ unlisted: [], stale: [] });
  });
});
