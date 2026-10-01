# Decision: Zero Data Retention Is the Guarantee, and What It Is Worth

## Context

GOO-633 asked for a recorded answer to a question nobody had written down: is
`zeroDataRetention: true` contractually backed by the gateway account's terms, or is it a
JSON field the gateway may quietly ignore?

The question matters because the answer is load-bearing for public copy. The marketing site
and the in-app settings row both promise that entries are never used to train AI, and
`apps/goodparts-web/context/decisions/009-regulated-data-classification.md` records that an
unsubstantiated privacy claim is the specific thing the FTC charges.

The app-side `apps/goodparts/context/decisions/015-cloud-analysis.md` answered this for the
previous provider: the mechanism was OpenRouter's `provider: { data_collection: "deny" }`.
That document is now stale on the mechanism, though not on the reasoning. Production routes
through Vercel AI Gateway (`backend/worker/src/llm/gateway.ts`), and the two synchronous edge
functions inlined the same options until GOO-873 moved them to Amazon Bedrock (amendment
below).

## Decision

**Treat `zeroDataRetention: true` as a real, documented product behaviour rather than an
advisory field — and record its two documented limits rather than rounding it up to an
absolute.**

What Vercel documents, and what the code therefore relies on:

1. **ZDR subsumes the training guarantee.** "Disallow prompt training is a subset of Zero Data
   Retention (ZDR). All ZDR-compliant providers also disallow prompt training." This retires a
   standing worry that the gateway path asserted *less* than the OpenRouter path it replaced,
   because `gateway.ts` sends only ZDR while `openrouter.ts` sends both fields and its own
   comment calls them "complementary, both required". The gateway path is not weaker.
2. **It fails closed at provider granularity.** A provider whose ZDR status Vercel does not
   know is treated as non-compliant and filtered out of routing. This is why `openai` is inert
   under ZDR — it is absent from the ZDR table — so every embedding is served by Azure, which
   `gateway.ts` already records from observed routing.
3. **It does NOT fail closed at feature granularity.** "In some cases, certain models or
   functionalities may be excluded from a provider's ZDR policy. AI Gateway will not fail these
   requests if zero data retention is enabled." A partial exclusion is therefore silent.

So the field is honoured by a documented routing mechanism, not merely accepted. That is a
stronger answer than "the gateway may ignore it", and a weaker one than "the account is
contractually bound".

## Rationale

The distinction the ticket drew — contract versus field — is the right one, and the honest
answer sits between its two options.

The mechanism is verifiable from outside: the allowlist intersected with Vercel's published
ZDR table leaves a known set of providers, and a request that cannot be served compliantly
fails with `no_providers_available` rather than falling back. That is auditable in a diff and
in a test, which is the same property that made `data_collection: "deny"` preferable to an
architecture change in the app-side decision 015.

What is **not** established here is whether the *account's* terms — plan tier, DPA, any signed
addendum — contractually bind Vercel to that behaviour, or whether it is product documentation
that could change. Nothing in this repository can answer that; it is an account fact of the
same class as the AssemblyAI opt-out in GOO-652. It is recorded as open rather than assumed,
because the FTC's published position is that a no-training claim must be backed by written
terms rather than an unverified setting, and because a claim cannot be walked back later once
data has been collected under it.

Practical consequence for copy, and the reason this is recorded rather than left implicit: the
technical guarantee is good enough to say the analysis and search paths do not train on user
content, and it is **not** good enough to support an unqualified claim covering every path and
every recipient. The public wording was narrowed accordingly.

## Alternatives Considered

**Set `disallowPromptTraining: true` as well.** Not rejected — filed as GOO-653. It is free,
filters combine as AND, and it changes no routing. It is worth doing for legibility, since the
asymmetry with `openrouter.ts` is what made this read as a gap in the first place. It is not a
fix, because the guarantee is already present.

*Done in GOO-653, in all three payloads:* `gatewayZdrOptions` and the two inline copies in
`suggest-part-names` and `embed-query`. Before adding it, every provider in
`gatewayAllowedProviders` was checked against Vercel's no-prompt-training list (2026-09-18), so
the AND removed no route. `gateway-privacy-contract.test.ts` now asserts the field wherever it
asserts ZDR, including per request in the edge functions. `embed-query` has no test of its own
that pins the payload, so this is the only thing that would catch it drifting. (Until GOO-873:
the edge functions no longer send a gateway payload, and the test holds them to the Bedrock
contract instead; see the amendment.)

It closes neither limit ZDR leaves open. ZDR's per-feature exclusions do not fail the request,
because Vercel fails closed per provider, not per feature. And neither filter is enforced on BYOK
requests. The code authenticates with the gateway's own key, but BYOK is a dashboard setting
the repository cannot see.

**Rely on the team-wide ZDR toggle instead of the per-request field.** Rejected: a per-request
option is visible in the code and in a test, and does not depend on a dashboard setting nobody
reviewing a diff can see. This is the same reasoning that put the allowlist in the repository.

**Claim nothing about training.** Rejected as worse than the evidence supports; the mechanism
is real and the products that receive content are known.

## Outcomes

- The search path's processor is now disclosed on `/chatgpt` and named in the privacy policy,
  reconciled against the code by `backend/scripts/provider-disclosure.test.mjs` rather than by
  memory.
- The "does the gateway honour it" question is answered and cited.
- The "is the account contractually bound" question is recorded as open and assigned to the
  owner, not silently resolved.

## Amendment — 2026-09-30: the synchronous edge functions leave the gateway (GOO-873)

`recall-answer`, `suggest-part-names` and `embed-query` now call Amazon Bedrock in us-east-1
directly (decision 005's GOO-873 amendment). Everything above still holds for the worker. For
these three it no longer applies, and nothing per-request replaces it: Bedrock has no
`zeroDataRetention` field, and there is no allowlist because there is one serving provider.

What stands in its place, and what it is worth:

1. **The recipient is fixed in code.** Each function's `bedrock.ts` refuses any base URL that
   is not exactly `https://bedrock-runtime.us-east-1.amazonaws.com` before a request is built,
   and `scripts/provider-disclosure.test.mjs` fails if a function names another host. This is
   the part a reviewer can see in a diff.
2. **Training and sharing are AWS's documented service behaviour, not a request flag.** AWS
   documents that Amazon Bedrock does not use prompts or completions to train models and does
   not share them with model providers. That is the same kind of evidence as the gateway's
   documentation above, without the per-request field this decision preferred for being
   visible in code.
3. **The open limit is an account setting.** Bedrock model-invocation logging, if turned on for
   the AWS account, stores prompts and outputs in the account's own CloudWatch or S3. The
   repository cannot see it, like the gateway's BYOK setting. It must stay off for this
   account; confirming that belongs to the owner, with the contractual question below.

The public copy ("never used to train AI") rests on point 2 for these three functions, and the
recipient inventory names Amazon Bedrock (`apps/goodparts-web/src/lib/subprocessors.json`).

## Amendment — 2026-10-01: stored text is embedded on Bedrock too, by a person, before the flip (GOO-874)

Until GOO-875 flips the worker, its embeddings still go through the gateway under this decision
(Azure, ZDR). GOO-874 adds one path that sends **stored** journal text to Bedrock before the
flip: `worker/scripts/reembed-1024.ts`, which fills the new 1024-wide columns by embedding each
row's own text (an entry's cleaned transcript, a part's name and description, a person's name
and relationship, the shared corpus) on Titan V2 in us-east-1. The recipient, the model, the
region and the request are the ones the GOO-873 amendment above covers for `embed-query`. The
script uses the worker's own adapter, so the host is fixed the same way. Amazon Bedrock is a
disclosed recipient, but only for the GOO-873 content. What is new is the content: whole
transcripts, part names and descriptions, and people's names and relationships, not search
phrases. A disclosed recipient is not a disclosed transfer, so the published inventory has to
name this content before it goes. Run the script only after all three of these: the Amazon
Bedrock entry in `subprocessors.json` (and the privacy copy built from it) is widened to name
it and the website is deployed; point 3 above (model-invocation logging off) is confirmed for
the account; and the owner has accepted the new content. `--confirm` refuses any target whose
content that entry does not name (`worker/src/reembed-disclosure.ts`). The runbook
(`context/drafts/goo-874-embedding-1024-runbook.md`, step 3 preconditions) carries the
sequence. The script runs only when a person invokes it, never from CI or Cloud Run, and logs
no text.

## Amendment — 2026-10-01: the worker leaves the gateway too (GOO-875)

The worker now runs on Amazon Bedrock (decision 005, GOO-875 amendment), so the per-request ZDR,
no-prompt-training and allowlist mechanism this decision describes no longer covers any
production request. Background journal analysis and embeddings rest on the same three points as
the GOO-873 amendment above: the host is fixed in code (the worker's `bedrock.ts` and its signer
refuse any other host, and `scripts/provider-disclosure.test.mjs` fails on a new URL), AWS's
documented no-training and no-sharing behaviour, and the account settings. The account settings
were read back on 2026-10-01: Bedrock's data retention mode is `none`, so Bedrock refuses any
model that would need to store prompts or outputs, and model invocation logging is off. The
published inventory has stated both since GOO-885.

The gateway mechanism above still applies to one case: a rollback. Until the gateway key is
revoked (after two clean weeks), setting `LLM_PROVIDER` back sends the worker's traffic through
the gateway under ZDR and the allowlist again, and the inventory keeps the AI Gateway providers
listed, as a fallback only, for that reason. The rollback procedure is in decision 005's GOO-875
amendment and the runbook (`context/drafts/goo-874-embedding-1024-runbook.md`, step 5). When
the key is revoked, this decision is historical, and the open contractual question above goes
with the gateway. The equivalent question for AWS (whether the account's terms bind the
documented Bedrock behaviour) stays with the owner.

## Amendment — 2026-10-01: the gateway is retired; this decision is historical (GOO-887)

The rollback window above closed early. After the GOO-862 gate review blocked on it, the owner
retired the gateway route the same day: the adapter and its ZDR/allowlist payload
(`gatewayZdrOptions`, `gatewayAllowedProviders`) are deleted, the key is unmounted from the
worker and is to be revoked in Vercel and deleted from GCP Secret Manager and Supabase secrets,
the evals no longer call the gateway, and the AI Gateway provider list is gone from the
published inventory. No request can reach the gateway, so ZDR on the gateway guarantees nothing
for anyone any more, and the open contractual question above goes with it.

What carries the retention guarantee now is decision 005's Bedrock amendments: one host in
us-east-1, the account's data-retention mode `none` (a model that would need storage fails
instead), invocation logging off, and an IAM policy that allows only the four models in use.
Whether the AWS account's terms bind the documented Bedrock behaviour stays with the owner.

## Related

- [App decision 015 — Analysis Runs in the Cloud](../../../apps/goodparts/context/decisions/015-cloud-analysis.md) — the same reasoning for the previous provider; stale on mechanism
- [Decision 005 — LLM Provider Routing](005-llm-provider-routing.md)
- [Decision 009 — LLM Cost Observability](009-llm-cost-observability.md)
- `apps/goodparts-web/context/decisions/009-regulated-data-classification.md`

## Status

- **Created**: 2026-09-17
- **Status**: Accepted on the mechanism; **open on the contractual question**, which needs the
  gateway account's terms and belongs with the owner alongside GOO-652.
- **Revisit if** the provider allowlist changes, ZDR is relaxed for any request, or the gateway
  is swapped — each changes who can receive journal text.
- **Amended**: 2026-09-30 (GOO-873): the three synchronous edge functions call Bedrock
  directly; ZDR and the allowlist cover the worker only.
- **Amended**: 2026-10-01 (GOO-875): the worker calls Bedrock directly too; ZDR and the
  allowlist cover only a rollback to the gateway, until its key is revoked.
- **Historical** since 2026-10-01 (GOO-887): the gateway route is retired and nothing sends it
  a request; the guarantee lives in decision 005's Bedrock amendments.
- **Historical**: the `openrouter.ts` comparisons above refer to the rollback adapter that
  GOO-864 (2026-09-30) deleted. That made the gateway the sole route, until GOO-887 retired it on 2026-10-01 (decision 005 amendments).
