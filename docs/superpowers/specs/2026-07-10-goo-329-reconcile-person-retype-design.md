# GOO-329 — Retype a mention when new context challenges its type

**Date:** 2026-07-10
**Issue:** [GOO-329](https://linear.app/feelingmindful/issue/GOO-329/retype-a-mention-when-new-context-challenges-its-type)
**Repo:** feeling-mindful-supabase (backend-only; no goodparts client change)
**Depends on:** GOO-328 (`mention_kind` enum + `persons.kind` + detection) — PR #49

## Problem

The detect-persons stage upserts detected subjects into `public.persons` keyed on
`(user_id, canonical_name)`. On re-detection of an existing row, the current merge
rules are static:

- `kind` — a row still at the `'person'` default adopts a newly-detected pet/place
  once, then the kind is **frozen**: no correction between pet/place, no demotion
  back to person (`detect-persons.ts`, ON CONFLICT `case`).
- `relationship` — **first-write-wins** (`coalesce`): a later, contradictory
  relationship is ignored.
- `valence` — last-write-wins when present (already updates; unchanged by this work).

So when later entries provide better evidence — "Charlie" turns out to be the dog,
"Sarah" turns out to be the boss rather than a friend — the stored record can never
self-correct. The detection LLM also emits **no confidence signal**, so there is
nothing to gate an overwrite on.

## Decisions (brainstormed + approved)

1. **Trigger:** confidence threshold, single entry. One later detection at
   confidence ≥ threshold retypes immediately. No cross-entry evidence
   accumulation. "Don't thrash on a single ambiguous entry" is satisfied by the
   threshold: ambiguous detections carry low confidence and never overwrite.
2. **Demotion guard:** `person → pet/place` and `pet ↔ place` retype at the
   threshold. But `pet/place → person` additionally requires a **positive human
   signal**: a non-empty detected relationship at relationship-confidence ≥
   threshold. A bare re-mention (model defaults to `person` with no cue) must not
   wipe a specialized kind.
3. **Confidence shape:** per-field — the detection LLM emits `kindConfidence` and
   `relationshipConfidence` (0–1) per person. Missing/absent values default to
   **0** (fail safe: keep the stored value).
4. **Where the logic lives (approach B):** a new `reconcile_person` SECURITY
   DEFINER RPC owns the upsert + merge rules, replacing the raw UPSERT in worker
   TS. Matches the repo convention (`merge_persons`, `rename_person`,
   `submit_entry`) and makes the conditional merge **pgTAP-testable** — the
   current UPSERT has no SQL-level test coverage.

## Design

### 1. `reconcile_person` RPC (new migration)

```
public.reconcile_person(
  p_user_id                 uuid,
  p_name                    text,
  p_kind                    public.mention_kind,
  p_relationship            text,          -- '' / null when none detected
  p_valence                 numeric,       -- null when none
  p_kind_confidence         numeric,       -- 0..1, defaulted to 0 upstream when absent
  p_relationship_confidence numeric,       -- 0..1, same
  p_entry_id                uuid,
  p_context                 text,
  p_triggered_parts         text[]
) returns table (person_id uuid, old_kind public.mention_kind,
                 new_kind public.mention_kind, retyped boolean)
```

- `SECURITY DEFINER`, pinned `search_path`. **EXECUTE granted to `service_role`
  only** — not `authenticated`. Clients already hold no UPDATE on `persons` at
  all (locked down in the GOO-328 migration); this RPC must not reopen a path.
- Canonicalizes `p_name` internally with the existing SQL `canonicalize`;
  returns nothing / no-ops when the name does not canonicalize (worker also
  pre-skips, as today).
- Atomic: the persons INSERT … ON CONFLICT and the `entry_persons` mention
  insert happen in the same function.
- Threshold constant declared in the function: `RETYPE_MIN_CONFIDENCE
  constant numeric := 0.7;` — lives in SQL so pgTAP exercises the real gate.

**New-person INSERT:** stores detected `kind`/`relationship`/`valence` as-is —
identical to today. Confidence gates only *re*-typing; first detection of a new
subject is never blocked, so there is no behavior change for new rows.

**ON CONFLICT `(user_id, canonical_name)` DO UPDATE:**

```sql
frequency      = persons.frequency + 1,          -- unchanged
last_mentioned = now(), updated_at = now(),      -- unchanged
valence        = coalesce(excluded.valence, persons.valence),  -- unchanged

kind = case
  -- specialize the generic default, now confidence-gated
  when persons.kind = 'person' and excluded.kind <> 'person'
       and p_kind_confidence >= RETYPE_MIN_CONFIDENCE
    then excluded.kind
  -- correct between specialized kinds (pet <-> place)
  when persons.kind <> 'person' and excluded.kind <> 'person'
       and excluded.kind <> persons.kind
       and p_kind_confidence >= RETYPE_MIN_CONFIDENCE
    then excluded.kind
  -- GUARDED demotion pet/place -> person: needs a positive human signal
  when persons.kind <> 'person' and excluded.kind = 'person'
       and p_kind_confidence >= RETYPE_MIN_CONFIDENCE
       and nullif(trim(p_relationship), '') is not null
       and p_relationship_confidence >= RETYPE_MIN_CONFIDENCE
    then 'person'
  else persons.kind                               -- otherwise keep (anti-thrash)
end,

relationship = case
  -- fill when empty (today's first-write behavior, kept)
  when persons.relationship is null
       and nullif(trim(p_relationship), '') is not null
    then p_relationship
  -- NEW: confident overwrite of a different stored relationship
  when nullif(trim(p_relationship), '') is not null
       and p_relationship is distinct from persons.relationship
       and p_relationship_confidence >= RETYPE_MIN_CONFIDENCE
    then p_relationship
  else persons.relationship
end
```

Returns `old_kind`/`new_kind`/`retyped` so the worker can log retype events
(cheap thrash observability; no schema for audit history in this slice).

**Intentional behavior changes to today's rules:**

- First-time `person → pet/place` specialization (GOO-328 shipped it
  unconditionally on re-detection) now requires `kind_confidence ≥ 0.7`. A
  confident pet detection still specializes; a shaky guess no longer locks the
  row. No existing SQL test asserts the unconditional behavior, so nothing breaks.
- A stored relationship can now be overwritten by a confident, different
  detection (was: never).

### 2. Detection LLM output (worker)

`worker/src/stages/detect-persons.ts`:

- `DetectedPerson` gains `kindConfidence: number` and
  `relationshipConfidence: number` (0–1).
- `SYSTEM` prompt: emit both per person, with guidance —
  high `kindConfidence` for `pet`/`place` **only** on an explicit animal/location
  cue; a bare name defaults to `kind:"person"` with *modest* confidence (never
  1.0 without evidence); high `relationshipConfidence` only when the
  relationship is explicit in the text.
- `parsePersonDetection`: parse both through the existing `clampConfidence`
  (`worker/src/util.ts`); **missing → 0**. Kind parsing keeps `normalizeKind`
  (trim/lowercase allowlist, added on PR #49).

### 3. Worker wiring

`upsertPersons` (`detect-persons.ts`) stops issuing the raw UPSERT +
`entry_persons` insert and instead calls
`rpc('reconcile_person', {...})` once per detected person. Loop structure,
`canonicalize` pre-skip, and `triggeredParts` seeding stay. When the RPC returns
`retyped = true`, log a breadcrumb with `old_kind → new_kind`.

### 4. Tests

**pgTAP** — new `supabase/tests/reconcile_person_test.sql` (~14 assertions):

1. new subject inserts with detected kind/relationship/valence
2. re-detection bumps frequency + last_mentioned
3. person → pet at confidence ≥ 0.7 retypes
4. person → pet below threshold keeps person
5. pet → place at threshold retypes (specialized correction)
6. pet → person **blocked** on a bare re-mention (kind confident, no relationship)
7. pet → person **allowed** with confident positive relationship
8. relationship fills when stored is null (any confidence per fill rule)
9. relationship overwritten by different value at ≥ 0.7
10. relationship kept when challenger is below threshold
11. valence last-write-wins when present, kept when null
12. `entry_persons` row written
13. `authenticated` cannot execute `reconcile_person`
14. non-canonicalizable name no-ops

**Worker unit** — `worker/src/__tests__/detect-persons.test.ts`: parse/clamp/
default-to-0 of both confidences; `upsertPersons` invokes
`rpc('reconcile_person', …)` with correctly mapped args (mocked client).

### 5. Edge cases

- Absent confidence → 0 → no overwrite (fail safe toward stored value).
- A pet's relationship text ("companion") cannot trigger demotion — demotion
  requires the *model* to claim `kind = 'person'`, not merely a relationship string.
- `valence` semantics untouched (GOO-331 behavior preserved).
- The `(user_id, canonical_name)` collision (pet "Charlie" vs coworker
  "Charlie" sharing a row) stays out of scope — disambiguation territory
  (GOO-330 family); noted in the GOO-328 migration as deferred.
- Stages scoped to `kind = 'person'` (suggest-prompts PEOPLE section,
  detect-person-duplicates) naturally start/stop consuming a row when it is
  retyped — intended.

## Out of scope

- Cross-entry evidence accumulation / vote counting (decided against).
- Retype audit history table.
- Kind-aware prompt generation and pet/place same-kind dedup (follow-ups noted
  on PR #49).
- Client changes — goodparts already renders `kind`/`relationship` reactively.

## Deliverables

1. A new dated migration `supabase/migrations/*_reconcile_person.sql` (RPC + grants)
2. pgTAP `supabase/tests/reconcile_person_test.sql`
3. Worker: `detect-persons.ts` prompt/type/parse + RPC wiring; unit tests
