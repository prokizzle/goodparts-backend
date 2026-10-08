# Decision: Per-Call LLM Telemetry via AsyncLocalStorage

## Context

Every enrichment stage in the worker issues an LLM call, and each of those calls costs
real money. Thirteen stage modules call `chat()` and one calls `embed()`, all through
`worker/src/llm.ts`. Without per-call accounting there is no way to answer the
questions that actually matter operationally — which stage is expensive, whether a
model swap paid off, which upstream provider OpenRouter routed a call to, and how
long calls take.

The awkward part is attribution. The cost of a call is only meaningful when tagged with
the stage, entry and user it served, but `chat()` is a generic transport function
called from a dozen unrelated modules. Threading a context object through every stage's
signature would put a bookkeeping parameter into code that has nothing to do with
bookkeeping — and would be silently forgotten the first time someone added a stage.

There is a second constraint: telemetry is not the product. A journaling entry must not
fail to be analysed because a metrics insert failed.

## Decision

Every LLM call writes one row to `public.llm_calls` recording stage, model, provider,
entry, user, token counts, USD cost and latency. The stage/entry/user attribution comes
from an `AsyncLocalStorage` context that the pipeline runner establishes around each
stage, so call sites never pass it.

The context and the writer live in `worker/src/observability.ts`:

```ts
/** Ambient context for an LLM call, set by the pipeline runner around each stage
 * so chat() can attribute token usage + cost without every call site threading it. */
export interface LlmCallContext {
  stage: string;
  entryId?: string;
  userId?: string;
}

export const llmContext = new AsyncLocalStorage<LlmCallContext>();
```

Row construction is a pure function, so the shape is testable in isolation:

```ts
/** Build the llm_calls row from a chat result + the ambient stage context. Pure. */
export function buildLlmCallRow(
  model: string,
  latencyMs: number,
  usage: LlmUsage | undefined,
  provider: string | undefined,
  ctx: LlmCallContext | undefined,
): LlmCallRow {
  return {
    stage: ctx?.stage ?? "unknown",
    model,
    provider: provider ?? null,
    entry_id: ctx?.entryId ?? null,
    user_id: ctx?.userId ?? null,
```

and the write is explicitly best-effort:

```ts
/** Insert one telemetry row. Best-effort: observability must never break the
 * pipeline, so any failure (missing table, DB blip) is logged and swallowed. */
export async function recordLlmCall(row: LlmCallRow): Promise<void> {
  try {
    await sql`
      insert into public.llm_calls
        (stage, model, provider, entry_id, user_id, prompt_tokens, completion_tokens, total_tokens, cost_usd, latency_ms)
      values
        (${row.stage}, ${row.model}, ${row.provider}, ${row.entry_id}, ${row.user_id},
         ${row.prompt_tokens}, ${row.completion_tokens}, ${row.total_tokens}, ${row.cost_usd}, ${row.latency_ms})
    `;
  } catch (e) {
    console.warn(
      `recordLlmCall failed (non-fatal) stage=${row.stage} model=${row.model} entry=${row.entry_id ?? "-"}`,
      e,
    );
  }
}
```

The runner in `worker/src/pipeline.ts` wraps each stage in the context — once for the
core entry stages:

```ts
      await llmContext.run(
        { stage: stage.name, entryId: ctx.entryId, userId: ctx.userId },
        () => stage.run(ctx),
      );
```

and again in `processPostEnrichment` for the best-effort stages.

`worker/src/llm.ts` reads the ambient store and fires the write without awaiting it:

```ts
    // Record telemetry BEFORE the truncation/empty checks below: those cost real
    // tokens too, and skipping the llm_calls row for exactly the failure modes we
    // want to trend (usage/cost/provider + stage) would hide them. Best-effort,
    // fire-and-forget — built synchronously to capture the ambient stage, never
    // awaited, and recordLlmCall swallows its own errors.
    void recordLlmCall(
      buildLlmCallRow(opts.model, Date.now() - startedAt, data.usage, provider, llmContext.getStore()),
    );
```

Token counts and actual USD cost are available because the request asks for them —
`usage: { include: true }` in the same file, annotated `// Ask OpenRouter to return
token counts + actual USD cost in the response.`

The prompt-seeding path is the one case with no entry to attribute to, and it is
handled deliberately rather than by accident. `worker/src/worker.ts`:

```ts
        // entryId is intentionally absent — seeding is user-level, so llm_calls
        // rows carry a null entry_id (buildLlmCallRow handles the missing field).
        // Stage name is "seeding_prompts" (not the queue name) so cost telemetry
        // is attributed to the stage, matching the other pipeline stages.
        await llmContext.run({ stage: "seeding_prompts", userId: m.userId }, () =>
          processSeed(m.userId, m.firstPart, m.focus),
        );
```

The table is created by `supabase/migrations/20260629000001_llm_calls.sql`:

```sql
-- LLM telemetry: one row per chat() call, written best-effort by the worker so we
-- can track token usage + actual cost per stage / model / provider over time and
-- compare models (e.g. DeepSeek V4 vs the prior Sonnet/Gemini config).
create table public.llm_calls (
  id                uuid primary key default gen_random_uuid(),
  created_at        timestamptz not null default now(),
  stage             text not null,          -- pipeline stage: 'analyze', 'cleanup', ...
  model             text not null,          -- requested model slug
  provider          text,                   -- upstream provider OpenRouter routed to
  entry_id          uuid,                   -- soft ref; the entry this call served (nullable)
  user_id           uuid,                   -- soft ref; nullable
  prompt_tokens     integer,
  completion_tokens integer,
  total_tokens      integer,
  cost_usd          numeric(12, 6),         -- OpenRouter-reported actual cost
  latency_ms        integer not null
);
```

with access locked to the worker and indexes matching the intended queries:

```sql
-- Worker-only telemetry. RLS on with NO policies => only the service role (which
-- bypasses RLS) can read/write; clients can never see another user's usage.
alter table public.llm_calls enable row level security;

create index llm_calls_created_idx on public.llm_calls (created_at desc);
create index llm_calls_stage_model_idx on public.llm_calls (stage, model, created_at desc);
```

`worker/evals/README.md` records the query this data exists to serve:

```sql
select stage, model,
       count(*)                as calls,
       sum(total_tokens)       as tokens,
       round(sum(cost_usd), 4) as usd
from public.llm_calls
where created_at > now() - interval '7 days'
group by stage, model
order by usd desc;
```

## Rationale

Ambient attribution is chosen for the reason stated on `LlmCallContext`: it lets
`chat()` "attribute token usage + cost without every call site threading it." Because
the pipeline runner is the only place stages are invoked, wrapping the runner covers
every present and future stage automatically — a new stage module gets correct
attribution without its author doing anything.

Best-effort writes are justified in one sentence on `recordLlmCall`: "observability
must never break the pipeline, so any failure (missing table, DB blip) is logged and
swallowed." The call is also fire-and-forget (`void`, never awaited) so a slow
telemetry insert cannot add latency to a user-visible enrichment. The failure is
logged, not discarded silently — the `console.warn` names the stage, model and entry.

The write is placed *before* the truncation and empty-content checks on purpose, and
`llm.ts` explains why: those failure modes "cost real tokens too, and skipping the
llm_calls row for exactly the failure modes we want to trend (usage/cost/provider +
stage) would hide them." Telemetry that only records successes would systematically
understate the cost of the calls that go wrong.

The seed-prompts case shows the same principle applied to the edge: rather than letting
a user-level job fall through as `stage: "unknown"` with no context, the drain loop
sets an explicit `"seeding_prompts"` stage and simply omits `entryId`, "so cost
telemetry is attributed to the stage, matching the other pipeline stages."

Finally, the purpose of the whole table is written into the migration: to "track token
usage + actual cost per stage / model / provider over time and compare models (e.g.
DeepSeek V4 vs the prior Sonnet/Gemini config)" — that is, to make model and prompt
changes measurable rather than anecdotal, which is the production counterpart to the
offline promptfoo comparison described in `worker/evals/README.md` ("This is the
*offline* half").

RLS is enabled with no policies so the data is reachable only by the service role,
keeping per-user usage invisible to clients.

## Alternatives Considered

Alternatives not documented in the existing codebase.

## Outcomes
- **2026-10-07 (GOO-861):** `llm_calls.origin` records which job made each call: the queue
  (`entry_pipeline`, `post_enrichment`, `seed_prompts`), `admin:<route>` or `script:<name>` for
  jobs run with `runAsJob`, `edge:transcribe` for synchronous AssemblyAI transcription, and
  `unattributed` for a worker call outside any job. Null means the row predates the column (or
  came from an edge function that does not set it yet). The 34 unexplained `stage = 'unknown'`
  calls of 2026-08-07 could not have been told apart without it; embed calls were already
  recorded since GOO-888.
  The transcribe row goes through `record_transcribe_egress`, fenced like the worker's own
  llm_calls write (`entry-alive-fence.ts`): under `lock_account_for_write`, only while the auth
  user exists and `profiles.goodparts_data_deleted_at` is null or strictly before the request's
  start (a stamp at or after `p_started_at` refuses the row).
- **2026-10-07 (GOO-974):** recall-answer, suggest-part-names and embed-query write their rows
  through `record_edge_llm_call` with origin `edge:recall-answer`, `edge:suggest-part-names` or
  `edge:embed-query`, under the same fence as transcribe. The RPC refuses any other origin and a
  null one, so after these functions are redeployed a null origin means a row that predates the
  column, or one written by a function still on its old deployment.
- **2026-10-07 (GOO-998):** `delete_app_data('goodparts')` stamps `goodparts_data_deleted_at` with
  `clock_timestamp()` as its last statement, not `now()` (its transaction's start), so a request
  that started while the delete ran is refused. What remains is the gap between the stamp and the
  commit, and skew between the edge clock (`p_started_at`) and the database's.

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Usage and Cost Observability](../intent/feature-usage-cost-observability.md)
- [Decision: Vercel AI Gateway Routing with Per-Stage Models](005-llm-provider-routing.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
- **Historical**: its OpenRouter mentions describe the provider before GOO-415 (2026-08-10). Vercel AI Gateway is the only LLM route since GOO-864 (2026-09-30); see decision 005's amendment.
