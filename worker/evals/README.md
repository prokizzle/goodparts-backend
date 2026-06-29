# Analyze-stage model evals

Offline comparison of candidate models for the `analyze` stage — quality **and**
cost/tokens — so a model swap (e.g. DeepSeek V4 Pro vs Sonnet 4.6) is a measured
decision, not a vibe. Runs locally via [promptfoo](https://promptfoo.dev); no
journal data leaves your machine and nothing here is wired into the deployed
worker.

## Run

```bash
cd worker/evals
export OPENROUTER_API_KEY=...        # same key the worker uses
npx promptfoo@latest eval            # runs every entry × every provider
npx promptfoo@latest view            # side-by-side results + per-provider cost & tokens
```

## What it checks

Each synthetic entry is scored on three asserts (see `promptfooconfig.yaml`):

1. **is-json** — output parses as JSON.
2. **javascript / `assert-schema.js`** — the hard shape `parseAnalysis` depends on:
   title ≤ 45 chars, `mood.score` 1–10, `roleCategory ∈ {PROTECTOR,EXILE,FIREFIGHTER,MANAGER}`, etc.
3. **llm-rubric** — a judge model scores IFS fidelity + a *warm, non-clinical*
   tone (the thing benchmarks miss and the reason analyze is quality-critical).

promptfoo's results table shows pass-rate, latency, **tokens, and $ cost per
provider** side by side — that's the cost-vs-quality tradeoff for the swap.

## Editing

- **Models:** edit the `providers:` list.
- **Prompt:** `analyze.prompt.js` — **must stay in sync** with `worker/src/stages/analyze.ts`
  `SYSTEM` (they can't share a module: worker is Deno-style TS, promptfoo is Node).
- **Dataset:** `tests:` in the config. Entries are **synthetic on purpose** —
  never paste real user transcripts here.

## Note on cost data in production

This is the *offline* half. The deployed worker also records real per-call
token usage + cost to the `llm_calls` table (`observability.ts`), so production
cost is queryable directly:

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
