/**
 * The columns a PostgREST select list names, by table (goodparts-b7f, decision 031 step 15 P4).
 *
 * M1 revokes `authenticated`'s SELECT on every sealed plaintext column and on the stored canonical
 * names; PostgREST then answers 42501 to any list that still names one, embeds included. The
 * vault's lists (queries.ts `VAULT_SELECTS`) are parsed here so a unit test can hold them to
 * `M1_REVOKED_COLUMNS` with no database, and the integration suite can run each column set under
 * M1's simulated grants (vault-m1-grants.integration.test.ts).
 *
 * The grammar covered is the one the vault uses: `col`, `rel(...)`, `alias:rel(...)` and
 * `rel!hint(...)`, nested. Anything else is refused rather than guessed.
 */
import { SEALED_TABLES } from "../sealing/columns.ts";

export interface SelectedColumn {
  readonly table: string;
  readonly column: string;
}

/**
 * Sealed plaintext columns M1 must leave granted to `authenticated` for now: the vault still reads
 * each as the fallback for a row the sealer has not reached. `prompts.text` goes with goodparts-fkq,
 * once the SQL raisers seal at write as the worker's writers do since goodparts-cje (goodparts-e6v;
 * queries.ts PROMPTS_SELECT).
 */
export const M1_DEFERRED_COLUMNS: ReadonlySet<string> = new Set(["prompts.text"]);

/** `table.column` for every column M1 revokes from `authenticated` (55 of its 56; see the migration plan on GOO-1036 and M1_DEFERRED_COLUMNS). */
export const M1_REVOKED_COLUMNS: ReadonlySet<string> = new Set(
  [
    ...Object.values(SEALED_TABLES).flatMap((t) => Object.keys(t.columns).map((c) => `${t.table}.${c}`)),
    "parts.canonical_name",
    "persons.canonical_name",
    "part_suggestions.canonical_name",
  ].filter((c) => !M1_DEFERRED_COLUMNS.has(c)),
);

const IDENT = /^[a-z_][a-z0-9_]*$/;

/** Split on the commas at depth 0; a stray paren or an empty item is a parse error. */
function splitTopLevel(select: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < select.length; i += 1) {
    const ch = select[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) throw new Error(`select: unbalanced ')' in ${select}`);
    } else if (ch === "," && depth === 0) {
      items.push(select.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0) throw new Error(`select: unbalanced '(' in ${select}`);
  items.push(select.slice(start));
  if (items.some((item) => item === "")) throw new Error(`select: empty item in ${select}`);
  return items;
}

/** The relation an embed item names: `alias:rel!hint(...)` gives `rel`. */
function embedRelation(head: string): string {
  const named = head.includes(":") ? (head.split(":")[1] as string) : head;
  const rel = named.includes("!") ? (named.split("!")[0] as string) : named;
  if (!IDENT.test(rel)) throw new Error(`select: bad embed '${head}'`);
  return rel;
}

export function selectColumns(table: string, select: string): SelectedColumn[] {
  return splitTopLevel(select).flatMap((item) => {
    const open = item.indexOf("(");
    if (open === -1) {
      if (!IDENT.test(item)) throw new Error(`select: bad column '${item}'`);
      return [{ table, column: item }];
    }
    if (!item.endsWith(")")) throw new Error(`select: bad embed '${item}'`);
    return selectColumns(embedRelation(item.slice(0, open)), item.slice(open + 1, -1));
  });
}
