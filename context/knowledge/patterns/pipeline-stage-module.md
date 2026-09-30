# Pattern: Pipeline Stage Module

## Description
Every enrichment step in the worker is a small, self-contained module that exports a single
object satisfying the `Stage` interface: a `name` string and an async `run(ctx)` that receives
the shared `StageContext` for one entry. The stage does its own LLM call and its own database
write; it never knows what runs before or after it. The orchestrator in `worker/src/pipeline.ts`
holds the ordering as two plain arrays, writes the running stage's `name` into
`pipeline_jobs.stage` (and into `entries.status`) before invoking it, and wraps the call in the
LLM cost-attribution context so every model call made inside the stage is tagged with that stage
name.

Because the stage list is just an array of objects, adding, removing, or reordering a step is a
one-line change, and a test can pass its own array to `processEntry` / `processPostEnrichment`
instead of the defaults.

## When to Use
- Adding a new enrichment step that reads an entry's transcript and writes derived rows
  (analysis, forecasts, memory, embeddings, prompt suggestions, duplicate detection).
- Deciding whether a new step is *core* (must finish before the entry is shown as enriched) or
  *post-enrichment* (best-effort, must never fail an already-enriched entry) — the choice is
  expressed purely by which array the stage is added to.
- Needing per-step progress visible to the client: the stage `name` is the value the client sees
  as the entry's status while the step runs.

## Pattern
1. Create one file per stage under `worker/src/stages/`.
2. Export a `const <name>Stage: Stage` object with:
   - `name` — the string written to `pipeline_jobs.stage` and `entries.status` while it runs.
   - `run(ctx)` — an async function that reads what it needs from `StageContext`, performs its
     work, and persists its own results.
3. A stage may enrich the context for later stages (e.g. `cleanupStage` sets
   `ctx.cleanedTranscript`; `analyzeStage` sets `ctx.analysis`).
4. Register the stage in `ENTRY_STAGES` (core, failure is terminal for the entry) or in
   `POST_ENRICHMENT_STAGES` (best-effort, failure is logged and swallowed).
5. Stage lists are per lane. `processEntry` and `processPostEnrichment` read `entries.source`
   and run the take lists above for a take, and `IMPORT_ENTRY_STAGES` (analyze, detect-persons)
   and `IMPORT_POST_ENRICHMENT_STAGES` (embed) for an import (GOO-620, decision 017). The import
   lists are allowlists, never "the take list minus X": a new stage joins the import lane only
   by being added to its allowlist on purpose. A core import stage must also be an
   `ENTRY_STAGE_KEYS` member, because its name is written to the `entry_status` enum.
   A suggest-only import class (`journal_export`, GOO-785, decision 020) keeps the core import
   lane and swaps only the post-enrichment list, to `SUGGEST_ONLY_IMPORT_POST_ENRICHMENT_STAGES`
   (embed, suggest-parts); the class is read from `entry_imports.source_kind` by `getEntry`.
6. Never call `setJobStage` from inside a stage — the orchestrator owns progress reporting.

## Example

`worker/src/stages/types.ts` — the contract every stage implements:

```typescript
/** Shared state threaded through the pipeline stages for one entry. */
export interface StageContext {
  entryId: string;
  userId: string;
  transcript: string;
  cleanedTranscript: string | null;
  analysis?: AnalysisResult;
}

export interface Stage {
  /** Value written to pipeline_jobs.stage while this stage runs. */
  name: string;
  run(ctx: StageContext): Promise<void>;
}
```

`worker/src/stages/cleanup.ts` — a complete stage, start to finish:

```typescript
export const cleanupStage: Stage = {
  name: "cleaning",
  async run(ctx) {
    const cleaned = (
      await chat({
        model: config.models.cleanup,
        system: SYSTEM,
        user: ctx.transcript,
        temperature: 0.1,
        maxTokens: 4096,
      })
    ).trim();

    ctx.cleanedTranscript = cleaned.length > 0 ? cleaned : ctx.transcript;
    await updateEntry(ctx.entryId, { cleaned_transcript: ctx.cleanedTranscript });
  },
};
```

`worker/src/pipeline.ts` — the two registries that define ordering and failure semantics:

```typescript
// Core (synchronous) stages — run before the entry is marked enriched.
export const ENTRY_STAGES: Stage[] = [
  cleanupStage,
  analyzeStage,
  detectPersonsStage,
  mapRelationshipsStage,
];

// Post-enrichment stages — run off the post_enrichment queue, fire-and-forget,
// each non-fatal (a failure here does not fail the already-enriched entry).
// processPostEnrichment (pipeline.ts) does not run this array as a flat serial loop:
// the first SERIAL_HEAD_STAGES (2 — embedStage, summarizePersonsStage) run first and
// in order, the rest run concurrently at mapWithConcurrency(batch, 3, ...) EXCEPT
// suggestPromptsStage, which is pulled out and run alone as a serial tail after the
// batch finishes (it reads persons.summary and parts.summary, written by the head and
// by summarizePartsStage in the batch).
export const POST_ENRICHMENT_STAGES: Stage[] = [
  embedStage,
  summarizePersonsStage,
  forecastStage,
  summarizePartsStage,
  synthesizeMemoryStage,
  suggestPromptsStage,
  detectDuplicatesStage,
  detectPersonDuplicatesStage,
  detectRenameCandidatesStage,
];
```

`worker/src/pipeline.ts` — the orchestrator loop that publishes the stage name and scopes cost
attribution to it:

```typescript
    for (const stage of stages) {
      await setJobStage(entryId, stage.name);
      await updateEntry(entryId, { status: stage.name });
      await llmContext.run(
        { stage: stage.name, entryId: ctx.entryId, userId: ctx.userId },
        () => stage.run(ctx),
      );
    }
```

## Files Using This Pattern
- `worker/src/stages/types.ts` — declares the `Stage` and `StageContext` interfaces every stage
  module implements.
- `worker/src/pipeline.ts` — holds `ENTRY_STAGES` / `POST_ENRICHMENT_STAGES` and the import
  lane's `IMPORT_ENTRY_STAGES` / `IMPORT_POST_ENRICHMENT_STAGES`, picks the lane from
  `entries.source`, sets `pipeline_jobs.stage` per stage, and runs each stage inside `llmContext`.
- `worker/src/stages/cleanup.ts` — stage `"cleaning"`; writes `cleaned_transcript` and populates
  `ctx.cleanedTranscript` for downstream stages.
- `worker/src/stages/analyze.ts` — stage `"analyzing"`; produces the `AnalysisResult` placed on
  `ctx.analysis`.
- `worker/src/stages/detect-persons.ts` — stage `"detecting_persons"`.
- `worker/src/stages/summarize-persons.ts` — stage `"summarizing_persons"`, post-enrichment
  (moved out of `ENTRY_STAGES` in the 2026-08-13 perf audit — see the `POST_ENRICHMENT_STAGES`
  comment in `pipeline.ts` for why: up to 5 serial per-person `chat()` calls were delaying the
  completed push, and `ENTRY_STAGES` being terminal-on-failure meant one flaky call failed the
  whole entry after cleanup+analyze+detect were already paid for).
- `worker/src/stages/map-relationships.ts` — stage `"mapping"`.
- `worker/src/stages/forecast.ts` — stage `"forecasting"`, post-enrichment.
- `worker/src/stages/summarize-parts.ts` — stage `"summarizing_parts"`, post-enrichment.
- `worker/src/stages/synthesize-memory.ts` — stage `"synthesizing"`, post-enrichment.
- `worker/src/stages/embed.ts` — stage `"embedding"`, post-enrichment; writes the entry vector.
- `worker/src/stages/suggest-prompts.ts` — stage `"suggesting_prompts"`, post-enrichment.
- `worker/src/stages/detect-duplicates.ts` — stage `"detecting_duplicates"`, post-enrichment.
- `worker/src/stages/detect-person-duplicates.ts` — stage `"detecting_person_duplicates"`,
  post-enrichment.
- `worker/src/stages/detect-rename-candidates.ts` — stage `"detecting_rename_candidates"`,
  post-enrichment.

## Related
- [Decision: Queue Architecture](../../decisions/003-queue-architecture.md)
- [Feature: Entry Analysis](../../intent/feature-entry-analysis.md)
- [Feature: People and Relationships](../../intent/feature-people-and-relationships.md)
- [Feature: Guided Prompts](../../intent/feature-guided-prompts.md)
- [Feature: Forecast and Memory](../../intent/feature-forecast-and-memory.md)
- [Feature: Semantic Recall](../../intent/feature-semantic-recall.md)

## Status
- **Created**: 2026-07-28
- **Status**: Active
