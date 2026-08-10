# 016 — One Foreground Analysis Handoff

## Context

An entry can finish analysis while the user is elsewhere in the active app. The Journal
already opens its first completed entry, and the server also sends a completion push, but
other screens have no in-app handoff. Showing both a system banner and custom UI would
duplicate the same completion.

## Decision

Use the authoritative Zustand pipeline transition to `enriched` to queue one session-only
handoff above the root navigator. Do not infer completion from elapsed time. Skip the
Journal and the matching entry screen, coalesce nearby completions, defer while recording
or an app-owned recording modal is active, and expire only while visible.

The handoff contains generic copy, is one accessible button, routes one completion to its
entry and multiple completions to Activity, announces its arrival, and honors Reduce Motion
and Android's recommended accessibility timeout.

The existing notification payload parser is the shared trust boundary for foreground
suppression and notification-response routing. A foreground `outcome: completed` push is
silent because the app owns the handoff; background notification delivery is unchanged.

Branch decisions live in a covered `.ts` helper. The root `.tsx` component owns only store,
navigation, animation, accessibility, and timers. No dependency or native configuration is
added.

## Alternatives Considered

- A reusable toast framework: rejected because there is one product-specific handoff.
- Push receipt as the completion signal: rejected because delivery is not authoritative.
- Persistent or sensitive copy: rejected because the surface can appear anywhere.

## Outcomes

- A newly loaded historical enriched entry is not a transition. The controller requires
  the entry id to have existed in its prior status snapshot before it can hand off.
- Keeping the queue above `AppLockGate` and the presenter below it lets lock and recording
  surfaces pause the visible timeout without persisting another queue.

## Status

- **Created**: 2026-08-10 (Phase: Build)
- **Status**: Accepted
- **Ticket**: GOO-412
