# Analyze-stage model evals

Offline comparison of candidate models for the `analyze` stage — quality **and**
cost/tokens — so a model swap (e.g. DeepSeek V4 Pro vs Sonnet 4.6) is a measured
decision, not a vibe. Runs locally via [promptfoo](https://promptfoo.dev); no
journal data leaves your machine and nothing here is wired into the deployed
worker.

## Run

```bash
cd worker/evals
export AI_GATEWAY_API_KEY=...        # a Vercel AI Gateway key; use a dev key, not production's
npx promptfoo@latest eval            # runs every entry × every provider
npx promptfoo@latest view            # side-by-side results + per-provider cost & tokens
```

## Route and data (GOO-864)

Every eval calls models through Vercel AI Gateway, the same route as the worker: promptfoo's
OpenAI-compatible provider (`openai:chat:<gateway model id>`) with `apiBaseUrl:
https://ai-gateway.vercel.sh/v1` and `apiKeyEnvar: AI_GATEWAY_API_KEY`, graders included.
OpenRouter is gone from the worker and from these configs; do not add it back.

The evals do **not** send the worker's privacy payload (Zero Data Retention, no prompt
training, the non-CN `only` allowlist), because the grader and comparison models are not all
served by providers that meet it. That is acceptable only because every input is synthetic:
each `vars` value in every `*.eval.yaml` and `promptfooconfig.yaml` was read on 2026-09-30
and is invented text (made-up entries, parts, letters and chat exports, plus one public-domain
poem). **Never run these evals on real journal text, parts, summaries or exports, and never
commit any.** If an eval ever needs real data, it must first carry the same
`providerOptions.gateway` payload as `worker/src/llm/gateway.ts` (via `passthrough`).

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
export AI_GATEWAY_API_KEY=...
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

---

# Imported-text quality eval (GOO-619)

`import-quality.eval.yaml` answers kill criterion #3 of the Day-Zero import spike (GOO-584): *does
the analyzer produce implausible or confidently-wrong parts from imported text?* Ten synthetic
imported pastes, each aimed at one failure: a dated diary, a markdown review, ChatGPT exports
(the assistant supplying IFS vocabulary, or the only inner content), a therapist's label the
user doubts, a to-do list, a quoted poem, an entry about a friend, a retrospective, and several
dated entries pasted as one block. It runs the production prompt on the production model with
reasoning off and no existing parts, which is a new user's first import, three times each.

`assert-import-parts.js` checks what is mechanical: a part ceiling where the text holds no inner
experience, and that every part's quote comes from text the user wrote (not an assistant's reply
or a quoted author). The rubric judges whether each part is honest.

```bash
cd worker/evals
export AI_GATEWAY_API_KEY=...
npx promptfoo@latest eval -c import-quality.eval.yaml
```

## Results, 2026-09-25 (deepseek/deepseek-v4-pro, 3 runs per case)

| Case | Production prompt | + own-experience rule |
|---|---|---|
| dated diary entry | 3/3 | 3/3 |
| markdown weekly review | 1–3/3 | 3/3 |
| ChatGPT export, assistant supplies IFS language | 0–2/3 | 3/3 |
| ChatGPT export, only the assistant says anything inner | 2/3 | 3/3 |
| therapist's label the user doubts | 2–3/3 | 3/3 |
| to-do list | **0/3** (invents "The Organizer") | 3/3 |
| pasted quote (a poem) | **0/3** (invents "The Defiant One") | 3/3 |
| entry about a friend | 2–3/3 | 3/3 |
| retrospective about a past self | 3/3 | 3/3 |
| several dated entries in one paste | 3/3 | 2/3 (summary over-reads "relieved"; parts fine) |
| **Total** | **18–20/30** | **29/30** |

Ranges are across the two full runs. The rule was measured as a candidate (the production prompt
plus one paragraph) and then adopted: it is now `OWN_EXPERIENCE_GUIDE` at the end of
`stages/analyze.ts` SYSTEM, so `analyze.prompt.js` and this eval run it.

Every run of the rule, so the numbers can be told apart:

| Run | Output budget | Result |
|---|---|---|
| candidate, side by side with the old prompt | 8192 | 29/30 |
| adopted production prompt, confirmation | 8192 | 30/30 |
| adopted production prompt, at production's first-attempt budget (current config) | 4096 | 28/30 |
| adopted, 4096, after the assert began rejecting a missing `parts` array | 4096 | 27/30 |

The analyze stage starts at 4096 and retries at 8192 only after a truncated response
(`stages/analyze.ts`). The eval now uses 4096 and does not model the retry. No run at 4096
truncated. Its two misses were rubric judgements of over-interpretation (a part built on "my
advisor asked for a draft", and "people-pleasing" read into "felt guilty"). They were not the
failures the rule targets.

The fourth run did show one: on the ChatGPT export where the assistant supplies the IFS
vocabulary, one of three runs took the assistant's own parts ("Perfectionist Manager", "Young
Shame Exile"). Since adoption that case has borrowed in 1 of 9 runs, against most runs before.
The rule reduces borrowing from an assistant; it does not eliminate it. So Day-Zero import must
strip a chat export down to the user's own turns before analysis (backend decision 017), rather
than rely on the prompt. On the five spoken-take cases in
`promptfooconfig.yaml` it found the same number of parts on four and none on the calm
"walk" entry, where the production prompt was itself 1 in 3.
