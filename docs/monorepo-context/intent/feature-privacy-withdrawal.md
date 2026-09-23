# Feature: Account-Wide Privacy Withdrawal

## What

A signed-in GoodParts user can withdraw consent to future collection, to optional sharing,
or to both, and can later restore either. The withdrawal belongs to the account rather than
to one phone, so the database refuses new collection for the account and the ChatGPT
connector stops serving it, whichever device or build the request comes from.

Withdrawal is not deletion. Existing entries stay readable and the subscription is untouched.

## Why

A consent switch kept on one device cannot stop collection from a second device, from an old
store build that never receives an update, from work already queued, or through a connector
token that was already issued. Recording the withdrawal once, on the server, gives every
surface one answer to consult.

## Acceptance Criteria

- [x] A signed-in person can withdraw or restore future collection and optional sharing from
      the GoodParts app, as the app mesh's Privacy Controls feature records.
- [x] While collection is withdrawn, new entries, re-analysis and prompt seeding are refused
      for the account, and the app explains the refusal in words.
- [x] Withdrawing optional sharing alone blocks no new entries, and reading the journal stays
      allowed under either withdrawal.
- [x] While either withdrawal is in force, the ChatGPT connector refuses the account and says
      that entries are not deleted and the subscription is not cancelled.
- [x] When a surface cannot confirm whether the account has withdrawn, it refuses rather than
      assuming consent.
- [x] Automatic recovery of stalled work does not resume collection for an account that has
      withdrawn it.

## Related

- [Project Intent](project-intent.md)
- [Feature: GoodParts Web and ChatGPT Connector](feature-goodparts-web.md)
- [Feature: Shared Backend Platform](feature-shared-backend.md)
- [Feature: Privacy Controls](../../apps/goodparts/context/intent/feature-privacy-controls.md)
  — the GoodParts app mesh's record of the settings controls
- [Decision: Independent Deploys per Surface](../decisions/012-independent-deploys.md)
- [Decision: One Withdrawal Record Consulted by Every Surface](../decisions/017-withdrawal-single-authority.md)
- [Decision: Regulated Data Classification of Journal Content](../../apps/goodparts-web/context/decisions/009-regulated-data-classification.md)
  — the GoodParts Web mesh's classification of journal content
- [Project Intent: GoodParts](../../apps/goodparts/context/intent/project-intent.md)
  — the GoodParts app mesh
- [Project Intent: GoodParts Web](../../apps/goodparts-web/context/intent/project-intent.md)
  — the GoodParts Web mesh
- [Project Intent: Feeling Mindful Supabase](../../backend/context/intent/project-intent.md)
  — the backend mesh

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
