# Decision: Vercel AI Gateway Routing with Per-Stage Models

## Context

Almost every enrichment stage in this system is an LLM call over the user's journal
text. Thirteen of the worker's stage modules request a chat completion, and three of those
also request embedding vectors:

- `worker/src/stages/cleanup.ts` uses `config.models.cleanup`.
- `analyze.ts`, `detect-persons.ts`, `summarize-persons.ts`, `map-relationships.ts`,
  `forecast.ts`, `summarize-parts.ts`, `synthesize-memory.ts`, `suggest-prompts.ts`,
  `seed-prompts.ts`, `detect-duplicates.ts`, `detect-person-duplicates.ts` and
  `detect-rename-candidates.ts` all use `config.models.analyze`.
- `worker/src/stages/embed.ts` writes the vector produced by `embed()` in
  `worker/src/llm.ts`, which uses `config.models.embedding`. `detect-duplicates.ts` and
  `detect-person-duplicates.ts` also call `embed()`, blending cosine similarity with a
  name/role heuristic rather than storing the vectors — which makes the embedding model
  load-bearing for duplicate detection, not just for the embed stage.

Two constraints shape the choice. First, cost: the stages are not equally demanding —
a transcript cleanup pass is mechanical, while the IFS analysis that names a user's
parts is the quality-critical one (`worker/evals/README.md` calls out "IFS fidelity +
a *warm, non-clinical* tone (the thing benchmarks miss and the reason analyze is
quality-critical)"). Second, privacy: the payload of every one of these calls is
somebody's private journal entry, so the text must not reach providers that retain or
train on it.

## Decision

All chat completions and all embeddings go through a single **Vercel AI Gateway**
endpoint (`https://ai-gateway.vercel.sh/v1`), with the model chosen per stage class
and each choice overridable by an environment variable. From `worker/src/config.ts`
(GOO-415):

```ts
  models: {
    cleanup: process.env.MODEL_CLEANUP ?? "deepseek/deepseek-v4-flash",
    analyze: process.env.MODEL_ANALYZE ?? "deepseek/deepseek-v4-pro",
    embedding: process.env.MODEL_EMBEDDING ?? "openai/text-embedding-3-small",
  },
```

So: `deepseek/deepseek-v4-flash` for the cheap cleanup pass,
`deepseek/deepseek-v4-pro` for everything quality-critical, and
`openai/text-embedding-3-small` for embeddings — three slugs, three `MODEL_*`
overrides, one API key (`AI_GATEWAY_API_KEY`) and one base URL
(`AI_GATEWAY_BASE_URL`, defaulting to `https://ai-gateway.vercel.sh/v1`).

Every chat and embedding request carries per-request Zero Data Retention, in
`worker/src/llm.ts`:

```ts
        providerOptions: {
          gateway: {
            zeroDataRetention: true,
          },
        },
```

If no ZDR-compliant provider can serve the model, the gateway fails closed
(`no_providers_available`) rather than falling through to a retaining route.

The synchronous Edge Functions (`suggest-part-names`, `embed-query`) mirror the same
gateway base URL, key, and `providerOptions.gateway.zeroDataRetention: true` payload.

## Rationale

The privacy rationale is stated explicitly in the code. `config.ts` records that the
traffic is "Routed through OpenRouter (not DeepSeek-direct) so the chat() call's
`provider: { data_collection: "deny" }` still keeps journal text off
retaining/training providers." Going direct to a model vendor would remove the routing
layer that can enforce that constraint; going through OpenRouter keeps a single place
where the data-collection policy is asserted on every request.

The per-stage split is a cost/quality split, also recorded in `config.ts`: "Flash for
the cheap cleanup pass, Pro for the quality-critical analysis." `worker/evals/README.md`
explains why `analyze` is the one held to a higher bar — the eval scores "IFS fidelity
+ a *warm, non-clinical* tone (the thing benchmarks miss and the reason analyze is
quality-critical)."

Embeddings stay on OpenAI for a capability reason, not a preference:
"Embeddings stay on OpenAI — DeepSeek has no embedding model."

The `MODEL_*` overrides exist so a model change is a deploy-time environment change,
not a code change — `config.ts` says they are there "if a swap-back is needed."

Routing everything through one provider also makes the telemetry uniform: because
OpenRouter returns token counts and actual USD cost when asked
(`usage: { include: true }`), every stage's spend is comparable in one table. See
[Decision: Per-Call LLM Telemetry via AsyncLocalStorage](009-llm-cost-observability.md).

One further routing choice is documented in `worker/src/llm.ts`: reasoning tokens are
disabled by default, because "every stage here parses structured JSON out of `content`
and never consumes exposed reasoning, and DeepSeek-V4 is a reasoning model — leaving
reasoning on lets it spend the max_tokens budget thinking, truncating the JSON answer
(empty content / unbalanced JSON) and inflating cost."

## Alternatives Considered

- **Calling DeepSeek directly.** Rejected: without a gateway there is no single place to
  enforce per-request Zero Data Retention across models and serving providers.
- **Staying on OpenRouter.** Superseded by GOO-415 / the GOO-396 spike: Vercel AI Gateway
  offers the same model pool, request-level ZDR, consolidated billing, and Custom Reporting
  on the paid Vercel team.
- **A different analysis model.** `supabase/migrations/20260629000001_llm_calls.sql`
  records that the telemetry table exists partly to "compare models (e.g. DeepSeek V4
  vs the prior Sonnet/Gemini config)", and `worker/evals/README.md` frames its
  promptfoo harness as an "Offline comparison of candidate models for the `analyze`
  stage — quality **and** cost/tokens — so a model swap (e.g. DeepSeek V4 Pro vs
  Sonnet 4.6) is a measured decision, not a vibe." A prior Sonnet/Gemini configuration
  is therefore recorded as the thing this decision replaced, and the comparison is kept
  runnable rather than being a one-time judgement.

## Outcomes

**2026-08-10 — GOO-415: OpenRouter → Vercel AI Gateway.** Production chat and embeddings
now call `https://ai-gateway.vercel.sh/v1` with `AI_GATEWAY_API_KEY` and per-request
`providerOptions.gateway.zeroDataRetention: true`. Model slugs unchanged. OpenRouter
env vars may remain for rollback but are not read by request paths. Edge Functions
`suggest-part-names` and `embed-query` mirror the same contract.

## Related
- [Project Intent](../intent/project-intent.md)
- [Feature: Entry Analysis](../intent/feature-entry-analysis.md)
- [Feature: People and Relationships](../intent/feature-people-and-relationships.md)
- [Feature: Guided Prompts](../intent/feature-guided-prompts.md)
- [Feature: Forecast and Memory](../intent/feature-forecast-and-memory.md)
- [Feature: Semantic Recall](../intent/feature-semantic-recall.md)
- [Feature: Usage and Cost Observability](../intent/feature-usage-cost-observability.md)
- [Decision: Tech Stack](001-tech-stack.md)
- [Decision: Per-Call LLM Telemetry via AsyncLocalStorage](009-llm-cost-observability.md)
- [Pattern: LLM JSON Parsing](../knowledge/patterns/llm-json-parsing.md)

## Status
- **Created**: 2026-07-28 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
