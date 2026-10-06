# Feature: Crisis Language Safeguard

## What

When a journal entry speaks of suicide, self-harm or not wanting to exist, GoodParts responds
differently in two places. On the entry's detail screen the app shows a quiet card with
crisis resources. In the background analysis, the entry does not get an ordinary IFS
reading: it receives a short supportive message instead of an interpretation, no parts are
recorded for it, and it does not rewrite the person's long-term reflection memory.

Both places decide from the same list of phrases, so the screen and the analysis always
agree about which entries are crisis entries.

The worker also applies a broader part-specific gate before suggesting part merges or exposing
system relationship edges. Mobile uses the same generated part-specific terms when displaying
those edges.

## Why

A journal that analyzes feelings must not answer a person in crisis with an interpretation
that deepens the exploration. The resources have to appear exactly where the words were
spoken, and the automated reading has to stay safe even when the analysis service fails or
answers badly. One shared list removes the risk of the app showing the card while the
analysis treats the same entry as ordinary.

## Acceptance Criteria

- [x] An entry that uses crisis language shows the crisis resources card on its detail
      screen, with call, text and worldwide options.
- [x] The card cannot be dismissed, and nothing records that an entry matched or that a
      resource was opened.
- [x] The analysis of a crisis entry stores a fixed supportive summary and no parts, even
      when the analysis service returns nothing usable.
- [x] Parts recorded by an earlier analysis of the same entry are cleared when it is
      re-analyzed as a crisis entry.
- [x] A crisis entry leaves the person's long-term reflection memory unchanged.
- [x] The app and the analysis use the same phrase list.

## Related

- [Project Intent](project-intent.md)
- [Feature: GoodParts Voice Journal](feature-goodparts-journal.md)
- [Feature: Shared Backend Platform](feature-shared-backend.md)
- [Decision: Generated Copies for Code Shared Across Surfaces](../decisions/005-generated-cross-surface-copies.md)
- [Decision: One Crisis Signal for the App and the Worker](../decisions/016-shared-crisis-signal.md)
- [Decision: Crisis signal: a quiet card, lean recall, and no trace](../../apps/goodparts/context/decisions/019-crisis-signal.md)
  — the GoodParts app mesh's record of the card
- [Pattern: Generated Copy with a Check Mode](../knowledge/patterns/generated-copy-with-check.md)
- [Project Intent: GoodParts](../../apps/goodparts/context/intent/project-intent.md)
  — the GoodParts app mesh
- [Feature: Entry Analysis](../../backend/context/intent/feature-entry-analysis.md)
  — backend mesh

## Status

- **Created**: 2026-09-23 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
