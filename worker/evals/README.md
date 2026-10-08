# Analyze-stage model evals

Offline comparison of candidate models for the `analyze` stage — quality **and**
cost/tokens — so a model swap (e.g. DeepSeek V4 Pro vs Sonnet 4.6) is a measured
decision, not a vibe. Runs locally via [promptfoo](https://promptfoo.dev); no
journal data leaves your machine and nothing here is wired into the deployed
worker.

The system-view edge precision eval is separate from promptfoo: see
[`system-view-relationships/README.md`](system-view-relationships/README.md) (GOO-951) for its
synthetic fixture, three-repeat Bedrock run and show/hide bars.

The Jev same-person calibration harness is separate too, and offline: see
[`jev-calibration/README.md`](jev-calibration/README.md) (GOO-972). It makes no vendor call.

## Run

```bash
cd worker/evals
export PATH="$(mise where node@24.13)/bin:$PATH"
export AWS_PROFILE=bedrock                  # account 063331380238, us-east-1, data retention mode "none"
npx promptfoo@latest eval -c promptfooconfig.yaml -o results.json
node providers/cost-report.mjs results.json # pass rate, tokens and USD per provider
npx promptfoo@latest view                   # side-by-side results + per-provider cost & tokens
```

## Route and data (GOO-864, GOO-887)

Every eval provider, the llm-rubric judge included, runs on AWS Bedrock in us-east-1, the
worker's own route; see "Bedrock candidates (GOO-871)" below. The Vercel AI Gateway baseline
(DeepSeek V4 Pro/Flash and Sonnet 4.6 over the gateway's OpenAI-compatible API) that used to run beside
the candidates was removed on 2026-10-01 with the worker's gateway route (GOO-887): no eval
calls the gateway, and `backend/scripts/provider-disclosure.test.mjs` fails if one does again.
OpenRouter is gone too; do not add either back.

Every input is synthetic: each `vars` value in every `*.eval.yaml` and `promptfooconfig.yaml`
was read on 2026-09-30 and is invented text (made-up entries, parts, letters and chat exports,
plus one public-domain poem). **Never run these evals on real journal text, parts, summaries or
exports, and never commit any.**

## Bedrock candidates (GOO-871)

Every config runs nine AWS Bedrock models, to find the cheapest Bedrock model that holds each
stage's quality. The locked production lineup (DeepSeek V3.2, Qwen3 Next 80B A3B, GLM-5) is
among them. The historical results below compare them with the retired gateway baseline.

`--filter-providers` takes any regex over provider ids and labels, for example
`--filter-providers 'glm|deepseek'`. `--filter-first-n 1 --repeat 1` makes a one-case smoke run.

**Where things live** (`providers/`):

- `bedrock-candidates.yaml` is the one candidate list. Each config includes it with
  `- file://providers/bedrock-candidates.yaml`, so adding or dropping a model is one edit.
- Sampling comes from each config's top-level `env:` block (`AWS_BEDROCK_TEMPERATURE`,
  `AWS_BEDROCK_MAX_TOKENS`). promptfoo's Bedrock Converse provider reads these as defaults, so the
  same list runs at each stage's own settings. They mirror the worker: analyze 0.4 / 4096
  (`promptfooconfig`, `import-quality`, `role-category`, `propagation`), reflect-entry 0.5 / 1024,
  suggest-prompts 0.5 / 800, cleaning 0.1 / 4096, summaries 0.4 / 256, synthesize 0.3 / 2500. A smoke run with the budget set to 16 returned exactly 16 output
  tokens, so the value does reach the request.
- `judge.yaml` is the fixed llm-rubric judge for every config: **Claude Sonnet 4.6 on Bedrock**
  (`us.anthropic.claude-sonnet-4-6`, temperature 0, 2048 tokens). It is the same model that
  graded over the gateway before, moved to Bedrock because no gateway key was available locally.
  The GOO-871 survey did not find Sonnet 4.6 on the abuse-detection storage list. It is never a
  candidate.
- `bedrock-output.js` reduces a candidate's reply to what the worker's `extractJsonObject`
  (`llm/shared.ts`) would parse: a ```` ```json ```` fence body or the first balanced object.
  The worker sends no `response_format`, so production accepts a fenced answer; `is-json` should
  too. (The retired gateway baseline sent `response_format: json_object`.)
- `cost-report.mjs` prices each candidate from the `$in/$out` in its label. promptfoo's own Bedrock
  cost column is wrong for several of these IDs: it priced Mistral Large 3 about 8x too high and
  DeepSeek V3.2 and Ministral 3 at zero.

**Candidates** (USD per 1M tokens, us-east-1, AWS Price List API, 2026-09-30):

| Model id | Tier | In | Out | Reasoning |
|---|---|---|---|---|
| `deepseek.v3.2` | pro | 0.62 | 1.85 | off by default |
| `zai.glm-4.7` | pro | 0.60 | 2.20 | off by default |
| `mistral.mistral-large-3-675b-instruct` | pro | 0.50 | 1.50 | instruct model |
| `zai.glm-5` | pro | 1.00 | 3.20 | off by default (a smoke call returned no reasoning content) |
| `us.anthropic.claude-haiku-4-5-20251001-v1:0` | pro (quality reference) | 1.10 | 5.50 | `thinking` omitted |
| `qwen.qwen3-next-80b-a3b` | flash | 0.14 | 1.20 | instruct variant |
| `zai.glm-4.7-flash` | flash | 0.07 | 0.40 | off by default |
| `mistral.ministral-3-14b-instruct` | flash | 0.20 | 0.20 | instruct model |
| `openai.gpt-oss-120b-1:0` | both | 0.15 | 0.60 | cannot be turned off: `reasoning_effort: low`, reasoning left out of the output |

gpt-oss reasoning tokens count against the stage's max tokens and are billed as output.
Cheaper siblings ready to add to the same file: `qwen.qwen3-32b-v1:0` ($0.15/$0.60) and
`openai.gpt-oss-20b-1:0` ($0.07/$0.30). `zai.glm-5` joined the list after the first eight.

**Left out, and why.** DeepSeek V4 is not in the account's Bedrock catalog, and Custom Model
Import does not support its architecture. GPT-5.x/6 and Claude Fable 5/5.1 are on the
abuse-detection storage list. Sonnet/Opus 4.6+ cost far more than the target. Kimi K3, MiniMax M2.x
and DeepSeek R1 always reason. Llama 4 and Nova Micro cap output below 16K. Nova 2 Lite,
Nemotron, Gemma, Kimi K2.5 and the vision/code specialists either cost more for the same tier or
do not fit this work.

**Data.** Only the synthetic inputs in these configs go to Bedrock, under the same rule as the
gateway above: never real journal text.

**Smoke run, 2026-09-30** (`--filter-first-n 1`, Bedrock only, no gateway key so no live
baseline). On the first analyze case (`promptfooconfig.yaml`), all 8 candidates passed is-json,
the schema check and the rubric. On the first reflect-entry case (`--repeat 1`), 6 of 8 passed.
The rubric failed `glm-4.7-flash` and `ministral-3-14b`; Ministral invented a part the entry did
not name. One case per model decides nothing. It shows only that each model runs, parses and gets
graded. Run the full configs before choosing.

## Recall threshold (GOO-874)

`recall-threshold/` is not a promptfoo config. It is a Node script that embeds its synthetic
fixture on Titan V2 and sweeps `readRecallEvidence`'s similarity floor. It set
`RECALL_TITAN_MAX_DISTANCE`. `recall-threshold/README.md` has the method and the numbers. Its
data rule is this file's: synthetic text only.

## Similarity thresholds (GOO-880)

`titan-similarity-thresholds/` is the same kind of Node script. It embeds a synthetic set of
parts, people and the archetype corpus on Titan V2 and derives the 1024 archetype floor, the
duplicate blend's weights and the two duplicate gates. It set `ARCHETYPE_TITAN_SIMILARITY_FLOOR`
and the `BEDROCK_WIDTH` rows of `BLEND_WEIGHTS_BY_WIDTH`, `PART_DUPLICATE_GATE_BY_WIDTH` and
`PERSON_DUPLICATE_GATE_BY_WIDTH`. Its `README.md` has the method and the numbers. Same data
rule: synthetic text only.

## Part duplicates across roles (GOO-940)

`part-duplicate-roles/` is a Node script too. It asks the production analyze model, with
detect-duplicates' own prompt, whether synthetic part pairs are the same part. It compares the
results before and after `mayBeMergeSuggested`, the same-role and no-crisis rule of decision 025.
Its `README.md` has the method and the before and after rates. Same data rule: synthetic text only.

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
export AWS_PROFILE=bedrock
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
export AWS_PROFILE=bedrock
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

---

# Cleaning, summaries and synthesize evals (GOO-871)

Three production stages the six configs above did not cover, each compared on the gateway
baseline (DeepSeek V4 Pro and Flash; the production model is labelled) and the nine Bedrock
candidates, graded by the Bedrock judge:

| Config | Stage (worker file) | Production model, sampling | Cases |
|---|---|---|---|
| `cleaning.eval.yaml` | cleaning (`stages/cleanup.ts`) | V4 Flash, 0.1 / 4096, plain text | 7 |
| `summaries.eval.yaml` | summarizing_parts + summarizing_persons (`summarize-parts.ts`, `summarize-persons.ts`) | V4 Pro, 0.4 / 256, JSON | 8 |
| `synthesize.eval.yaml` | synthesizing (`synthesize-memory.ts`) | V4 Pro, 0.3 / 2500, JSON | 6 |

```bash
cd worker/evals
AWS_PROFILE=bedrock npx promptfoo@latest eval -c cleaning.eval.yaml -o results.json
node providers/cost-report.mjs results.json
```

**Prompts are production's.** `cleaning.prompt.js`, `summaries.prompt.js` and
`synthesize.prompt.js` copy each stage's SYSTEM and user-turn builder, and
`worker/src/__tests__/stage-eval-prompt-sync.test.ts` fails if a copy drifts (as
`analyze-prompt-sync` does for analyze). The stages export their SYSTEM for that test. The evals
run without the parts and persons rosters, which is a user with no name corrections.

**What each checks.** Deterministic asserts (`assert-cleaning.js`, `assert-summary.js`,
`assert-synthesis.js`, shared helpers in `assert-common.js`) cover what is mechanical; the rubric
judges the rest.

- *Cleaning*: no markdown, preamble or commentary; no capitalised name the transcript lacks; word
  count 0.6-1.15x the input's (summarising or truncation below, additions above); each case's
  `must_keep` phrases survive (including homophone fixes, such as "end of the week" for "weak");
  first person kept. The cases: fillers and false starts, repeated words, homophone errors, a grief
  passage that must not be softened, a dictated list that must not become markdown, already-clean
  text, and a 2,350-word take (`fixtures/cleaning-long-transcript.txt`) whose last line must survive
  the 4096-token budget. **Filler removal is reported, not required**: the production prompt says
  "Do NOT ... remove anything the speaker said", so `namedScores.fillers_kept` (the share of
  "um"/"uh" left) compares models without failing one that follows its instructions.
- *Summaries*: parsed as `parsePartSummary` / `parsePersonSummary` parse it (an empty summary
  means production writes nothing); 1-4 sentences and at most 600 characters; addressed to "you";
  no third-person register, diagnostic terms, or names absent from the prompt. Four parts (a rich
  manager, a thin exile, a note with no quotes, quotes naming one person) and four subjects (a
  person, a pet, a place, a recurring situation). 256 tokens is tight: a model that reasons or pads
  truncates.
- *Synthesize*: parsed with the worker's `extractJsonObject` (first balanced object, not the
  analyze-only `extract-json.js`); a summary under ~230 words; 0-4 insights (a case raises the
  floor with `minInsights`) with a title of at most 6 words; every `sourceEntries`, `sourceParts`
  and inline "entry N" within the numbered range the prompt listed; every insight passing the
  stage's evidence gate on the fixture dates (GOO-1005: `insight-gate.js`, the stage's
  `insight-gate.ts` held equal by `stage-eval-prompt-sync.test.ts`); in crisis mode no insights,
  empty pattern arrays, and 988 or findahelpline.com. A second rubric, weighted double, grades
  whether each citation supports its claim, against padding to reach the count. Cases: an early
  journey, a rich history with prior memory, dated echoes numbered after the recent entries, crisis
  mode, no parts (any part citation is invented), entries that tempt a diagnosis, a one-day burst
  (expects no insights) and a two-week spread (expects at least one). The assert itself is covered
  offline by `eval-assert-synthesis.test.ts`.

**Smoke run, 2026-09-30** (first case of each, glm-5, Haiku 4.5 and the production model on the
gateway): all three configs ran, parsed and graded. The cleaning case passed on all three. The
production model's part summary failed the rubric for "sometimes exhausting", which no quote says;
Haiku's synthesis returned one insight where 2-4 are asked. glm-5 passed all three, and wrote
2,869 tokens on the long cleaning take without truncating. One case per model decides nothing.

---

# Part identity eval (GOO-928)

`part-identity.eval.yaml` asks whether analyze keeps a part the user names in their own words
apart from an existing part with a different name, without splitting a part the entry plainly
means. It seeds an EXISTING PARTS roster through `vars.existing`, which `analyze.prompt.js` turns
into the same block `buildAnalyzeUser` writes (pinned by `analyze-prompt-sync.test.ts`), and runs
the production model only.

`assert-part-identity.js` grades the name the worker would store, not the raw `name`: it ports
`labelOverridesRosterName`, so an answer that keeps the roster name but reports the user's
`userLabel` passes, as production would split it. Four cases are guards against over-correction:
"the editor" and "my inner editor" must stay The Vigilant Editor, "my inner critic" must stay
The Critic, and scrolling must stay The Scroller.

```bash
cd backend/worker/evals
AWS_PROFILE=bedrock npx promptfoo@latest eval -c part-identity.eval.yaml --repeat 4
```

2026-10-02, deepseek.v3.2: the pre-fix prompt folded the inner-critic case into The Vigilant
Editor in 4 of 9 runs; the fixed prompt passed all 5 cases in 4 of 4 runs.

After review, three cases were added: a perfectionist beside a roster Performer (a shared prefix
is not a shared name), and "my inner critic" and "my inner editor" as guards that a label which
only qualifies a roster name still reuses it. 2026-10-02, deepseek.v3.2: 16 of 16 (8 cases x 2).

---

# Part-suggestion and person identity evals (GOO-931)

The GOO-928 question asked of the two other prompts that seeded a roster with "reuse the EXACT
name": the journal-import part suggester (`part-suggestions/prompt.ts`) and detect-persons
(`stages/detect-persons.ts`). Same shape as the part-identity eval: production prompt, production
model (deepseek.v3.2), the stage's own temperature and budget, synthetic entries only.

- `suggest-parts-identity.eval.yaml` (prompt `suggest-parts.prompt.js`, assertion
  `assert-suggest-identity.js`): three voices the user names themselves beside a roster part
  with a different name and a similar role, and three guards (a repeat by a description only,
  "that critical voice"; a repeat by a name that is part of the roster name; an unnamed repeat).
- `person-identity.eval.yaml` (prompt `detect-persons.prompt.js`, assertion
  `assert-person-identity.js`): eight subjects that are not a known one (three with a different
  proper name: a skip-level manager, a second sister, the neighbours' puppy; five sharing a
  relationship word with a known subject: a new boss after a job change, a father-in-law, a
  stepmom, a new therapist, a second grandmother) and nine guards. Four guards check reuse
  ("Grandma", "my therapist", a possessive "my mom's", a known pet's short form returned exactly as
  listed). Five check over-correction, the voice journal's risk: a nickname ("Kat" for
  Katherine), two unaliased transcription variants ("Sara" for Sarah, "Aiden" for Aidan), and an
  unnamed "my boss" or "my partner" beside a named one. A separate regression case verifies that
  named IFS parts in the detected-parts roster are not emitted as directory subjects, and a second
  that a part-named row in KNOWN SUBJECTS is not reused for the part (the GOO-976 feedback loop).
  Two more measure the other side of that guard: a real coworker or sister who shares a part's name
  must come back with an explicit relationship at relationshipConfidence >= 0.8, the bar below which
  production drops the subject (`expectExemptPerson`). All pass DETECTED PARTS joined with ", " as
  production does.

No case copies one of the prompts' own examples, so the rates measure the rule, not recall of the
examples. An earlier case set had four that did, and they were replaced on review.
Rosters are one `"a; b"` string, because promptfoo expands an array var into one test per item.

`roster-reuse-wording.test.ts` pins both prompt files to production, user turn included, and builds
one synthetic regression fixture per stage through the production message builders. Those
fixtures, like the wording tests, fail when the prompt is reverted (12 of 15 tests fail on a
revert). Its pass-through tests (no code after the model folds a split back) pass with or without
the change. **The behavioural regression test is these live evals, not the unit test.**

```bash
cd backend/worker/evals
AWS_PROFILE=bedrock npx promptfoo@latest eval -c suggest-parts-identity.eval.yaml --repeat 4
AWS_PROFILE=bedrock npx promptfoo@latest eval -c person-identity.eval.yaml --repeat 16
```

2026-10-02, deepseek.v3.2, old and new prompts at equal n:

| Eval | Old prompt | New prompt |
|---|---|---|
| part suggestions (6 cases x 4) | 15/24: critic 0/4, people pleaser 0/4, planner 3/4 kept apart; guards 12/12 | 23/24: critic 3/4; guards 12/12 |
| persons (17 cases x 16) | 211/272 | 259/272 |
| - relationship-shared subjects (5) | 35/80: stepmom 0/16, father-in-law 0/16, new boss 4/16, new therapist 15/16 | 74/80: new boss 12/16, new therapist 15/16, stepmom 15/16 |
| - differently named subjects (3) | 48/48 | 48/48 |
| - guards (9) | 128/144: a pet's short form 0/16 (returned "Rex", not "our dog Rex") | 137/144: "Sara" for a known Sarah 9/16 |

Every person fold was a subject sharing a relationship word with a known one. Two different
proper names never folded, under either prompt. The "new boss" case has no name, and an omitted
subject passes it; the assertion's reason says "omitted" or "kept apart".

**Sara/Sarah is the cost, measured and kept on purpose.** The new wording keeps "Sara" apart from
a known "Sarah" in 7 of 16 runs; the old one never did, and "Aiden" for Aidan and "Kat" for
Katherine hold at 16/16. Three other placements of a spelling rule were measured
on the same cases at 8 or 16 runs, and each one let the folds back in:

| Spelling rule placed in | "Sara" reused | new boss kept apart | stepmom kept apart |
|---|---|---|---|
| none (shipped) | 9/16 | 12/16 | 15/16 |
| the reuse list ("a short form, nickname or spelling of it") | 7/8 | 4/8 | 5/8 |
| the keep-separate rule ("not merely a different spelling") | 2/8, 4/8 | 8/8, 3/8 | 7/8, 7/8 |
| the exactly-as-listed sentence (a transcription respelling is a reuse) | 14/16 | 3/16 | 10/16 |

A split costs one merge: `detect-person-duplicates` offers it, and `merge_persons` keeps the
secondary name as an alias, so `reconcile_person` matches the next "Sara" through the alias. A fold
has no undo. The prompt therefore leans toward a new subject.

**No code guard against a fold on either stage**, unlike analyze's `labelOverridesRosterName`.
(detect-persons does drop a subject named after one of the user's current parts or this entry's
analysed parts before `reconcile_person`, and leaves part-named persons out of KNOWN SUBJECTS,
GOO-976, except a person the user confirmed (`relationship_set_by = 'user'`). That guards parts,
not folds.)

- Part suggestions write nothing to the user's parts until the user confirms each one; the
  suggestion row records the part it would fold into (`existing_part_id`), so a fold is a
  question the user answers, not a write.
- detect-persons writes straight to `persons` through `reconcile_person`, so a fold is silent. A
  name-comparison guard could only act when both sides carry a proper name, and that case never
  folded (0 of 48 runs, either prompt). The folds left are relationship-only ("stepmom" against
  "Mom"), with no second name to compare, and a string rule would split nicknames and
  transcription variants.
- A **relationship-mismatch check** in `reconcile_person` was weighed and not built here. The stored
  person has a relationship and the detection returns one with a confidence, so a reuse could be
  refused or flagged when both are high-confidence and disagree ("stepmother" against "parent").
  Against it: `relationship` is free text the model words differently from entry to entry
  ("parent", "mother", "mom"), so a plain inequality would refuse genuine repeats unless the
  vocabulary were normalised first; the check belongs in SQL (a migration, outside this
  worker-only change); and after this change the residual folds are 6 of 80 runs. It is the right
  next lever if the residual matters, as its own issue, with a normalised relationship vocabulary
  and an eval of genuine repeats whose relationship is worded differently.
