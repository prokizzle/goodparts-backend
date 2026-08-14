# 015 — Analysis Runs in the Cloud, and Privacy Is Bought at the Provider

## Context

[002](002-on-device-transcription.md) transcribes on-device, and privacy is one of its
stated reasons. The transcript then leaves: `submit_entry` uploads it, and the Cloud Run
worker runs it through DeepSeek V4 Pro via OpenRouter across five core stages and eight
post-enrichment ones — cleaning, part detection, person detection, relationship mapping,
forecasting, synthesis.

That reads as an asymmetry — the audio protected, the words not — and it was never written
down. It fell out of moving the pipeline server-side. GOO-365 asked for an explicit
decision either way rather than leaving it as a default nobody chose.

Two things reframe the question before it can be answered.

**The audio is not permanently protected either.**
[003](003-cloud-transcription.md) already decided audio *may* leave the device, to
AssemblyAI, behind `EXPO_PUBLIC_CLOUD_TRANSCRIBE`, with just-in-time consent. And
[privacy controls](../intent/feature-privacy-controls.md) says plainly: *"Cloud is the
recommended default."* On-device transcription is today's production default pending
compliance, not a standing commitment. So the argument "we protect the audio, therefore we
should protect the text" rests on a property the project has already decided to trade
away. The real asymmetry is narrower and inverted: the **audio** has a consent gate, the
**derived text** has none.

**What the product promises is not what the asymmetry implies.** The line a user actually
reads is in `src/components/settings/settingsConfig.ts` — *"Encrypted · never trains
AI"*. That is a **no-training** posture, not a no-transmission one. Nothing shipped
promises the words stay on the phone.

## Decision

Analysis stays in the cloud. Privacy is bought at the **provider**, not by moving compute
on-device.

**The guarantee is `data_collection: "deny"`.** Every `chat()` call in the worker —
`worker/src/llm.ts` in the separate [`feeling-mindful-supabase`](004-backend-supabase-over-firebase.md)
repository, not this one — sends `provider: { data_collection: "deny" }`, which constrains
OpenRouter to route only to providers that do not retain or train on prompts. That is the
mechanism behind *"never trains AI"*, and it is the thing that makes cloud analysis
defensible rather than merely convenient.

**It now covers embeddings too**, via `feeling-mindful-supabase#103` — a separate repository,
so this doc and the change it describes landed independently. `embed()` omitted that field
while `chat()` set it, and
`embedStage` (`worker/src/stages/embed.ts`, same repository) puts `cleanedTranscript ?? transcript` — the
entire entry, verbatim — through it. `detect-duplicates`, `detect-person-duplicates` and
`detect-rename-candidates` likewise embed part and person names and descriptions. So the
promise held for all thirteen analysis stages and not for the single call carrying the most
raw user text. Closing that is the concrete change this decision ships; the rest is
writing down what was already true.

**Audio and text are governed differently, on purpose.** Audio routing is a user choice
with explicit consent ([003](003-cloud-transcription.md)); text analysis is not offered as
a choice. The distinction is not that text matters less. It is that turning analysis off
does not degrade a feature, it removes the product — there is no GoodParts without parts,
people and insights — whereas transcription has two engines that produce the same artifact.
A toggle that silently disables the entire pipeline would be a worse deal than the one it
replaced.

**The copy and the code now say the same thing — but only after a correction.** The row
subtitle, *"Encrypted · never trains AI"*, was already right. The footer two lines above it
was not:

> Your recordings are transcribed into text and never used to train AI. **AI analysis is
> opt-in and uses anonymized text only.**

Both of those emphasised claims were false. Analysis is not opt-in — this decision is
precisely that it is not offered as a choice — and nothing is anonymized: `embedStage`
sends `cleanedTranscript ?? transcript` verbatim and `analyze.ts` sends the full
transcript. That copy told users their journal was handled in a way it never was.

Corrected to describe what actually happens, and to keep only the claim the code enforces:
recordings become text, the text is analyzed to find parts, people and insights, and
nothing written is used to train AI.

## Rationale

- **The premise the ticket was written on had expired.** [003](003-cloud-transcription.md)
  and the privacy intent doc both post-date the instinct behind GOO-365. A privacy argument
  built on "we already protect the more sensitive artifact" is only as strong as that
  protection's durability, and this one is flag-gated and explicitly slated to flip.
- **On-device analysis would re-import the problem [003](003-cloud-transcription.md) exists
  to escape, an order of magnitude larger.** The 148 MB whisper model alone was a recurring
  App Store 2.1 rejection risk and the whole reason cloud transcription was built. An
  analysis-capable on-device LLM is gigabytes, forked per platform across iOS and Android,
  in an Expo app with no native analysis layer.
- **Quality here is made of context an on-device model cannot see.** Classification depends
  on the user's existing parts fed back as `EXISTING PARTS`, the archetype corpus
  (GOO-333) with `halfvec(1536)` embeddings, and entry-similarity retrieval. Measured
  2026-08-06 in `worker/evals/`, every fix that improved classification gave the model
  *more* context, not less — GOO-364's re-classification pass judged from name,
  description, cumulative summary and quotes together. A model seeing one entry in
  isolation is not a smaller version of this pipeline; it is a different and worse one.
- **A provider constraint is enforceable and auditable; an architecture is a rewrite.**
  `data_collection: "deny"` is one field, testable, and reviewable in a diff. It buys most
  of the benefit for a fraction of the cost — which is exactly what GOO-365 listed among
  its middle options.

## Alternatives Considered

- **Move analysis on-device.** The literal ask. Rejected on feasibility and quality above,
  and on the observation that it protects against a threat the product has already accepted
  for audio. Worth revisiting only if Apple Foundation Models or an equivalent makes a
  capable structured-output model free at the point of use on both platforms — at which
  point the cross-entry context problem still has to be solved.
- **Offer analysis depth as a user choice, the way transcription is.** Attractive for
  symmetry. Rejected because the two are not symmetric: the transcription toggle picks
  between two engines producing the same artifact, whereas an analysis toggle picks between
  having the product and not having it. A setting whose "private" position empties the
  Parts, Mentions and Insights tabs is not a privacy control, it is an uninstall.
- **Server-side retention limits and transcript-at-rest encryption.** Both worth doing and
  neither is what this decision turns on. The exposure GOO-365 is about is the *provider*
  seeing the text, which retention policy on our own database does not address. Left as
  separate work rather than folded in to make this decision look larger.
- **Say nothing and leave it implicit.** The status quo, and the thing GOO-365 correctly
  refused. "Cloud analysis is deliberate and here is why it is safe" is a fine answer; the
  defect was that it was unstated, and that a reader of [002](002-on-device-transcription.md)
  would not have guessed it.

## Outcomes

- The privacy posture is now one sentence with one mechanism behind it: nothing the user
  writes is retained or trained on by a model provider, enforced per request rather than
  promised in copy.
- `embed()` carries `provider: { data_collection: "deny" }` as of
  `feeling-mindful-supabase#103`, closing the only path by which a verbatim transcript
  could have reached a retaining provider. Named rather than asserted, because the change
  is in the other repository: a reader of this file cannot check it here, and a decision
  doc that states a guarantee its own repo cannot evidence is worth exactly as much as the
  reader's trust in it.
- Audio remains the artifact with a consent gate and text does not, and that is now a
  stated position rather than an accident. If cloud transcription ships, both leave the
  device and the distinction becomes one of consent UX only — worth re-reading this
  decision at that point.
- This constrains model selection: any future provider or self-hosted analysis path has to
  satisfy the same no-retention constraint, or the copy has to change first.


## Update — 2026-08-08: the guarantee, verified and downgraded (GOO-385)

This document asserted `data_collection: "deny"` as *the* mechanism behind *"never trains
AI"* without anyone having checked what OpenRouter actually promises by it. GOO-385 checked.
Three findings, in descending order of how much they change the posture.

**It is a hard routing filter, and that part holds.** OpenRouter documents the field as
restricting requests to providers that comply with the selected policy, and defines `deny`
as *"use only providers which do not collect user data"* — an exclusion, not a ranking
hint. It also takes the conservative side of its own ignorance: where it cannot establish
an endpoint's policy, it marks that endpoint as both retaining and training. So the
mechanism is real and it fails closed.
([Provider Routing](https://openrouter.ai/docs/guides/routing/provider-selection),
[Zero Data Retention](https://openrouter.ai/docs/guides/features/zdr))

**It is not a contractual guarantee, and this doc implied it was.** The filter operates on
OpenRouter's own recorded endpoint policies — their best knowledge of third-party terms,
which their model pages say plainly is "not a definitive source". Their Terms provide the
service AS IS and disclaim any representation or warranty about a model provider's data
handling, retention, or training ([Terms of Service](https://openrouter.ai/terms)). So the
accurate statement is *"every request is routed only to providers OpenRouter records as
non-collecting"*, not *"no provider retains or trains on this text"*. The first is
enforceable per request and auditable; the second is a claim about third parties nobody in
this chain warrants.

**The claim is auditable after the fact, which was the open question.** It is: `llm_calls`
has recorded a serving provider for **406 of 406 calls** across 19 distinct providers since
2026-07-01. `worker/src/llm.ts` reads it from the response (`data.provider`, falling back to
`openrouter_metadata`). So "which provider saw this entry" is answerable from our own
database rather than trusted in advance — the property that makes the posture reviewable
instead of merely stated.

### What this changes

*The user-facing copy stays.* `deny` is specifically the collection-and-training control,
it is enforced per request, and it fails closed. *"Encrypted · never trains AI"* describes
what the system does. What changes is this document: the guarantee is a routing constraint
on OpenRouter's policy data, and calling it anything stronger overstates what anyone has
promised.

*Two gaps this opened, neither in GOO-385's scope and both filed separately.*

1. **`zdr` was available and unused. Now sent — resolved 2026-08-09 (GOO-389).** The two
   controls are complementary, not alternatives: `data_collection` is the
   collection/training filter, `zdr: true` the retention one, routing only to
   Zero-Data-Retention endpoints. Sending only the first left retention unconstrained by
   any provider that merely declines to *train* on what it stores.

   The availability check that was the reason to wait came back comfortable, from
   OpenRouter's public `/api/v1/endpoints/zdr`: **11 of `deepseek-v4-pro`'s 18 endpoints
   carry a ZDR policy.** Both calls now send `provider: { data_collection: "deny", zdr:
   true }`.

   The measurement that made it urgent rather than tidy: **69% of the 406 analysis calls
   recorded in `llm_calls` had been served by endpoints with no ZDR policy** — StreamLake,
   Baidu, GMICloud, AtlasCloud, Alibaba, Cloudflare. The posture was auditable, and the
   audit said the gap was the majority case.

   `embed()` is the uncomfortable half and is included deliberately. Azure is the only ZDR
   endpoint for `text-embedding-3-small`, of two — the narrowest pool in the system — but
   this is the call that sends `cleanedTranscript ?? transcript`, the entire entry verbatim.
   The trade is affordable by construction rather than by luck: `embedStage` is
   post-enrichment and non-fatal, so a routing failure leaves the entry enriched and merely
   un-embedded, degrading duplicate detection for that one entry. An occasional missing
   vector costs less than a verbatim journal on a retaining endpoint.

2. **Provider residency was never considered.** The 19 providers that have served this
   app's journal text include Baidu (80 calls), Alibaba (17) and SiliconFlow (12). That is
   orthogonal to `data_collection` — a non-collecting provider in any jurisdiction satisfies
   the filter — but it is a fact about where therapy-grade personal text is processed that
   this decision never weighed, and `order` / `only` / the data-residency controls exist to
   constrain it. Filed as GOO-390, priority-tagged above the `zdr` gap because it is a
   product and legal judgement rather than an engineering one.

   Partly overtaken by GOO-389, though not answered by it: requiring ZDR drops Baidu,
   Alibaba, GMICloud, StreamLake, AtlasCloud and Cloudflare from the routing pool as a side
   effect, so the highest-volume non-EU/US endpoints are no longer reachable. That is a
   consequence of a retention decision, not a residency one — SiliconFlow and Novita remain
   eligible — so GOO-390 still needs answering on its own terms.

*Evidence.* Every claim above is sourced to OpenRouter's own documentation, linked inline:
[Provider Routing](https://openrouter.ai/docs/guides/routing/provider-selection) for the
filter semantics and the `zdr` parameter,
[Zero Data Retention](https://openrouter.ai/docs/guides/features/zdr) for the ZDR definition
and the fail-closed behaviour, and the [Terms of Service](https://openrouter.ai/terms) for
the AS-IS disclaimer. The audit numbers
are a live query against `public.llm_calls` in the production project, reproducible as
`select count(*), count(provider), count(distinct provider) from public.llm_calls`. Read the
primary sources rather than this summary if the question matters again — provider policies
and terms change, and this paragraph is dated 2026-08-08.

## Related

- [002 — On-device transcription](002-on-device-transcription.md) — the decision whose
  privacy rationale prompted the question
- [003 — Cloud transcription](003-cloud-transcription.md) — the decision that had already
  traded the audio guarantee away
- [Privacy controls](../intent/feature-privacy-controls.md) — "Cloud is the recommended
  default", and the consent model for audio
- GOO-333 / GOO-364 — the archetype corpus and the classification work whose quality
  depends on cross-entry context

## Status

- **Created**: 2026-08-07 (Phase: Build)
- **Status**: Accepted; amended 2026-08-08 (GOO-385) — the guarantee is verified as a
  routing constraint and downgraded from a contractual one; amended 2026-08-09 (GOO-389) —
  `zdr: true` now sent alongside it
- **Ticket**: GOO-365, GOO-385, GOO-389

## Update — 2026-08-13: residency is now a constraint (GOO-390)

GOO-385's second filed gap is answered: **provider residency is a constraint for
GoodParts** — residency in the sense of *operator jurisdiction*, not data-center
geography; see "Scope of the claim" below. Every gateway request now sends a provider
allowlist beside the ZDR flag —
`only: [fireworks, baseten, togetherai, azure, deepinfra, digitalocean, openai]`
(`gatewayAllowedProviders`, `worker/src/llm.ts` in `feeling-mindful-supabase`, mirrored
inline by both edge functions and held element-equal by that repo's
`gateway-privacy-contract.test.ts`).

Two measurements made the decision concrete rather than precautionary:

1. **ZDR did not answer residency.** The routing layer moved from OpenRouter to Vercel
   AI Gateway (GOO-415) after the last amendment here, and a live probe of the gateway's
   ZDR routing metadata showed Alibaba **inside** the ZDR pool for both chat models —
   and *preferred* by the router's tie-pick for the flash model, which serves the cleanup
   stage carrying the verbatim transcript. The GOO-385-era hope that requiring ZDR
   mostly resolved residency as a side effect did not survive the gateway migration.
2. **The historical share was half, not a quarter.** This ticket's own framing
   undercounted: `llm_calls` shows ~50% of pre-ZDR analysis calls served by
   Chinese-jurisdiction providers (StreamLake 96, Baidu 80, Alibaba 17, SiliconFlow 12
   of 406) — StreamLake, the single highest-volume provider, was missing from the
   original list.

**The cost was measured before deciding, and it is negligible.** Live probes with the
allowlist applied: the pro model keeps 5 providers, flash keeps 5, and embeddings keeps
azure — which was already its only ZDR route (the gateway skips `openai` as
`zdr_not_supported`). No model slug changes, no quality change (same weights, different
serving infrastructure), and the gateway still fails closed (`no_providers_available`)
if no compliant provider can serve.

**Scope of the claim.** The allowlist is a jurisdiction-of-operator vetting, not a
data-center geography guarantee — `gmicloud` and `wafer` are excluded as *unvetted*
rather than known-CN, and providers are added only after vetting. As with the ZDR
finding above, this constrains routing on the gateway's own provider metadata; nobody
in the chain contractually warrants a third party's infrastructure.

**Disclosure check (the ticket's fourth criterion).** The shipped copy — *"Encrypted ·
never trains AI"* — makes a training claim only and remains true and unchanged. With
the constraint in place there is no jurisdiction fact requiring disclosure that the
copy contradicts; adding an affirmative "processed in US-jurisdiction infrastructure"
claim is deliberately NOT done, because the allowlist vets operators, not data-center
locations, and copy should not promise more than the mechanism enforces (the exact
failure mode the GOO-385 amendment corrected).
