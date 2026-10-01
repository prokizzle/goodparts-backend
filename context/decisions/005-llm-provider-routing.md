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

The synchronous Edge Functions (`suggest-part-names`, `embed-query`) mirrored the same
gateway base URL, key, and `providerOptions.gateway.zeroDataRetention: true` payload until
GOO-873 moved them, with `recall-answer`, to Amazon Bedrock (amendment below).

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
`suggest-part-names` and `embed-query` mirrored the same contract until GOO-873.

## Update — 2026-08-14: routing behind a port (GOO-418)

Worker stages no longer call a vendor client: they call `chat`/`embed` on an
`LlmPort` (`worker/src/llm/port.ts`), served by one OpenAI-compatible HTTP
engine (`http-port.ts`) parameterized by an `AdapterConfig`. Two adapters
exist — Vercel AI Gateway (`gateway.ts`, production default, ZDR + the GOO-390
non-CN allowlist) and OpenRouter (`openrouter.ts`, rollback/shadow, the
pre-GOO-415 `data_collection: "deny"` + `zdr: true` payload preserved).
Selection is `LLM_PROVIDER` (`vercel` default | `openrouter`), validated
fail-fast; the OpenRouter key is not required to boot, and a selected adapter
without a key rejects its first call permanently.

Retry, truncation handling, telemetry and error reduction live in the engine
on purpose — GOO-425 measured what three parallel implementations of those do.
The privacy payloads live per adapter on purpose — they are vendor contracts,
and the repo-wide privacy test asserts every `AdapterConfig` carries one with
a known shape, so an adapter added without one fails CI by existing.

**Residency caveat:** OpenRouter's payload does NOT carry an equivalent of the
gateway's non-CN allowlist — its provider slugs differ and no list has been
vetted (GOO-390 records the constraint as gateway-scoped). A rollback to
OpenRouter trades residency enforcement away until that vetting happens; that
trade is visible here rather than discovered later.

**When an AI SDK would be justified** (the ticket's optional later slice):
streaming or tool-use requirements, or a third adapter making dual fetch
maintenance more expensive than the SDK's bundle/abstraction cost — and even
then, behind this same port; stages never import `generateText`.

## Amendment — 2026-09-30: the gateway is the only route (GOO-864)

The OpenRouter rollback adapter is removed. GOO-666's processor-contracts review (finding E2)
found the rollback path still live: one `LLM_PROVIDER=openrouter` edit in `service.yaml`, applied
by `deploy-config.sh`, would have sent every transcript to OpenRouter, which carries no non-CN
allowlist (the residency caveat above), and to recipients the public disclosure does not name.
The key was still mounted from Secret Manager. A lever that is never pulled only has a cost, and
the cost here was a route around the disclosure.

What changed:

- `worker/src/llm/openrouter.ts` is deleted. `gateway.ts` is the only `AdapterConfig`, and
  `createLlmPort` builds nothing else. The GOO-418 port and single HTTP engine stay: they carry
  the retry, truncation and telemetry reasons above, not the second adapter.
- `LLM_PROVIDER` no longer selects anything. It is still read, fail-closed (decision 007): unset
  or `vercel` boots, anything else stops the boot with an error naming GOO-864, so a stale
  `openrouter` cannot be served the gateway silently.
- `AI_GATEWAY_BASE_URL` may change the path but not the host: anything that is not `https` on
  `ai-gateway.vercel.sh` stops the boot. It was the remaining env value that could redirect the
  traffic, because the request body leaves before an auth failure comes back.
- `service.yaml` drops `LLM_PROVIDER` and the `OPENROUTER_API_KEY` secret mount. `config.ts` has
  no OpenRouter key or base URL, and the dead `openrouter_metadata` provider parsing is gone from
  the worker and both edge functions.
- `gateway-privacy-contract.test.ts` requires exactly one adapter and no mention of OpenRouter in
  any production source under `worker/src` or `supabase/functions`.
  `scripts/provider-disclosure.test.mjs` asserts the same gateway-only shape of `service.yaml` and
  the factory, so adding a route back fails beside the disclosure it would change.
- The promptfoo evals now call the gateway (`openai:chat:<model>` with `apiBaseUrl`
  `https://ai-gateway.vercel.sh/v1`, `AI_GATEWAY_API_KEY`). They do not send the production
  privacy payload, so they are restricted to synthetic inputs; every `vars` value was checked on
  2026-09-30 and is invented (see `worker/evals/README.md`).

**Rollback is now a code change.** If the gateway fails, the recovery is a new adapter reviewed
against the disclosure (`apps/goodparts-web/src/lib/subprocessors.json`) and this decision, not an
env flip. Revoking the OpenRouter key and deleting its Secret Manager secret are owner steps,
tracked on GOO-864. The historical OpenRouter calls before 2026-08-14 stay in `llm_calls` as
they are (GOO-666 E3). The mentions of OpenRouter above this amendment are history.

## Amendment — 2026-09-30: the synchronous edge functions call Bedrock directly (GOO-873)

The gateway is the only route **for the worker**. The three synchronous edge functions
(`recall-answer`, `suggest-part-names`, `embed-query`) no longer use it: they call Amazon
Bedrock in us-east-1 directly, authenticated with a bearer `BEDROCK_API_KEY`.

- Chat is DeepSeek V3.2 (`deepseek.v3.2`, `BEDROCK_CHAT_MODEL` may override) on Bedrock's
  OpenAI-compatible `/openai/v1/chat/completions`. Embeddings are Titan Text Embeddings V2
  (`amazon.titan-embed-text-v2:0`) at a pinned 1024 dimensions; both are constants.
- The host is pinned in code, not only by config: each function's `bedrock.ts` refuses a
  `BEDROCK_BASE_URL` that is not exactly `https://bedrock-runtime.us-east-1.amazonaws.com`
  before any request is built, the same reasoning as `AI_GATEWAY_BASE_URL` above.
- There is no per-request privacy payload and no provider allowlist on these three, because
  there is one serving provider and it is named. What stood in for ZDR is recorded in
  decision 015's amendment.
- Adding AWS was a recipient change: `apps/goodparts-web/src/lib/subprocessors.json` names
  Amazon Bedrock, and `scripts/provider-disclosure.test.mjs` fails if it stops doing so or if
  an edge function reaches any other host.

## Amendment — 2026-09-30: the worker gains a Bedrock adapter; the gateway goes at cut-over (GOO-872)

The worker now has exactly two routes, selected by `LLM_PROVIDER`: unset or `"vercel"` is the
gateway (still what production runs), `"bedrock"` is Amazon Bedrock in us-east-1, called directly
(`worker/src/llm/bedrock.ts`). Any other value stops the boot, as GOO-864's assertion did. The
gateway is to be **removed** once the cut-over (GOO-875) has run on Bedrock; this amendment adds a
route, it does not yet retire one.

- **Lineup (GOO-871, locked by the owner).** `deepseek.v3.2` for every pro stage plus
  `summarizing_parts` / `summarizing_persons` (`config.models.analyze`); `qwen.qwen3-next-80b-a3b`
  for cleaning (`config.models.cleanup`); `zai.glm-5` for synthesizing (new
  `config.models.synthesize`, which on the gateway stays equal to the analysis model);
  `amazon.titan-embed-text-v2:0` at 1024 dimensions, `normalize: true`. Worker config exports
  `BEDROCK_CHAT_MODEL`, `BEDROCK_EMBED_MODEL` and `EMBED_DIMENSIONS` under the edge functions'
  names, and the contract test holds the worker and the three edge copies equal.
- **Transport.** Chat is the OpenAI-compatible `POST /openai/v1/chat/completions` on
  `bedrock-runtime.us-east-1.amazonaws.com`, so the shared engine (`http-port.ts`) still owns retry,
  the truncation ladder, telemetry and error reduction. Embeddings are `InvokeModel` for Titan, one
  text per call. The AWS Bedrock user guide ("Chat Completions API", "Endpoints supported by Amazon
  Bedrock") documents both SigV4 and Bedrock API keys on that path.
- **Auth: SigV4 on every request, no static keys.** On Cloud Run the GCP metadata server mints an
  ID token (audience `goodparts-bedrock`) for the service account, and STS
  `AssumeRoleWithWebIdentity` trades it for one-hour credentials on
  `arn:aws:iam::063331380238:role/goodparts-worker-bedrock` (session name = revision), cached until
  five minutes before expiry with one shared refresh. SigV4 rather than a minted short-term API key:
  the key is itself a presign of the same STS credentials, so it would add a second expiry and a
  bearer secret without removing a step, and SigV4 also signs `InvokeModel`. The signer is
  `node:crypto` (`aws-sigv4.ts`), checked against AWS's published SigV4 test vectors, so no AWS SDK
  enters the lockfile. Off Cloud Run (smoke runs, tests) the source is env keys or `AWS_PROFILE`;
  on Cloud Run those are ignored.
- **One host.** The base URL is a constant, and the signer refuses any other host, so a signature
  (a credential) cannot be produced for anywhere else.
- **Reasoning.** The lineup is non-reasoning by default; no reasoning field is sent. A canary warns
  and reports to Sentry (level warning) if a non-reasoning call returns reasoning tokens or text.
- **Output caps.** DeepSeek V3.2 and Qwen3 Next stop at 8K output tokens (model cards; the endpoint
  accepts larger `max_tokens` silently), GLM-5 at 128K. The truncation ladder never climbs past
  `min(TRUNCATION_RETRY_CAP, model cap)`, and a stage budget above the cap is clamped to it. Every
  stage budget (largest 4096; `resultsListBudget(20)` = 1632) is inside 8K.
- **JSON mode.** Unlike the gateway (GOO-420), Bedrock accepts and honors
  `response_format: {type: "json_object"}` for all three chat models (synthetic smoke calls,
  2026-09-30), so a stage that passes `json: true` gets it — notably GLM-5 on synthesize, whose
  free-form JSON was the GOO-871 risk. Prompts still ask for JSON and `extractJsonObject` still
  parses, so a model that ignores the mode degrades to today's behaviour.
- **Errors.** Throttling, ServiceUnavailable, ModelNotReady, InternalServer, ModelTimeout and
  ModelError are transient (bounded by `withRetry`); Validation, AccessDenied and ResourceNotFound
  are permanent; otherwise 429/5xx transient, other 4xx permanent. The same sets are in the edge
  copies (updated here). A "data retention" refusal is permanent and pages (Sentry, fatal): it
  means a model needing retention reached an account in mode `none`. Titan's input-limit 400s are
  reported as `context_length_exceeded` so `embedStage` clamps and retries as on the gateway.
- **Telemetry.** `llm_calls.provider` is `bedrock`, `model` is the model id the response names,
  tokens come from `usage`, and `cost_usd` is priced from `BEDROCK_MODEL_SPECS` in `config.ts`
  (us-east-1 list prices, 2026-09-30). `x-amzn-requestid` and the region go to a structured log
  line per call, not to a column (GOO-874 owns that schema).
- **Fail-closed config.** Under Bedrock every configured model must be in `BEDROCK_MODEL_SPECS`
  (which mirrors the IAM policy's four models), and `EMBEDDING_DIMENSIONS` must be the route's
  width (1536 gateway, 1024 Bedrock). `AI_GATEWAY_API_KEY` is required only on the gateway route.

## Amendment — 2026-10-01: the worker runs on Bedrock; the gateway is the rollback only (GOO-875)

The cut-over the GOO-872 amendment deferred is done in configuration. `worker/service.yaml` sets
`LLM_PROVIDER=bedrock` and `EMBEDDING_DIMENSIONS=1024`, so every chat completion and every
embedding the worker makes goes to Amazon Bedrock in us-east-1 on the GOO-871 lineup, and its
vectors go to the `_1024` columns (`embedding-width.ts`). With the GOO-873 edge functions, no
production path sends journal text through Vercel AI Gateway.

- **Preconditions, all held on 2026-10-01.** GOO-874's expand migration applied; the 1024 backfill
  complete (entries 78/78, corpus 22, parts 15, persons 18); `embed-query`, `recall-answer` and
  `suggest-part-names` deployed on Bedrock (`embed-query` at 1024 dimensions, `llm_calls.provider`
  `bedrock`); the worker running as the dedicated `goodparts-worker@` account, whose STS smoke
  passed for all four models; GOO-880's per-width similarity thresholds merged; GOO-885's widened
  Amazon Bedrock disclosure live. The owner approved the cut-over.
- **The gateway adapter stays, for now.** `gateway.ts`, the `"vercel"` value and the mounted
  `AI_GATEWAY_API_KEY` remain so that a rollback is an env change, not a code change.
  `config.ts` does not require the key on the Bedrock route. Nothing falls back automatically:
  the worker uses exactly the route `LLM_PROVIDER` names.
- **Rollback.** Delete the two env entries in `service.yaml` (unset is the gateway at 1536) and run
  `./worker/deploy-config.sh`. In the same PR, put the interim wording back into
  `apps/goodparts-web/src/lib/subprocessors.json`, because it now says the gateway is a fallback
  only. Entries embedded while on Bedrock have no current 1536 vector (Bedrock does not write or
  null that column), so they are missing from 1536 search until they are embedded again on the
  gateway.
- **Retirement, after two clean weeks on Bedrock.** Revoke the gateway key, remove its mount and
  secret, delete `gateway.ts` and the `"vercel"` route with the allowlist and its disclosure
  (the Vercel AI Gateway wording and provider list in the inventory), and run the GOO-874
  contract step that drops the 1536 objects. That is a code change with its own disclosure
  review, as GOO-864 made the OpenRouter removal.

## Amendment — 2026-10-01: the gateway route is retired (GOO-887)

The GOO-875 amendment planned retirement after two clean weeks on Bedrock. The GOO-862 gate
review (2026-10-01) blocked on that window: while `gateway.ts`, the `"vercel"` value and the
mounted `AI_GATEWAY_API_KEY` remained, one env change could send journal text through the
gateway to providers we hold no contract with (DeepInfra, Together AI, DigitalOcean, OpenAI).
The owner pulled GOO-887 forward to the same day.

- **One route.** `worker/src/llm/gateway.ts` is deleted. `llm/factory.ts` builds the Bedrock
  adapter only. `LLM_PROVIDER` accepts unset or `"bedrock"`; `"vercel"` stops the boot with a
  message saying the route is retired, and any other value stops it as before. `config.ts` has
  no `AI_GATEWAY_API_KEY`, `AI_GATEWAY_BASE_URL` or gateway model defaults, and the response
  parsing that read the gateway's routing metadata (`servingProviderFromResponse`) is gone:
  `llm_calls.provider` is the adapter's own name.
- **One width.** `EMBEDDING_DIMENSIONS` defaults to 1024, and any other value stops the boot.
  `embedding-width.ts` has no 1536 row, and no serving code path reads or writes the 1536
  columns. They stay in the schema, untouched, until the GOO-874 contract step drops them (its
  own PR; `context/drafts/goo-874-embedding-1024-runbook.md`, step 7). The one reader left is
  `worker/src/reembed.ts`, whose pending set mirrors the contract guard on purpose.
- **No rollback by env.** `service.yaml` no longer mounts `AI_GATEWAY_API_KEY`. Going back to
  the gateway, or to any second route, is a reviewed code change with its own amendment here,
  a `subprocessors.json` entry and the privacy contract tests updated, as GOO-864 required.
- **Evals.** The promptfoo configs' gateway baseline providers are removed; every eval runs on
  Bedrock (`worker/evals/README.md`).
- **Disclosure.** The AI Gateway provider list and its two paragraphs are removed from
  `subprocessors.json`, `/privacy` and `/consumer-health-privacy`.
- **Enforced by** `gateway-privacy-contract.test.ts` (no gateway host, key or payload in any
  shipped worker or edge source or eval config; exactly one adapter; no key in `service.yaml`)
  and `backend/scripts/provider-disclosure.test.mjs` (one route; no gateway section in the
  inventory or on either page). OpenRouter stays forbidden in both.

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
- **Amended**: 2026-09-30 (GOO-864): the gateway is the only route; OpenRouter removed
- **Amended**: 2026-09-30 (GOO-873): the three synchronous edge functions call Bedrock directly
- **Amended**: 2026-09-30 (GOO-872): the worker gains a Bedrock adapter; the gateway is removed at cut-over (GOO-875)
- **Amended**: 2026-10-01 (GOO-875): the worker runs on Bedrock; the gateway is kept only as the rollback until its key is revoked
- **Amended**: 2026-10-01 (GOO-887): the gateway route is retired; Bedrock is the only route and 1024 the only width
