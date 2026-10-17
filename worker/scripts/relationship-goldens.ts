/**
 * Regenerates src/__tests__/names/relationship-vectors.json: what the SQL relationship helpers
 * return on the local Supabase stack, for names/relationships.ts to be held to (GOO-1031 PR2).
 *
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54322/postgres \
 *     node scripts/relationship-goldens.ts
 *
 * The corpus is every short string literal of the pgTAP files that exercise the helpers (so every
 * input the SQL tests give them is covered) plus a hand-written label corpus: possessives, curly
 * apostrophes, the user's-side wording, whitespace Postgres and JavaScript disagree on, and case
 * mappings. Synthetic names only. The pairwise helpers run over the labels that can tell them
 * apart (pairLabels), relationship_qualified over the names and one label per display name. Read-only: it only calls
 * IMMUTABLE functions.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

const HERE = import.meta.dirname;
const TESTS = join(HERE, "../../supabase/tests");
const OUT = join(HERE, "../src/__tests__/names/relationship-vectors.json");
const PGTAP_FILES = [
  "relationship_class_test.sql",
  "reconcile_person_relationship_guard_test.sql",
  "reconcile_person_name_guard_test.sql",
];

/** Labels: one per class word, the compounds, the user's-side wording and the traps. */
const LABELS: readonly (string | null)[] = [
  null, "", " ", "mother", "Mom", "MUM", "mama", "momma", "mommy", "father", "dad", "Daddy", "parent", "parents",
  "stepmother", "step-mom", "Step mom", "stepdad", "stepparent", "mother-in-law", "mother in law", "MIL", "fil",
  "father-in-law", "parent in law", "in-laws", "sister", "brother", "sibling", "stepsister", "stepbrother",
  "sister-in-law", "brother_in_law", "grandmother", "Gran", "grandad", "grandparent", "daughter", "son", "child",
  "stepdaughter", "stepson", "aunt", "uncle", "cousin", "niece", "nephew", "partner", "spouse", "wife", "husband",
  "boyfriend", "girlfriend", "fiance", "fiancé", "FIANCÉE", "ex", "ex-partner", "ex-wife", "exboyfriend", "boss",
  "my boss", "manager", "line manager", "supervisor", "coworker", "co-worker", "colleague", "workmate", "friend",
  "best friend", "BFF", "close friend", "therapist", "counsellor", "psychotherapist",
  "my mother", "our dad", "the boss", "a friend", "an aunt", "the user's mother", "The User’s Mother",
  "mother of the speaker", "mother to my user", "the narrator's sister", "writer's friend", "my author's boss",
  "wife's mother", "wife’s mother", "mother of my wife", "mother of the wife", "husband's sister",
  "partner's brother", "spouse's father", "dad's wife", "father's partner", "mom's husband", "mother's spouse",
  "brother's wife", "sister's husband", "boss's wife", "friend's child", "friend’s child", "uncle of our friend",
  "girlfriend's mom", "wife's cousin", "x's y", "mother of", "of of x",
  "  mother  ", "mother\tin\tlaw", "mother in law", "mother\u0085", "\u001cmother", "mother﻿",
  "step mom", "Ex-Girlfriend", "ßx's friend", "ΑΣ's friend", "İnlaw", "mother (deceased)", "mother/father",
  "business contact", "acquaintance", "romantic interest / ex", "dating app match / brief romantic interest",
  "pet", "bro", "sis", "kid", "nana", "pops",
];

/** Names for relationship_qualified: plain, already qualified, role-suffixed, unicode, blank. */
const NAMES: readonly (string | null)[] = [
  null, "", "  ", "Quillon", " Quillon ", "Zephyrine Oakes", "Quillon (coworker)", "Quillon (boss)",
  "Quillon (MANAGER)", "Quillon (Boss)", "quillon_coworker", "Élodie", "Mom", "Dad (father-in-law)",
  "Robin (friend)", "Taylor (partner)", "Taylor (ex)", "Kestrel's Mom",
];

/**
 * The short single-quoted literals of a SQL file ('' un-doubled), comments stripped first: names
 * and labels, not assertion descriptions, SQL fragments or ids.
 */
function sqlLiterals(text: string): string[] {
  const code = text.replace(/--[^\n]*/g, "");
  const out: string[] = [];
  for (const m of code.matchAll(/'((?:[^']|'')*)'/g)) {
    const value = (m[1] as string).replace(/''/g, "'");
    const words = value.trim().split(/\s+/).length;
    if (value.length > 0 && value.length <= 40 && words <= 4 && !/[|:{};=%\n\\]|^\d|^[0-9a-f-]{8,}$/i.test(value)) {
      out.push(value);
    }
  }
  return out;
}

function corpus(): { labels: (string | null)[]; names: (string | null)[] } {
  const fromTests = PGTAP_FILES.flatMap((f) => sqlLiterals(readFileSync(join(TESTS, f), "utf8")));
  const labels = [...new Set([...LABELS, ...fromTests])];
  return { labels, names: [...new Set([...NAMES, ...fromTests.filter((v) => /^[A-Z]/.test(v))])] };
}

/** A text[] parameter that keeps nulls and empty strings, in order. */
function textArray(sql: postgres.Sql, values: readonly (string | null)[]) {
  return sql`(select array_agg(x.v order by x.i) from jsonb_array_elements_text(${JSON.stringify(values)}::text::jsonb) with ordinality x(v, i))`;
}

/** t / f / n per pair, row-major over `labels` × `labels`. */
async function pairwise(sql: postgres.Sql, fn: string, labels: (string | null)[]): Promise<string> {
  const rows = await sql<{ r: boolean | null }[]>`
    select ${sql.unsafe(`public.${fn}`)}(a.v, b.v) as r
      from unnest(${textArray(sql, labels)}) with ordinality a(v, i)
     cross join unnest(${textArray(sql, labels)}) with ordinality b(v, j)
     order by a.i, b.j
  `;
  return rows.map((r) => (r.r === null ? "n" : r.r ? "t" : "f")).join("");
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const sql = postgres(url, { max: 1 });
  try {
    const { labels, names } = corpus();
    const unary = await sql<{ n: string | null; c: string | null; d: string | null }[]>`
      select public.relationship_normalize(t.v) as n, public.relationship_class(t.v) as c,
             public.relationship_display(t.v) as d
        from unnest(${textArray(sql, labels)}) with ordinality t(v, i)
       order by t.i
    `;
    // The pairwise helpers only tell classed and leftover-compound labels apart from the rest, so
    // they run over the hand corpus plus every test literal that is one of those.
    const pairLabels = labels.filter((l, i) => i < LABELS.length || unary[i]?.c != null || unary[i]?.d != null);
    // relationship_qualified reads a label only through its class and display name: one label per
    // distinct display name, plus the labels that have none.
    const seenDisplay = new Set<string>();
    const qualLabels = [null, "", "business contact", ...labels.filter((_, i) => {
      const d = unary[i]?.d;
      if (d == null || seenDisplay.has(d)) return false;
      seenDisplay.add(d);
      return true;
    })];
    const qualified = await sql<{ q: string | null }[]>`
      select public.relationship_qualified(n.v, l.v) as q
        from unnest(${textArray(sql, names)}) with ordinality n(v, i)
       cross join unnest(${textArray(sql, qualLabels)}) with ordinality l(v, j)
       order by n.i, l.j
    `;
    const version = (await sql<{ v: string }[]>`select current_setting('server_version') as v`)[0]?.v;
    const out = {
      source: `public.relationship_* helpers, PostgreSQL ${version} (local Supabase stack). Regenerate: scripts/relationship-goldens.ts`,
      labels,
      pairLabels,
      qualLabels,
      names,
      normalize: unary.map((r) => r.n),
      class: unary.map((r) => r.c),
      display: unary.map((r) => r.d),
      conflict: await pairwise(sql, "relationships_conflict", pairLabels),
      conflictNamed: await pairwise(sql, "relationships_conflict_named", pairLabels),
      qualified: qualified.map((r) => r.q),
    };
    // One key per line, each value on one line: the file stays diffable without a line per vector.
    const lines = Object.entries(out).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
    writeFileSync(OUT, `{\n${lines.join(",\n")}\n}\n`);
    console.log(`wrote ${labels.length} labels (${out.pairLabels.length} paired), ${names.length} names to ${OUT}`);
  } finally {
    await sql.end();
  }
}

await main();
