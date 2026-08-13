# 017 — Self Is Not a Part, and `role_category` Stays Four-Valued

## Context

GoodParts catalogues parts. Every screen is parts, and parts are what is in the way —
protectors organised around a burden, and the exile carrying it. Nothing in the product
tracks Self, which is the thing IFS is actually moving toward.

The obvious repair is to add `SELF` to `role_category`. It has been proposed once already
and will be proposed again, because it is a small edit that appears to make the missing
concept representable. The reasons against it are not visible from the enum: they need both
the IFS framing and a map of what consumes that value, and neither fits in a code comment
at the type definition.

This records the decision so the next person finds it rather than re-deriving it — or not
re-deriving it, and shipping the value.

The enum today, in `20260621000001_init_schema.sql:18` of the
[`feeling-mindful-supabase`](004-backend-supabase-over-firebase.md) repository:

```sql
create type public.role_category as enum
  ('PROTECTOR', 'EXILE', 'FIREFIGHTER', 'MANAGER', 'UNKNOWN');
```

Four functional roles plus `UNKNOWN`, which is a "not yet classified" sentinel rather than a
fifth kind of part.

## Decision

`role_category` stays four-valued plus `UNKNOWN`. **Self is not modelled as a part**, and
not as a row anywhere.

What replaces the idea: GOO-377 adds a per-appearance **stance** to `entry_parts` — how the
user was relating to each part in that entry, from blended through to compassionate. Self
shows up as the trend in that stance over time, which is the axis IFS actually moves along,
rather than as an entity the schema has to hold.

## Rationale

### The IFS position

Self is definitionally not a part. It is what is present when parts unblend — not developed
or acquired, but revealed. A part is a protector or an exile; Self is what they can come to
trust. Modelling it as a fifth role is a category error in the framework the whole product
is built on, and the product's credibility rests on getting that framework right.

### The engineering position, which is the part a code comment would miss

**The enum is not the source of truth for this vocabulary.** That is the load-bearing fact,
and it is not visible from the type definition. Four hardcoded role vocabularies carry the
real one, in the worker:

| Location | Constant |
| -- | -- |
| `worker/src/stages/roleCategoryGap.ts:35` | `ROLE_CATEGORIES = ["MANAGER", "EXILE", "PROTECTOR", "FIREFIGHTER"]` |
| `worker/src/reclassify-parts.ts:32` | `CATEGORIES = ["MANAGER", "FIREFIGHTER", "EXILE", "PROTECTOR"]` |
| `worker/src/stages/analyze.ts:25` | `ROLE_CATEGORY_GUIDE`, which defines the four in prose for the model |
| `worker/src/stages/types.ts:24, :38` | the `DetectedPart["roleCategory"]` union, and `VALID_ROLES` — the set the code will accept at all |

They are not four independent copies: `reclassify-parts.ts:4` imports `ROLE_CATEGORY_GUIDE`
from `analyze.ts` rather than restating it, and a test pins exactly that sharing
(`worker/src/__tests__/reclassify-parts.test.ts:77`).

The fourth row is the one that settles the question, and it is the one a reader of the enum
is least likely to find. `coerceRole` (`types.ts:40-43`) upper-cases whatever the model
returned and rewrites anything outside `VALID_ROLES` to `UNKNOWN`, and **every** detected
part passes through it (`analyze.ts:172`) before any write to `public.parts`. The TypeScript
union at `:24` rejects `SELF` at build time; `coerceRole` would discard it at runtime.

So adding `SELF` to the Postgres enum does not add it to the system — the value would be
legal in the column and never once written to it. It creates a value that:

- **the pipeline cannot produce, and would actively destroy** — `analyze`'s prompt offers the
  model four categories, defined functionally (proactive protector, reactive protector,
  burden-carrier, unspecified protector), so nothing in that vocabulary can emit Self. A
  prompt is only a request, though; `coerceRole` is the enforcement, and it is unconditional.
- **the reclassifier would strip** — `reclassify-parts.ts` asks the model to sort a stored
  part into one of `CATEGORIES`, above a `MIN_CONFIDENCE` of 0.7. Feed it a Self row and it
  answers with whichever of the four fits best, because that is the only question its prompt
  can be asked. GOO-364 already ran this pass over production data.
- **the gap detector would not count** — `roleCategoryGap.ts` looks for an
  under-represented category to aim a prompt at, over its own four. A fifth value is
  invisible to it, or, if added, produces prompts inviting the user to go find their missing
  Self, which is the opposite of what the concept means. Worth noting what that file already
  records about the four we have: production counts of MANAGER 22, EXILE 12, PROTECTOR 1,
  FIREFIGHTER 0 (`:4-7`). The system cannot reliably populate the vocabulary it has, which is
  a poor argument for widening it.
- **the client renders as unknown** — and this is the most user-visible instance of the same
  failure. `src/data/model.ts:28,66` types `roleCategory` as a bare `string`, so a fifth value
  type-checks silently here. `ROLE_CATEGORY_COLORS` (`src/design-tokens/colors.ts:75`) is
  four-keyed and falls back to `Colors.unknown` (`:83`), and `ROLE_GLYPHS`
  (`src/components/partRoleGlyph.ts:8-13`) is four-keyed too, falling back to a neutral
  `tag`. A Self part would render with that neutral glyph, the grey unknown colour and the
  literal text `SELF`, and would not be reachable from the role filter rail. Nothing breaks;
  it just quietly looks like a part the app failed to classify.

That is the shape of the failure: not a crash, but a value that exists in the type and
almost nowhere in the behaviour, disagreeing differently with each consumer.

### And the consumers that would act on it

Beyond the vocabulary lists, a Self row would be acted on by machinery that — with one
exception — never consults `role_category` at all. That is worse than role-awareness, not
better: there is no existing branch to hang a guard on.

- **Duplicate detection** (`worker/src/stages/detect-duplicates.ts`) is the exception, and it
  reads the category in the one way that hurts. It scores every pair among a user's top parts
  on name-word overlap *plus a same-role bonus of +0.3, suppressed only when the role is
  `UNKNOWN`* (`:64-71`), blends that with embedding cosine, sends pairs at or above
  `HEURISTIC_THRESHOLD` (0.3) to the model, and writes a `disambiguate` prompt above
  `LLM_CONFIDENCE_THRESHOLD`. Its prompt does say that parts with different roles are not
  duplicates (`:120`). The hazard is the opposite of role-blindness: two Self rows would
  collect the full same-role bonus, which alone meets the heuristic floor with no name overlap
  at all. Duplicate detection would treat Self as one more category to match on, and propose
  merging Self with Self.
- **Archetype grounding** (`worker/src/archetype-match.ts`) matches a part against the shared
  IFS archetype corpus above `ARCHETYPE_SIMILARITY_FLOOR`. Self has no archetype to ground
  against; it would be drawn toward the nearest protector-shaped one.
- **`part_relationships`** (`init_schema.sql:129`) would hold Self as a peer of protectors.
  Note that it has no `role_category` column and `map-relationships.ts` never reads one — the
  graph is category-blind, so nothing there could decline the edge.
- **`merge_parts` / `rename_part`** (introduced in `20260703000001_part_mutations.sql`, both
  since superseded — `merge_parts` by `20260709000001_part_merge_undo.sql:44`, `rename_part`
  by `20260704000002_rename_part_retry.sql:20`) would let a user fold Self into a part.
  Neither reads `role_category`; `merge_parts` guards on authentication, self-merge, ownership
  and name collision, and the survivor simply keeps its own category.

Each of those is data corruption rather than an error. Nothing raises; the rows just quietly
stop meaning what they say.

The merge is recoverable, but only just, and the qualification matters more than a flat claim
of irreversibility would. `merge_parts` snapshots both rows into `part_merge_history` before
it mutates anything (`20260709000001_part_merge_undo.sql:117-140`) and `undo_merge` restores
`role_category` along with the rest (`:270`) — but the only route to it is the Undo alert the
client fires immediately after the merge (`src/components/part/mergeUndo.ts:13-36`). Nothing
else in the UI lists an undoable merge, and `undo_merge` refuses with `undo_conflict` once
state has diverged. So the window is one alert wide.

### A note on a claim that did not survive checking

The ticket that prompted this doc described duplicate detection as `find_duplicate_parts`
with a cosine floor of 0.86. There is no such SQL function and no such threshold anywhere in
either repository; duplicate detection is worker-side and two-stage, with a blended heuristic
score gating an LLM confirmation. The name is not invented, which is presumably where the
claim came from: `detect-duplicates.ts:13` describes the stage as porting *"the legacy
Firebase `findDuplicateParts`"*. That comment is the whole remaining trace of it.

The conclusion is unchanged — Self would be merge-eligible either way — but the mechanism is
recorded here as it actually is, since a doc that misdescribes the code teaches the next
reader something false. Which is the same failure this document exists to prevent, one level
up.

## Alternatives Considered

**A fifth enum value, `SELF`.** Rejected above: wrong in IFS, and in engineering terms it
would be a value the worker's vocabularies do not contain, `coerceRole` would discard before
storage, and the consumers would misuse if it ever got past them. Adding it *correctly* means
`types.ts` (the union and `coerceRole`), the analyze prompt — which is also the reclassify
prompt, since `reclassify-parts.ts:4` imports it — `roleCategoryGap.ts`, the merge path, the
archetype path, the relationship graph, and the client's colour, glyph and filter maps. At
which point the change is no longer "one enum value", and is still wrong in the framework.

**A Self score, streak or progress bar.** Rejected. Gamifying Self-leadership invites a
manager part to start optimising the metric, which is precisely the part the user would be
trying to unblend from. The product's whole posture is slowing down; a streak is the
opposite instruction. GOO-377 stores stance as a label rather than a 1–5 scale for this
reason — so a mean cannot be taken of it without someone deciding to.

**A separate `self_moments` table.** Not rejected on principle, but premature. It presumes
Self-leadership arrives in discrete, detectable moments; the stance data from GOO-377 is
what would show whether that is true. Revisit once there is evidence, not before.

## Outcomes

- `role_category` remains `('PROTECTOR', 'EXILE', 'FIREFIGHTER', 'MANAGER', 'UNKNOWN')`.
- A `comment on type public.role_category` in the backend repository points at this document
  from the database catalog, so the constraint is discoverable at the point of temptation —
  someone reading the type in `psql` or a schema browser finds the reason, not just the
  values. It is a new migration rather than an edit to `init_schema.sql`, because migrations
  there are never edited after landing. A pgTAP test asserts that comment's text, so the
  catalog and this document cannot drift apart silently — which is the failure mode this
  whole family of decisions is about, applied to prose.
- The real block is not the comment, though, and a reader should not leave with the
  impression that a fifth value is merely discouraged. `coerceRole` (`types.ts:40-43`) is the
  enforcement: an unrecognised role is rewritten to `UNKNOWN` before it can be stored.
- GOO-377 carries the replacement: per-appearance stance on `entry_parts`.

## Related

- [015 — Analysis Runs in the Cloud](015-cloud-analysis.md)
- [004 — Backend on Supabase over Firebase](004-backend-supabase-over-firebase.md)
- GOO-377 — track the user's stance toward each part, the axis this decision defers to
- GOO-364 — the reclassification pass that would sort a Self row into one of the four
- GOO-333 / GOO-363 — the archetype corpus a Self name would be grounded against

## Status

- **Created**: 2026-08-13 (Phase: Build)
- **Status**: Accepted
- **Ticket**: GOO-378
