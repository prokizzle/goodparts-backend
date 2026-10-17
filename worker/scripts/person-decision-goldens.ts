/**
 * Regenerates src/__tests__/names/person-decision-vectors.json: every reconcile_person call the
 * two guard suites make (reconcile_person_relationship_guard_test.sql and
 * reconcile_person_name_guard_test.sql), each with the account's persons as they stood just
 * before it and the decision reconcile_person took (the suites' `pg_temp.v1_decision`, which
 * their parity harness holds to reconcile_person call for call). decide() is held to these: the
 * pgTAP scenarios, transliterated by the database itself (GOO-1031 PR2).
 *
 *   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54322/postgres \
 *     node scripts/person-decision-goldens.ts
 *
 * Needs psql and a migrated local stack with pgtap. Each suite runs as written, inside its own
 * begin/rollback, with one logging line spliced in after its decision; nothing is left behind.
 * Row ids are replaced by p1, p2, ... per case, in the order the roster is listed, and updated_at
 * (the CAS, not a decision input) is left out, so the file does not churn between runs.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HERE = import.meta.dirname;
const TESTS = join(HERE, "../../supabase/tests");
const OUT = join(HERE, "../src/__tests__/names/person-decision-vectors.json");
const SUITES = ["reconcile_person_relationship_guard_test.sql", "reconcile_person_name_guard_test.sql"];
const MARKER = "PERSON_DECISION_VECTORS:";

const DECISION_ANCHOR = /( {2}select \* into d from pg_temp\.v1_decision\([^;]*\);\n)/g;
const BEGIN_ANCHOR = /^begin;\n/m;
const FINISH_ANCHOR = /select \* from finish\(\);\nrollback;\s*$/;

const LOG_TABLE = `begin;
create temp table decision_log (n serial, roster jsonb, mention jsonb, decision jsonb);
grant all on decision_log to public;
grant usage on sequence decision_log_n_seq to public;
`;

const LOG_ROW = `  insert into decision_log (roster, mention, decision)
  select coalesce((select jsonb_agg(jsonb_build_object(
           'id', p.id, 'name', p.name, 'aliases', p.name_aliases, 'relationship', p.relationship,
           'setBy', p.relationship_set_by, 'kind', p.kind, 'frequency', p.frequency,
           'lastMentionedUs', ((extract(epoch from p.last_mentioned) * 1000000)::bigint)::text)
           order by p.id)
           from public.persons p where p.user_id = p_user_id), '[]'::jsonb),
         jsonb_build_object('name', p_name, 'kind', p_kind, 'relationship', p_relationship,
                            'kindConfidence', p_kind_confidence, 'relationshipConfidence', p_relationship_confidence),
         to_jsonb(d);
`;

const DUMP = `select * from finish();
select '${MARKER}' || coalesce(jsonb_agg(jsonb_build_object('roster', roster, 'mention', mention, 'decision', decision)
         order by n), '[]'::jsonb)::text from decision_log;
rollback;
`;

/** The suite with the logging spliced in; throws unless every anchor is where it is expected. */
function instrument(text: string, file: string): string {
  const decisions = text.match(DECISION_ANCHOR)?.length ?? 0;
  if (decisions !== 1 || !BEGIN_ANCHOR.test(text) || !FINISH_ANCHOR.test(text)) {
    throw new Error(`${file}: anchors not found as expected (decision anchor x${decisions})`);
  }
  return text
    .replace(BEGIN_ANCHOR, LOG_TABLE)
    .replace(DECISION_ANCHOR, (m) => m + LOG_ROW)
    .replace(FINISH_ANCHOR, DUMP);
}

interface RawCase {
  roster: Record<string, unknown>[];
  mention: Record<string, unknown>;
  decision: Record<string, unknown>;
}

/** Ids to p1, p2, ... in roster order; an id outside the roster would be a decision bug. */
function relabel(c: RawCase, suite: string, index: number) {
  const ids = new Map(c.roster.map((r, i) => [r.id as string, `p${i + 1}`]));
  const label = (id: unknown) => {
    if (id === null) return null;
    const mapped = ids.get(id as string);
    if (mapped === undefined) throw new Error(`${suite} case ${index}: decision names a row outside the roster`);
    return mapped;
  };
  const d = c.decision;
  return {
    suite,
    roster: c.roster.map((r) => ({ ...r, id: label(r.id) })),
    mention: c.mention,
    decision: {
      targetId: label(d.target_id),
      holdRel: d.hold_rel === true,
      guardFromId: label(d.guard_from_id),
      derived: d.derived ?? null,
      classHit: d.class_hit === true,
    },
  };
}

function run(url: string, suite: string, dir: string): ReturnType<typeof relabel>[] {
  const file = join(dir, suite);
  writeFileSync(file, instrument(readFileSync(join(TESTS, suite), "utf8"), suite));
  const out = execFileSync("psql", [url, "-X", "-At", "-v", "ON_ERROR_STOP=1", "-f", file], { encoding: "utf8" });
  const failed = out.split("\n").filter((l) => /^not ok/.test(l.trim()));
  if (failed.length > 0) throw new Error(`${suite}: the suite itself fails:\n${failed.join("\n")}`);
  const line = out.split("\n").find((l) => l.startsWith(MARKER));
  if (line === undefined) throw new Error(`${suite}: no vectors in the output`);
  return (JSON.parse(line.slice(MARKER.length)) as RawCase[]).map((c, i) => relabel(c, suite, i));
}

function main(): void {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const dir = mkdtempSync(join(tmpdir(), "person-decisions-"));
  try {
    const cases = SUITES.flatMap((suite) => run(url, suite, dir));
    const source = `pg_temp.v1_decision of ${SUITES.join(" and ")}, every call in order. Regenerate: scripts/person-decision-goldens.ts`;
    // One case per line: diffable without a line per field.
    const body = cases.map((c) => `    ${JSON.stringify(c)}`).join(",\n");
    writeFileSync(OUT, `{\n  "source": ${JSON.stringify(source)},\n  "cases": [\n${body}\n  ]\n}\n`);
    console.log(`wrote ${cases.length} cases to ${OUT}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main();
