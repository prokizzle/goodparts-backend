# Decision: One Withdrawal Record Consulted by Every Surface

## Context

A person can withdraw consent to the collection of new journal content, or to optional
sharing through the ChatGPT connector. Before GOO-683 there was no server-side consent concept:
the base migration records that a search of every migration "returned zero domain hits", and
that the only path was an email from the app's privacy screen. Collection happens in four
places that deploy separately (decision 012): the database's admit RPCs, the worker draining
queued work, the GoodParts app on every installed build, and GoodParts Web's connector. A
device-local switch reaches none of the others.

## Decision

The withdrawal is one database record, and every surface consults that record rather than
keeping its own.

- **The record.** `public.processing_withdrawals`
  (`backend/supabase/migrations/20260920000020_processing_withdrawals.sql`) holds one row per
  withdrawal episode, with a `scope` of `collection` or `optional_sharing`, who requested it
  (`account_holder` or `operator`), `requested_at`, `effective_at` and `reinstated_at`. A
  withdrawal is in force from `requested_at`; only a verifying drain may set `effective_at`,
  through `record_withdrawal_effective`. Rows are retained when a withdrawal is lifted and
  deleted with the account.
- **The writers.** The account holder calls `withdraw_account_processing` and
  `reinstate_account_processing` from the app's privacy settings; an operator path records
  requests that arrive by email.
- **The database gates.** `has_withdrawn_processing` is the predicate. `submit_entry`,
  `submit_audio_entry`, `reanalyze_entry` and `seed_prompts` refuse an account with an active
  `collection` withdrawal and raise `processing_withdrawn`, which reaches the app through the
  admission rejection manifest. Recovery and sweep functions skip withdrawn accounts.
- **The worker.** `backend/worker/src/withdrawalGate.ts` reads the same rows and answers
  `proceed`, `stop` or `unknown`; on `unknown` the message stays leased rather than being
  processed or parked.
- **The connector.** `apps/goodparts-web/src/lib/withdrawal-gate.ts` refuses the connector
  when either scope is active, and refuses with "Could not verify whether this account has
  withdrawn processing" when it cannot read the record.
- **The app.** It reads the record through `current_processing_withdrawals` and
  `active_processing_withdrawals`; its changelog records that "local cloud consent is treated
  as a cache and failed withdrawal checks fail closed".

The two scopes stay distinct at every gate: withdrawing optional sharing does not stop a plain
entry submit, and no read path is gated.

Since GOO-836 (ADR 021 D3) the record is keyed by app as well: each row carries `app`, and each
app's gates read only their own rows. The signatures above are GoodParts'; BecomingOne and
Shanks refuse new records through restrictive RLS on their own tables, and a company-wide
withdrawal writes one row per app (`withdraw_processing_all_apps`).

## Rationale

The base migration records it: "Landing the record first means each of those has one
authority to consult rather than four inconsistent ones." It also records why the record must
be server-side: "a device-local consent stamp cannot stop collection on a second device, on an
old build that will never receive an OTA update, in a PGMQ job already queued, or through an
OAuth connector token already issued." The admit-RPC migration adds why enforcement sits in the
database: the RPCs "are the only door those builds come through, so refusing here is the only
refusal that reaches every install".

## Alternatives Considered

- **An operator-handled request by email.** The state before GOO-683, which the GoodParts app
  mesh's Privacy Controls feature had recorded as a deliberate choice; GOO-669 revisited it.
- **A device-local consent stamp.** Rejected in the base migration for the four reasons quoted
  above.
- **A single boolean.** Rejected: "A single boolean would force the gates to collapse them and
  over-refuse."

## Outcomes

The record landed first and enforced nothing; the gates followed as separate changes (GOO-684
for the admit RPCs, GOO-685 for the worker, GOO-686 for the connector, GOO-687 for the app), as
the base migration planned.

## Related

- [Project Intent](../intent/project-intent.md)
- [Feature: Account-Wide Privacy Withdrawal](../intent/feature-privacy-withdrawal.md)
- [Feature: Privacy Controls](../../apps/goodparts/context/intent/feature-privacy-controls.md)
  — the GoodParts app mesh's record of the settings controls
- [Decision: Generated Copies for Code Shared Across Surfaces](005-generated-cross-surface-copies.md)
- [Decision: Independent Deploys per Surface](012-independent-deploys.md)
- [Decision: Database as the System of Record](../../backend/context/decisions/002-database-as-authority.md)
  — the backend mesh
- [Decision: Regulated Data Classification of Journal Content](../../apps/goodparts-web/context/decisions/009-regulated-data-classification.md)
  — the GoodParts Web mesh

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
