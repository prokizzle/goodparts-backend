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

---

# suggest-prompts anchoring eval

A second, separate config (`suggest-prompts.eval.yaml`) answering a different question
from the analyze comparison above: not *which model is cheapest* but **does the prompt
reliably produce anchored questions**.

## Run

```bash
cd worker/evals
export OPENROUTER_API_KEY=...
npx promptfoo@latest eval -c suggest-prompts.eval.yaml
npx promptfoo@latest view
```

## The regression it pins

On 2026-07-25 the stage emitted, for a part with a 214-char description and a 294-char
summary:

> "What does that feeling want you to know about it?"

Server prompts render **alone** on the record card: the client maps them to text only and
drops `target_id`, so no part name appears beside the question and "that feeling" points
at nothing the user can see. (That rendering lives in the separate **goodparts** client
repo — `src/components/journal/promptGenerator.ts` — not here; it is named for
traceability, not as a path to open in this repo.) The cause was not a thin record and
not a missing part name (the system prompt
forbids naming the part **on purpose**: the names are machine labels like
`the_flawed_one`, and telling someone "what does the flawed one want" would be
presumptuous and clinically cold). It was that the *prohibition* was stated forcefully
while the *evocation requirement* was stated weakly — and the cheapest way to satisfy a
strong prohibition is to say nothing.

## What it checks

1. **is-json**
2. **javascript / `assert-anchored.js`** — mechanical only: `ref` matches
   `/^[pm]\d+$/` (a bad ref is silently dropped by `resolveSuggestions`), single
   sentence, and an exact-match scan for the placeholder phrases actually seen failing.
   Word count is **not** asserted — see below.
3. **llm-rubric** — the judgement calls: could a reader seeing this question *completely
   alone* tell which experience of theirs is being asked about, and is it brief?

Note `assert-anchored.js`'s placeholder list is deliberately short and exact. A broader
demonstrative+generic-noun regex was rejected: the app's own good history includes *"What
would you want to say to the part of you that's hardest on yourself?"*, which such a rule
flags as a false positive. That is also why the check lives here and **not** in the
worker — silently dropping good prompts in production would be worse than the bug.

**Why word count is not asserted.** The SYSTEM prompt asks for "at most 12 words", but
that budget is aspirational rather than observed. Measured against real production
output, prompts we consider *good* exceed it — *"If that critical voice had a tone, what
would it sound like today?"* is 13 words, *"What would you want to say to the part of you
that's hardest on yourself?"* is 15. A hard assert would fail exactly the output this
eval exists to protect, so brevity is left to the rubric. Worth revisiting the 12-word
figure in the prompt itself, since nothing currently meets it.
