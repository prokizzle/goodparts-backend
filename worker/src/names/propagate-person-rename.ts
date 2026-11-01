import { renamePersonOccurrences } from "./replace-name-occurrences.ts";

/**
 * `public.propagate_person_rename` in TypeScript, its plaintext half (GOO-1144 PR3). SQL runs it
 * inside rename_person today, each rename on the prose as it then stood. Once the switch moves
 * person events off `applied_sync`, the asynchronous drain runs this instead, one transition after
 * another, and person-rename-sealed.ts does the sealed-only values SQL could never see. Held to
 * Postgres by `propagate-person-rename-parity.integration.test.ts`.
 *
 * What SQL does for one rename (p_old to p_new), in order:
 * - nothing at all when either is null, p_old is spaces only, or they are equal (case-sensitive);
 * - entry_persons.name of the person's mentions is SET to p_new outright, sealed-only or not;
 * - the person's summary, and the text of every prompt aimed at the person (target_id or
 *   target_id_2), go through replace_name_occurrences;
 * - with linked entries: their title, summary and cleaned_transcript (never transcript);
 * - with parts linked to those entries: their summary and description, then the text of every
 *   prompt aimed at one of those parts. A prompt aimed at the person and at such a part is
 *   rewritten twice, as SQL's two statements do.
 * A null value stays null: replace_name_occurrences returns its haystack, and SQL's `is not null`
 * guard on the person's summary changes nothing else.
 */

export type PlainTable = "entry_persons" | "persons" | "prompts" | "entries" | "parts";

/** One rename as SQL would apply it. */
export interface Transition {
  readonly from: string;
  readonly to: string;
}

/** A plaintext value in scope, as read. */
export interface PlainValue {
  readonly table: PlainTable;
  readonly column: string;
  readonly rowId: string;
  readonly value: string | null;
}

/** A row the scope read, by version: the write refuses to go on if any has moved since. */
export interface PlainRowVersion {
  readonly table: PlainTable;
  readonly rowId: string;
  readonly xmin: string;
}

/** The person's scope, read once: every plaintext value a rename can touch. */
export interface PlainScope {
  /** entry_persons rows of the person: `name`. */
  readonly mentions: readonly PlainValue[];
  /** The person row's `summary`, when the person is there. */
  readonly personSummary: PlainValue | null;
  /**
   * The summaries of persons the person's mentions moved to while the rename waited (a merge's
   * survivor, which may carry this person's summary under the old name, #1213).
   */
  readonly keptSummaries?: readonly PlainValue[];
  /** Prompts aimed at the person, and at the parts linked to the person's entries, by row. */
  readonly prompts: readonly { readonly value: PlainValue; readonly atPerson: boolean; readonly atPart: boolean }[];
  /** The linked entries' title, summary and cleaned_transcript. */
  readonly entryValues: readonly PlainValue[];
  /** The linked parts' summary and description. */
  readonly partValues: readonly PlainValue[];
  /** Whether the person has linked entries, and those entries linked parts: SQL's two early returns. */
  readonly hasEntries: boolean;
  readonly hasParts: boolean;
  /**
   * Every row read, by version, rewritten or not: a null or non-matching value is read too, and a
   * write to it after the read (summarizePersons, say) must stop the plan, not slip past it.
   */
  readonly rows: readonly PlainRowVersion[];
}

/** A value to write: what was read (for the compare-and-set) and what it becomes. */
export interface PlainRewrite extends PlainValue {
  readonly next: string;
}

/** Whether SQL would act on this transition at all. */
export function transitionApplies(t: Transition): boolean {
  return t.from.replace(/^ +| +$/g, "") !== "" && t.from !== t.to;
}

/** One rename, and the scope of the person it renames. */
export interface PlainStep {
  readonly scope: PlainScope;
  readonly transition: Transition;
  /**
   * The person's names after this rename: later destinations, and the current name. Prose already
   * reading one of them is kept (renamePersonOccurrences), however many renames are pending.
   */
  readonly later?: readonly string[];
}

/**
 * For each transition, the person's names after it: the later destinations, then `tail`: the
 * destinations logged after these transitions (renames beyond the batch cap, goodparts-52i) and
 * the current name. A null in `tail` is a name that did not open, or no person.
 */
export function laterNames(transitions: readonly Transition[], tail: string | null | readonly (string | null)[] = null): string[][] {
  const rest = (Array.isArray(tail) ? tail : [tail]).filter((name): name is string => name !== null);
  return transitions.map((_, i) => [...transitions.slice(i + 1).map((t) => t.to), ...rest]);
}

const cellKey = (v: PlainValue) => `${v.table}:${v.rowId}:${v.column}`;

/**
 * The rewrites `steps`, applied in order, make. Pure: the caller reads the scopes and writes the
 * result. Each cell is one working value, whichever person's scope reaches it: two people renamed
 * over the same prose compose in order, as SQL's two propagate_person_rename calls did, into one
 * write per cell. Each write's compare-and-set is on the value FIRST read, and a cell read twice
 * keeps that first value (a later read may be newer; the row-version check then reports it). A
 * value that ends where it began is not rewritten.
 */
export function composePlaintextPropagation(steps: readonly PlainStep[]): PlainRewrite[] {
  const cells = new Map<string, { read: PlainValue; current: string | null }>();
  const cell = (v: PlainValue) => {
    const key = cellKey(v);
    let c = cells.get(key);
    if (!c) {
      c = { read: v, current: v.value };
      cells.set(key, c);
    }
    return c;
  };
  const rewrite = (v: PlainValue, f: (value: string | null) => string | null) => {
    const c = cell(v);
    c.current = f(c.current);
  };
  for (const { scope, transition: t, later = [] } of steps) {
    if (!transitionApplies(t)) continue;
    // Not replace_name_occurrences itself: text already reading this or a later name of the person is
    // kept, since the drain runs after other writers may have used it (renamePersonOccurrences).
    const replace = (value: string | null) => renamePersonOccurrences(value, t.from, t.to, later);
    // Set outright: this rename's new name.
    for (const m of scope.mentions) rewrite(m, () => t.to);
    if (scope.personSummary) rewrite(scope.personSummary, replace);
    for (const v of scope.keptSummaries ?? []) rewrite(v, replace);
    for (const v of scope.hasEntries ? scope.entryValues : []) rewrite(v, replace);
    for (const v of scope.hasEntries && scope.hasParts ? scope.partValues : []) rewrite(v, replace);
    for (const p of scope.prompts) {
      const atPart = p.atPart && scope.hasEntries && scope.hasParts;
      if (p.atPerson) rewrite(p.value, replace);
      if (atPart) rewrite(p.value, replace);
    }
  }
  const rewrites: PlainRewrite[] = [];
  for (const { read, current } of cells.values()) {
    if (current !== null && current !== read.value) rewrites.push({ ...read, next: current });
  }
  return rewrites;
}

/**
 * The rewrites `transitions`, applied in order to one person's `scope`, make. Pure: the caller
 * reads the scope and writes the result. A value that ends where it began is not rewritten.
 */
export function planPlaintextPropagation(scope: PlainScope, transitions: readonly Transition[], current: string | null = null): PlainRewrite[] {
  const later = laterNames(transitions, current);
  return composePlaintextPropagation(transitions.map((transition, i) => ({ scope, transition, later: later[i] })));
}

/**
 * Every row `scopes` read, once each, by the FIRST version seen: the reads are not one snapshot, so
 * a later read may have seen a newer row, and the check against the first version reports it.
 */
export function plainRowVersionsOf(scopes: Iterable<PlainScope>, extra: readonly PlainRowVersion[] = []): PlainRowVersion[] {
  const read = new Map<string, PlainRowVersion>();
  const note = (row: PlainRowVersion) => {
    const key = `${row.table}:${row.rowId}`;
    if (!read.has(key)) read.set(key, row);
  };
  for (const row of extra) note(row);
  for (const scope of scopes) for (const row of scope.rows) note(row);
  return [...read.values()];
}

// biome-ignore lint/suspicious/noExplicitAny: postgres.js' Sql and TransactionSql, called the same way.
type Db = any;

const values = (table: PlainTable, columns: readonly string[], rows: readonly Record<string, unknown>[]) =>
  rows.flatMap((r) =>
    columns.map((column) => ({ table, column, rowId: r.id as string, value: (r[column] as string | null) ?? null })),
  );

const versions = (table: PlainTable, rows: readonly Record<string, unknown>[]): PlainRowVersion[] =>
  rows.map((r) => ({ table, rowId: r.id as string, xmin: r.xmin as string }));

/**
 * Read the person's scope, as propagate_person_rename reaches it. `keptEntryIds` are entries the
 * person's mentions left after the rename (a delete, a merge), which SQL's synchronous rename had
 * already renamed: they are in scope as linked entries are.
 */
export async function readPlainScope(
  db: Db,
  userId: string,
  personId: string,
  keptEntryIds: readonly string[] = [],
  keptPersonIds: readonly string[] = [],
): Promise<PlainScope> {
  const mentions: { id: string; xmin: string; name: string | null; entry_id: string | null }[] = await db`
    select id::text as id, xmin::text as xmin, name, entry_id::text as entry_id from public.entry_persons
     where person_id = ${personId}::uuid and user_id = ${userId}::uuid
  `;
  const [person] = await db`
    select id::text as id, xmin::text as xmin, summary from public.persons where id = ${personId}::uuid and user_id = ${userId}::uuid
  `;
  const entryIds = [...new Set([...mentions.map((m) => m.entry_id).filter((id): id is string => id !== null), ...keptEntryIds])];
  const survivorIds = [...new Set(keptPersonIds)].filter((id) => id !== personId);
  const survivors: Record<string, unknown>[] =
    survivorIds.length === 0
      ? []
      : await db`
          select id::text as id, xmin::text as xmin, summary from public.persons
           where id = any(${survivorIds}::uuid[]) and user_id = ${userId}::uuid
        `;
  const entries: Record<string, unknown>[] =
    entryIds.length === 0
      ? []
      : await db`
          select id::text as id, xmin::text as xmin, title, summary, cleaned_transcript from public.entries
           where id = any(${entryIds}::uuid[]) and user_id = ${userId}::uuid
        `;
  const partLinks: { id: string }[] =
    entryIds.length === 0
      ? []
      : await db`
          select distinct part_id::text as id from public.entry_parts
           where entry_id = any(${entryIds}::uuid[]) and user_id = ${userId}::uuid and part_id is not null
        `;
  const partIds = partLinks.map((p) => p.id);
  const parts: Record<string, unknown>[] =
    partIds.length === 0
      ? []
      : await db`
          select id::text as id, xmin::text as xmin, summary, description from public.parts
           where id = any(${partIds}::uuid[]) and user_id = ${userId}::uuid
        `;
  const prompts: { id: string; xmin: string; text: string | null; at_person: boolean; at_part: boolean }[] = await db`
    select id::text as id, xmin::text as xmin, text,
           (target_id = ${personId}::uuid or target_id_2 = ${personId}::uuid) as at_person,
           coalesce(target_id = any(${partIds}::uuid[]) or target_id_2 = any(${partIds}::uuid[]), false) as at_part
      from public.prompts
     where user_id = ${userId}::uuid
       and (target_id = ${personId}::uuid or target_id_2 = ${personId}::uuid
            or target_id = any(${partIds}::uuid[]) or target_id_2 = any(${partIds}::uuid[]))
  `;
  return {
    mentions: mentions.map((m) => ({ table: "entry_persons", column: "name", rowId: m.id, value: m.name })),
    personSummary:
      person && person.summary !== null
        ? { table: "persons", column: "summary", rowId: person.id as string, value: person.summary as string }
        : null,
    prompts: prompts.map((p) => ({
      value: { table: "prompts", column: "text", rowId: p.id, value: p.text },
      atPerson: p.at_person === true,
      atPart: p.at_part === true,
    })),
    keptSummaries: values("persons", ["summary"], survivors),
    entryValues: values("entries", ["title", "summary", "cleaned_transcript"], entries),
    partValues: values("parts", ["summary", "description"], parts),
    hasEntries: entryIds.length > 0,
    hasParts: partIds.length > 0,
    rows: [
      ...versions("entry_persons", mentions),
      ...(person ? versions("persons", [person]) : []),
      ...versions("persons", survivors),
      ...versions("entries", entries),
      ...versions("parts", parts),
      ...versions("prompts", prompts),
    ],
  };
}

/** How many of `rows` are no longer at the version read, or are gone. Read under the account lock. */
export async function plainRowsMoved(tx: Db, userId: string, rows: readonly PlainRowVersion[]): Promise<number> {
  let moved = 0;
  for (const table of ["entry_persons", "persons", "prompts", "entries", "parts"] as const) {
    const group = rows.filter((r) => r.table === table);
    if (group.length === 0) continue;
    const [row] = await tx`
      select count(*)::int as moved
        from unnest(${group.map((r) => r.rowId)}::uuid[], ${group.map((r) => r.xmin)}::text[]) as v(id, xmin)
        left join ${tx("public")}.${tx(table)} t on t.id = v.id and t.user_id = ${userId}::uuid
       where t.id is null or t.xmin::text <> v.xmin
    `;
    moved += row.moved as number;
  }
  return moved;
}

/**
 * Write `rewrites` in `tx`, each only if its value is still the one read: a compare-and-set on the
 * value, so a sealed-only rewrite of another column of the same row, written first, does not race
 * it. Returns how many raced. Not under app.seal_only: a plaintext change drops its own stale sealed
 * copy (seal guard rule A). The drain seals a prompt again in this transaction (goodparts-fkq:
 * sealing/seal-pending-prompts.ts); the other tables wait for the seal after the message, as after
 * SQL's propagation.
 */
export async function writePlaintextPropagation(tx: Db, userId: string, rewrites: readonly PlainRewrite[]): Promise<number> {
  let raced = 0;
  // A part's description rewritten here keeps the provenance it had, as propagate_person_rename's
  // parts update does (20261009001000): to parts_track_description_provenance this is a write
  // outside the correction RPCs, which it would otherwise stamp as the model's, and make deletable
  // with an entry the model never wrote it from. Set around the parts writes only, then cleared.
  const parts = rewrites.some((r) => r.table === "parts");
  if (parts) await tx`select set_config('app.description_provenance', 'carry', true)`;
  for (const r of rewrites) {
    const rows: unknown[] = await tx`
      update ${tx("public")}.${tx(r.table)} set ${tx(r.column)} = ${r.next}
       where id = ${r.rowId}::uuid and user_id = ${userId}::uuid and ${tx(r.column)} is not distinct from ${r.value}
      returning 1
    `;
    if (rows.length !== 1) raced++;
  }
  if (parts) await tx`select set_config('app.description_provenance', '', true)`;
  return raced;
}
