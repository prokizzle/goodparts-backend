# GOO-329 reconcile_person Retype Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `npx skills use Finesssee/linear-cli@subagent-driven-development` (recommended) or `npx skills use Finesssee/linear-cli@executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Every task must include Dependencies, Verification, Approval Gate, and Linear Sync instructions.

**Goal:** Let a later journal entry retype an existing mention's `kind`/`relationship` when the detection is confident, via a new `reconcile_person` SECURITY DEFINER RPC that replaces the worker's raw persons UPSERT.

**Architecture:** The detect-persons LLM gains per-field confidences (`kindConfidence`, `relationshipConfidence`, missing → 0). A new service-role-only Postgres function `reconcile_person` owns the INSERT … ON CONFLICT merge rules — confidence-gated kind retyping with a guarded pet/place→person demotion, confidence-gated relationship overwrite — plus the `entry_persons` mention insert, atomically. The worker calls it via postgres.js instead of inlining the UPSERT. Merge semantics get pgTAP coverage for the first time.

**Tech Stack:** Postgres/plpgsql (Supabase migration + pgTAP), TypeScript worker (postgres.js `sql` tagged templates, Vitest).

**Spec:** `docs/superpowers/specs/2026-07-10-goo-329-reconcile-person-retype-design.md`
**Branch:** `nick/goo-329-retype-a-mention-when-new-context-challenges-its-type` (repo the previous Supabase repository)
**Linear issue:** GOO-329 (In Progress)

---

## File Structure

| File | Action | Responsibility |
|---|---|---|
| `worker/src/stages/detect-persons.ts` | Modify | LLM prompt + `DetectedPerson` gains the two confidences; `parsePersonDetection` clamps them; new pure `reconcileArgs()` maps a detection to RPC params; `upsertPersons` calls the RPC instead of the raw UPSERT |
| `worker/src/__tests__/detect-persons.test.ts` | Modify | Unit tests for confidence parsing + `reconcileArgs` mapping |
| `supabase/migrations/20260710000001_reconcile_person.sql` | Create | The `reconcile_person` RPC + grants (service_role only) |
| `supabase/tests/reconcile_person_test.sql` | Create | pgTAP for every merge rule, the demotion guard, grants, and the no-op path |

Notes that keep the tasks honest:

- The worker does **not** use supabase-js — DB access is postgres.js (`worker/src/db.ts` exports `sql`). "Call the RPC" means `sql\`select * from public.reconcile_person(...)\``.
- SQL-side canonicalization reuses `public.canonicalize_part_name` (the faithful port of the worker's `canonicalize`; `rename_person` already reuses it — see the comment in `supabase/migrations/20260703000004_rename_person.sql:8-12`).
- `clampConfidence` already exists at `worker/src/util.ts` (unknown → finite [0,1], non-numbers → 0) — exactly the missing→0 fail-safe the spec wants.
- Grant convention from `20260703000003_merge_persons.sql:136-137`: `revoke all on function … from public, anon;` + explicit `grant execute`. Ours also revokes `authenticated` and grants `service_role`.
- pgTAP conventions from `supabase/tests/merge_persons_test.sql`: `begin; select plan(N);` … seed `auth.users` … `set local role authenticated` + `request.jwt.claims` for impersonation … `select * from finish(); rollback;`.

---

### Task 1: Per-field confidences in the detection LLM contract (worker, pure functions)

**Files:**
- Modify: `worker/src/stages/detect-persons.ts` (interface `DetectedPerson`, const `SYSTEM`, `parsePersonDetection`)
- Test: `worker/src/__tests__/detect-persons.test.ts`

**Dependencies:** None

**Verification:** `cd worker && npx vitest run src/__tests__/detect-persons.test.ts` → all pass; `npx tsc --noEmit` → clean

**Approval Gate:** none

**Linear Sync:** Comment on GOO-329: "Task 1 done — detection contract emits kindConfidence/relationshipConfidence (missing → 0), tests green at <sha>." Do not change issue state.

- [ ] **Step 1: Write the failing tests**

Append to the `parsePersonDetection` describe block in `worker/src/__tests__/detect-persons.test.ts`:

```ts
  it("parses per-field confidences and clamps them into [0, 1] (GOO-329)", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"Rex","kind":"pet","kindConfidence":0.9,"relationshipConfidence":0.2},{"name":"A","kindConfidence":1.7,"relationshipConfidence":-0.4}]}',
    );
    expect(r.persons.map((p) => p.kindConfidence)).toEqual([0.9, 1]);
    expect(r.persons.map((p) => p.relationshipConfidence)).toEqual([0.2, 0]);
  });

  it("defaults a missing or non-numeric confidence to 0 — fail safe, never retypes (GOO-329)", () => {
    const r = parsePersonDetection(
      '{"persons":[{"name":"Mom"},{"name":"B","kindConfidence":"high","relationshipConfidence":null}]}',
    );
    expect(r.persons.map((p) => p.kindConfidence)).toEqual([0, 0]);
    expect(r.persons.map((p) => p.relationshipConfidence)).toEqual([0, 0]);
  });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd worker && npx vitest run src/__tests__/detect-persons.test.ts`
Expected: FAIL — `kindConfidence` is `undefined` (property does not exist yet).

- [ ] **Step 3: Extend the type, parser, and prompt**

In `worker/src/stages/detect-persons.ts`:

(a) Import `clampConfidence` (the file already imports `canonicalize` from the same module):

```ts
import { canonicalize, clampConfidence } from "../util.ts";
```

(b) Add the two fields to `DetectedPerson` (after `valence`):

```ts
  /** 0..1 — how sure the model is about `kind`; parsed via clampConfidence, so a
   *  missing/invalid value reads 0 and can never clear the retype gate (GOO-329). */
  kindConfidence: number;
  /** 0..1 — how sure the model is about `relationship`; same fail-safe (GOO-329). */
  relationshipConfidence: number;
```

(c) In the `parsePersonDetection` mapper, after the `valence:` property, add:

```ts
      kindConfidence: clampConfidence(p.kindConfidence),
      relationshipConfidence: clampConfidence(p.relationshipConfidence),
```

(d) Replace the `SYSTEM` const with (changed lines: the two new bullet points and the JSON shape):

```ts
const SYSTEM = `You analyze a journal entry for mentions of specific, identifiable subjects: people
(by name, role, or relationship), pets, and named/specific places. For each subject identify:
- name: their name or label (e.g., "Mom", "my boss Sarah", "therapist", "Rex", "the lake house")
- kind: one of "person", "pet", or "place".
- kindConfidence: 0..1 — how certain you are of kind. Report high (>= 0.8) ONLY on an explicit
  cue in THIS entry (an animal word, a location phrase, a human relationship). A bare name with
  no cue defaults to kind "person" with a MODEST kindConfidence (about 0.3) — never 1.0 without evidence.
- relationship: for a person, their relationship to the speaker (parent, boss, partner, friend, therapist, coworker, etc.). Use "" for pets and places.
- relationshipConfidence: 0..1 — how certain you are of relationship. High (>= 0.8) only when the
  relationship is explicit in the text; 0 when relationship is "".
- valence: how the speaker feels toward this subject in THIS entry, from -1 (tense, hurt, dreaded) to 1 (warm, safe, loved), 0 for neutral or mixed. Use null if there isn't enough to tell. (A beloved dog is positive; a dreaded office is negative.)
- context: brief description of how they were mentioned
- triggeredParts: which IFS parts from the provided list seem to activate around this subject (may be empty)

When a list of KNOWN SUBJECTS is provided, reuse an existing subject's EXACT name when
this entry refers to that same one, instead of a new variant (e.g. reuse "Mom"
rather than adding "my mother").
Be conservative: only include a subject that is specific and identifiable. If the entry
mentions no specific person, pet, or place, return { "persons": [] }.
Return ONLY valid JSON of this shape:
{ "persons": [{ "name": "string", "kind": "person"|"pet"|"place", "kindConfidence": number, "relationship": "string", "relationshipConfidence": number, "valence": number|null, "context": "string", "triggeredParts": ["string"] }] }`;
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd worker && npx vitest run src/__tests__/detect-persons.test.ts`
Expected: PASS (all, including the pre-existing kind/valence cases). Then `npx tsc --noEmit` → clean.

- [ ] **Step 5: Commit**

```bash
git add worker/src/stages/detect-persons.ts worker/src/__tests__/detect-persons.test.ts
git commit -m "feat(persons): detection LLM emits per-field confidences (GOO-329)"
```

---

### Task 2: `reconcile_person` RPC migration + pgTAP

**Files:**
- Create: `supabase/migrations/20260710000001_reconcile_person.sql`
- Test: `supabase/tests/reconcile_person_test.sql`

**Dependencies:** None (independent of Task 1; the SQL is driven by parameters, not the TS types)

**Verification:** `supabase db reset && supabase test db` → `reconcile_person_test` passes all 16, every pre-existing pgTAP file still green. `npx squawk supabase/migrations/20260710000001_reconcile_person.sql` → no errors (function-only DDL).

**Approval Gate:** none

**Linear Sync:** Comment on GOO-329: "Task 2 done — reconcile_person RPC landed with 21 pgTAP assertions covering the retype gates at <sha>." Do not change issue state.

- [ ] **Step 1: Write the failing pgTAP test**

Create `supabase/tests/reconcile_person_test.sql`:

```sql
-- reconcile_person RPC (GOO-329): confidence-gated retyping of persons.kind /
-- relationship on re-detection, the guarded pet/place -> person demotion, the
-- unchanged frequency/valence/entry_persons behavior, the no-op path, and the
-- service-role-only execute grant.
begin;
select plan(21);

insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'alice@test.dev', now(), now());

insert into public.entries (id, user_id, transcript, status)
values ('e0000000-0000-0000-0000-0000000000ee', 'a1111111-1111-1111-1111-111111111111', 'entry', 'enriched');

-- ---- 1-2: new subject inserts as detected (confidence only gates RE-typing) ----
select lives_ok(
  $$select * from public.reconcile_person(
      'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', 'friend', 0.5,
      0.3, 0.9, 'e0000000-0000-0000-0000-0000000000ee', 'walked with Charlie', '{}')$$,
  'a new subject reconciles in');

select is(
  (select kind::text || '|' || coalesce(relationship, '') || '|' || valence::text || '|' || frequency::text
     from public.persons
    where user_id = 'a1111111-1111-1111-1111-111111111111' and canonical_name = 'charlie'),
  'person|friend|0.5|1',
  'first detection stores kind/relationship/valence as-is, frequency 1');

-- ---- 3: person -> pet BELOW threshold keeps person ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'pet', null, null,
  0.5, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'person', 'person -> pet below 0.7 does not retype');

-- ---- 4-5: person -> pet AT threshold retypes, and reports it ----
select is(
  (select r.retyped from public.reconcile_person(
     'a1111111-1111-1111-1111-111111111111', 'Charlie', 'pet', null, null,
     0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}') r),
  true, 'confident person -> pet reports retyped = true');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'pet', 'person -> pet at 0.9 retypes');

-- ---- 6: frequency kept counting across all of the above (create + 2 re-detections) ----
select is(
  (select frequency from public.persons where canonical_name = 'charlie'),
  3, 're-detections bump frequency every time');

-- ---- 7: pet -> place at threshold retypes (specialized correction) ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'place', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'place', 'pet -> place at 0.9 retypes');

-- ---- 8: GUARDED demotion — bare re-mention cannot demote place -> person ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', null, null,
  0.9, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'place', 'place -> person is blocked without a positive relationship signal');

-- ---- 9: demotion allowed WITH a confident positive relationship ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', 'coworker', null,
  0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select kind::text from public.persons where canonical_name = 'charlie'),
  'person', 'place -> person retypes when kind AND relationship are confident');

-- ---- 10: relationship was overwritten by that confident different value ----
select is(
  (select relationship from public.persons where canonical_name = 'charlie'),
  'coworker', 'a confident different relationship overwrites the stored one');

-- ---- 11: a low-confidence different relationship is ignored ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Charlie', 'person', 'boss', null,
  0.3, 0.3, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select relationship from public.persons where canonical_name = 'charlie'),
  'coworker', 'a below-threshold relationship challenger is kept out');

-- ---- 12: relationship FILL when stored is null needs no confidence (today's rule) ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', null, null,
  0.3, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', 'sister', null,
  0.3, 0.2, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select relationship from public.persons where canonical_name = 'dana'),
  'sister', 'a null relationship fills at any confidence');

-- ---- 13: valence last-write-wins when present, kept when absent ----
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', null, -0.6,
  0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select * from public.reconcile_person(
  'a1111111-1111-1111-1111-111111111111', 'Dana', 'person', null, null,
  0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}');
select is(
  (select valence::numeric from public.persons where canonical_name = 'dana'),
  -0.6::numeric, 'valence keeps last non-null write');

-- ---- 14: every call above also wrote an entry_persons mention row ----
select is(
  (select count(*)::int from public.entry_persons
    where entry_id = 'e0000000-0000-0000-0000-0000000000ee'),
  11, 'each reconcile writes one entry_persons row');

-- ---- 15: a non-canonicalizable name no-ops (returns no row, writes nothing) ----
select is(
  (select count(*)::int from public.reconcile_person(
     'a1111111-1111-1111-1111-111111111111', '$$$', 'person', null, null,
     0.9, 0.9, 'e0000000-0000-0000-0000-0000000000ee', null, '{}')),
  0, 'a non-canonicalizable name is a no-op');

-- ---- and: clients cannot execute it ----
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"a1111111-1111-1111-1111-111111111111","role":"authenticated"}';
select throws_ok(
  $$select * from public.reconcile_person(
      'a1111111-1111-1111-1111-111111111111', 'X', 'person', null, null,
      0, 0, 'e0000000-0000-0000-0000-0000000000ee', null, '{}')$$,
  '42501', 'permission denied for function reconcile_person',
  'authenticated cannot execute reconcile_person');

select * from finish();
rollback;
```

Count check — `lives_ok`(1) + `is`(19) + `throws_ok`(1) = **21** = `plan(21)` (5 gate-pinning assertions added in review).

- [ ] **Step 2: Run pgTAP to verify it fails**

Run: `supabase db reset && supabase test db`
Expected: `reconcile_person_test` FAILS — `function public.reconcile_person(...) does not exist`. All other test files still pass.

- [ ] **Step 3: Write the migration**

Create `supabase/migrations/20260710000001_reconcile_person.sql`:

```sql
-- ---------------------------------------------------------------------------
-- GOO-329 — reconcile_person: confidence-gated retyping on re-detection.
--
-- Replaces the worker's raw persons UPSERT (detect-persons.ts) with one atomic
-- SECURITY DEFINER function so the merge rules are pgTAP-testable. Policy:
--   * new subject           -> stored as detected (confidence gates RE-typing only)
--   * kind                  -> person -> pet/place and pet <-> place retype when
--                              kind_confidence >= 0.7; pet/place -> person ("demotion")
--                              additionally needs a non-empty relationship at
--                              relationship_confidence >= 0.7, so a bare re-mention
--                              (the model's context-less 'person' default) can never
--                              wipe a specialized kind. Otherwise keep (anti-thrash).
--   * relationship          -> fills when null (previous first-write rule), and a
--                              DIFFERENT value now overwrites when its confidence
--                              clears the same 0.7 bar (was: never).
--   * valence / frequency / last_mentioned -> unchanged semantics (GOO-331 valence
--                              last-write-wins when present; frequency +1 per mention).
--
-- Canonicalization reuses public.canonicalize_part_name — the SQL port of the
-- worker's shared `canonicalize` that rename_person already reuses.
--
-- Execution: service_role ONLY. Clients hold no UPDATE on persons at all
-- (20260709000005) and must not reopen a write path through this function.
-- ---------------------------------------------------------------------------

create or replace function public.reconcile_person(
  p_user_id                 uuid,
  p_name                    text,
  p_kind                    public.mention_kind,
  p_relationship            text,
  p_valence                 numeric,
  p_kind_confidence         numeric,
  p_relationship_confidence numeric,
  p_entry_id                uuid,
  p_context                 text,
  p_triggered_parts         text[]
) returns table (
  person_id uuid,
  old_kind  public.mention_kind,
  new_kind  public.mention_kind,
  retyped   boolean
)
language plpgsql
security definer
set search_path = public, pgmq, extensions
as $$
declare
  c_retype_min constant numeric := 0.7;
  v_cn    text    := public.canonicalize_part_name(p_name);
  v_rel   text    := nullif(trim(coalesce(p_relationship, '')), '');
  v_kconf numeric := least(1, greatest(0, coalesce(p_kind_confidence, 0)));
  v_rconf numeric := least(1, greatest(0, coalesce(p_relationship_confidence, 0)));
  v_old   public.mention_kind;
  v_new   public.mention_kind;
  v_id    uuid;
begin
  -- Non-canonicalizable name: no-op (the worker pre-skips these too).
  if v_cn is null or v_cn = '' then
    return;
  end if;

  select p.kind into v_old
    from public.persons p
   where p.user_id = p_user_id and p.canonical_name = v_cn;

  insert into public.persons
    (user_id, name, canonical_name, relationship, kind, valence, frequency, first_mentioned, last_mentioned)
  values
    (p_user_id, p_name, v_cn, v_rel, p_kind, p_valence, 1, now(), now())
  on conflict (user_id, canonical_name) do update
    set frequency      = public.persons.frequency + 1,
        last_mentioned = now(),
        relationship   = case
          -- fill when empty: the pre-GOO-329 first-write rule, kept
          when public.persons.relationship is null and v_rel is not null
            then v_rel
          -- confident overwrite of a different stored relationship (GOO-329)
          when v_rel is not null
               and v_rel is distinct from public.persons.relationship
               and v_rconf >= c_retype_min
            then v_rel
          else public.persons.relationship
        end,
        kind = case
          -- specialize the generic default, now confidence-gated
          when public.persons.kind = 'person' and excluded.kind <> 'person'
               and v_kconf >= c_retype_min
            then excluded.kind
          -- correct between specialized kinds (pet <-> place)
          when public.persons.kind <> 'person' and excluded.kind <> 'person'
               and excluded.kind <> public.persons.kind
               and v_kconf >= c_retype_min
            then excluded.kind
          -- GUARDED demotion pet/place -> person: needs a positive human signal
          when public.persons.kind <> 'person' and excluded.kind = 'person'
               and v_kconf >= c_retype_min
               and v_rel is not null
               and v_rconf >= c_retype_min
            then 'person'::public.mention_kind
          else public.persons.kind
        end,
        valence    = coalesce(excluded.valence, public.persons.valence),
        updated_at = now()
  returning id, kind into v_id, v_new;

  insert into public.entry_persons (entry_id, person_id, user_id, name, context, triggered_parts)
  values (p_entry_id, v_id, p_user_id, p_name, nullif(p_context, ''), coalesce(p_triggered_parts, '{}'));

  return query select v_id, coalesce(v_old, v_new), v_new, (v_old is not null and v_old <> v_new);
end;
$$;

revoke all on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[])
  from public, anon, authenticated;
grant execute on function public.reconcile_person(uuid, text, public.mention_kind, text, numeric, numeric, numeric, uuid, text, text[])
  to service_role;
```

- [ ] **Step 4: Run pgTAP to verify it passes**

Run: `supabase db reset && supabase test db`
Expected: `reconcile_person_test` PASSES all 21; `mention_kind_test`, `merge_persons_test`, `rename_person_test`, and every other file still green.

- [ ] **Step 5: Lint the migration**

Run: `npx squawk supabase/migrations/20260710000001_reconcile_person.sql`
Expected: no findings (function-only DDL, no table rewrites/locks).

- [ ] **Step 6: Commit**

```bash
git add supabase/migrations/20260710000001_reconcile_person.sql supabase/tests/reconcile_person_test.sql
git commit -m "feat(persons): reconcile_person RPC — confidence-gated retyping (GOO-329)"
```

---

### Task 3: Worker calls the RPC (replace the raw UPSERT)

**Files:**
- Modify: `worker/src/stages/detect-persons.ts` (`upsertPersons`; new exported pure `reconcileArgs`)
- Test: `worker/src/__tests__/detect-persons.test.ts`

**Dependencies:** Task 1 (the `DetectedPerson` confidence fields), Task 2 (the function must exist for local pipeline runs)

**Verification:** `cd worker && npx vitest run && npx tsc --noEmit` → all green

**Approval Gate:** none

**Linear Sync:** Comment on GOO-329: "Task 3 done — worker reconciles via the RPC, retype breadcrumbs logged, tests green at <sha>." Do not change issue state.

- [ ] **Step 1: Write the failing test for the pure param mapper**

The repo's worker tests cover pure functions only (no sql mocking); the RPC's semantics are pgTAP-covered, so the unit seam is the detection→params mapping. Append to `worker/src/__tests__/detect-persons.test.ts` (extend the top-of-file import to include `reconcileArgs`):

```ts
describe("reconcileArgs", () => {
  it("maps a detection to reconcile_person params — '' relationship becomes null (GOO-329)", () => {
    const args = reconcileArgs("u-1", "e-1", {
      name: " Rex ",
      relationship: "",
      kind: "pet",
      valence: 0.5,
      kindConfidence: 0.9,
      relationshipConfidence: 0,
      context: "walked the dog",
      triggeredParts: ["The Caretaker"],
    });
    expect(args).toEqual({
      userId: "u-1",
      entryId: "e-1",
      name: "Rex",
      kind: "pet",
      relationship: null,
      valence: 0.5,
      kindConfidence: 0.9,
      relationshipConfidence: 0,
      context: "walked the dog",
      triggeredParts: ["The Caretaker"],
    });
  });

  it("passes a non-empty relationship through and nulls an empty context", () => {
    const args = reconcileArgs("u-1", "e-1", {
      name: "Sarah",
      relationship: "boss",
      kind: "person",
      valence: null,
      kindConfidence: 0.3,
      relationshipConfidence: 0.8,
      context: "",
      triggeredParts: [],
    });
    expect(args.relationship).toBe("boss");
    expect(args.context).toBeNull();
    expect(args.valence).toBeNull();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd worker && npx vitest run src/__tests__/detect-persons.test.ts`
Expected: FAIL — `reconcileArgs` is not exported.

- [ ] **Step 3: Implement `reconcileArgs` and rewire `upsertPersons`**

In `worker/src/stages/detect-persons.ts`, add above `upsertPersons`:

```ts
/** Pure mapping from a parsed detection to reconcile_person's params — the unit-
 *  testable seam in front of the RPC call (the merge semantics themselves are
 *  pgTAP-tested on the SQL side, GOO-329). */
export interface ReconcileArgs {
  userId: string;
  entryId: string;
  name: string;
  kind: MentionKind;
  relationship: string | null;
  valence: number | null;
  kindConfidence: number;
  relationshipConfidence: number;
  context: string | null;
  triggeredParts: string[];
}

export function reconcileArgs(userId: string, entryId: string, p: DetectedPerson): ReconcileArgs {
  const name = p.name.trim();
  return {
    userId,
    entryId,
    name,
    kind: p.kind,
    relationship: p.relationship.length > 0 ? p.relationship : null,
    valence: p.valence,
    kindConfidence: p.kindConfidence,
    relationshipConfidence: p.relationshipConfidence,
    context: p.context.length > 0 ? p.context : null,
    triggeredParts: p.triggeredParts,
  };
}
```

Replace the whole body of `upsertPersons` (the raw `insert into public.persons … on conflict …` block AND the separate `entry_persons` insert — the RPC does both) with:

```ts
async function upsertPersons(
  userId: string,
  entryId: string,
  persons: DetectedPerson[],
): Promise<void> {
  for (const p of persons) {
    const a = reconcileArgs(userId, entryId, p);
    const cn = canonicalize(a.name);
    if (!cn) continue; // skip non-canonicalizable names (matches the Firestore backend)

    // The RPC owns the persons upsert (confidence-gated retyping, GOO-329) and the
    // entry_persons mention insert, atomically. service_role connection required.
    const rows = await sql<{ person_id: string; old_kind: string; new_kind: string; retyped: boolean }[]>`
      select * from public.reconcile_person(
        ${a.userId}, ${a.name}, ${a.kind}, ${a.relationship}, ${a.valence},
        ${a.kindConfidence}, ${a.relationshipConfidence},
        ${a.entryId}, ${a.context}, ${a.triggeredParts}
      )
    `;
    const r = rows[0];
    if (r?.retyped) {
      // Cheap thrash observability: retypes should be rare and evidence-driven.
      console.log(`reconcile_person retyped ${r.person_id}: ${r.old_kind} -> ${r.new_kind}`, entryId);
    }
  }
}
```

- [ ] **Step 4: Run the full worker suite + typecheck**

Run: `cd worker && npx vitest run && npx tsc --noEmit`
Expected: all files pass (the two new `reconcileArgs` tests included), tsc clean.

- [ ] **Step 5: Commit**

```bash
git add worker/src/stages/detect-persons.ts worker/src/__tests__/detect-persons.test.ts
git commit -m "feat(persons): reconcile detections through the RPC (GOO-329)"
```

---

### Task 4: End-to-end verification + PR

**Files:** none new

**Dependencies:** Tasks 1-3

**Verification:** the four commands below, all green

**Approval Gate:** **pause before `gh pr create`** — pushing and opening the PR is outward-facing; confirm with the operator unless the session has a standing instruction to proceed.

**Linear Sync:** Attach the PR to GOO-329 (linear-code bot does this on push via the branch name). Comment with the PR URL. Leave the issue In Progress until the PR merges.

- [ ] **Step 1: Full local verification**

```bash
cd worker && npx vitest run && npx tsc --noEmit && cd ..
supabase db reset && supabase test db
npx squawk supabase/migrations/20260710000001_reconcile_person.sql
```

Expected: worker 200+ tests pass; every pgTAP file passes (reconcile_person_test 21/21); squawk clean.

- [ ] **Step 2: Push and open the PR**

```bash
git push -u origin nick/goo-329-retype-a-mention-when-new-context-challenges-its-type
gh pr create \
  --title "feat(persons): retype a mention when new context challenges its type (GOO-329)" \
  --body "$(cat <<'EOF'
## Summary
- detection LLM now emits per-field `kindConfidence` / `relationshipConfidence` (missing → 0, clamped)
- new `reconcile_person` SECURITY DEFINER RPC (service_role-only) replaces the worker's raw persons UPSERT and owns the merge rules:
  - `kind`: person → pet/place and pet ↔ place retype at confidence ≥ 0.7; pet/place → person additionally requires a confident, non-empty relationship (a bare re-mention can never wipe a specialized kind)
  - `relationship`: still fills when null; a *different* value now overwrites at confidence ≥ 0.7 (was: never)
  - `valence` / `frequency` / `last_mentioned`: unchanged
- 21 pgTAP assertions cover the gates, the demotion guard, the no-op path, and the execute grant

Spec: `docs/superpowers/specs/2026-07-10-goo-329-reconcile-person-retype-design.md`

## Test plan
- [x] worker vitest + tsc
- [x] `supabase db reset && supabase test db` (all pgTAP)
- [x] squawk on the new migration

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01RF1Ak8ah5kYx4SWMxsTCo6
EOF
)"
```

- [ ] **Step 3: Babysit the PR to merge-ready**

Follow the repo's normal flow: wait for Squawk/pgTAP/Seer/Copilot, triage every review thread (fix at root cause, reply + resolve), and apply the `merge-queue` label once green with zero unresolved threads (standing rule). Note deploy: the worker Cloud Run service (`goodparts-worker`) needs a manual deploy after merge — flag it in the final report.

---

## Self-Review (done at write time)

- **Spec coverage:** LLM contract (Task 1), RPC + threshold + demotion guard + grants (Task 2), worker wiring + retype breadcrumb (Task 3), all four spec deliverables mapped. Spec §4's "mocked client" unit test is deliberately replaced by the pure `reconcileArgs` seam + pgTAP semantics coverage — the repo has no sql-mocking infrastructure and the RPC's behavior is fully SQL-tested (deviation noted here, intentional).
- **Placeholder scan:** none — every step carries the full code/commands.
- **Type consistency:** `DetectedPerson.kindConfidence/relationshipConfidence` (Task 1) are consumed by `reconcileArgs` (Task 3) with the same names; RPC param order in Task 3's call matches Task 2's signature (user, name, kind, relationship, valence, kconf, rconf, entry, context, parts); `plan(21)` matches 21 assertions (1 lives_ok + 19 is + 1 throws_ok).

## Shipped deviations (post-review, recorded after execution)

- pgTAP grew 16 → 21 assertions: review-driven negatives pinning the demotion arm's two confidence gates, the pet↔place gate, the exact-0.7 `>=` boundary, and the RPC-side valence clamp.
- The `entry_persons` count assertion is Dana-scoped (expects 4) instead of the fragile running total of 11.
- The migration gained `set local lock_timeout/statement_timeout` (squawk `require-timeout-settings`, repo-wide convention) and a `v_val` clamp of `p_valence` into [-1, 1] (null-preserving) — the RPC is now the sole persons write path, so the invariant that 20260709000004 delegated to the worker lives in SQL too.
- A comment above the `v_old` read documents that `old_kind`/`retyped` can be stale under a concurrent create/retype (merge itself stays correct; the tuple only feeds a log breadcrumb).
- Deploy note: the migration must apply BEFORE the manual Cloud Run worker deploy — the new worker throws "function does not exist" against an un-migrated DB; the old worker runs fine against a migrated DB (function-only migration).
