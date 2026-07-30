# 004 — Supabase as the primary backend, Firebase as a flag-gated fallback

## Context

The app began on Firebase: anonymous auth, a Firestore collection at
`users/{uid}/entries`, and a Cloud Functions pipeline that enriched each entry.
The analysis product that grew on top of it is relational — an entry produces
parts, people, mentions, relationships between people and parts, and insights
that reference all of them — and the enrichment work is a long, multi-stage,
server-owned job rather than a request/response call.

Two things had to change at once. The data model needed joins and server-side
constraints. And the write path needed to be a server-owned operation: admitting
an entry has to check the trial/quota gate, create the row, and enqueue the
pipeline job atomically, which a client-side document write cannot do.

Cutting over a live app in one step was not acceptable, so the migration needed
a switch that could be flipped per build.

## Decision

Supabase (Postgres + a worker on Cloud Run, both in the separate
`feeling-mindful-supabase` repo) is the primary backend. Firebase/Firestore is
retained as a fallback path.

**The switch.** `src/supabase/config.ts` exports
`USE_SUPABASE = process.env.EXPO_PUBLIC_USE_SUPABASE === 'true'`. Production
builds set it. The same file throws at module load if the flag is on but
`EXPO_PUBLIC_SUPABASE_URL` / `EXPO_PUBLIC_SUPABASE_ANON_KEY` (or
`EXPO_PUBLIC_SUPABASE_KEY`) are missing, so a misconfigured build fails at
startup rather than at the first write.

**One store, two branches.** Both paths live behind the same Zustand store
(`src/store/journalStore.ts`). Every action that touches the backend branches on
`USE_SUPABASE` internally; nothing above the store — no screen, no hook — knows
which backend is in use. `initialize` is the shape all of them follow:

```ts
const uid = USE_SUPABASE ? await ensureSupabaseAuth() : await ensureAuthenticated();
```

**Writes are RPCs, not table writes.** The Supabase path calls Postgres
functions through `src/supabase/journal.ts` — `submit_entry`,
`submit_audio_entry`, `reanalyze_entry`, `seed_prompts`, the part- and
person-management functions — rather than inserting rows from the client. The
server owns the gate, the insert, and the enqueue in one transaction, and owns
the ownership checks (for example `submit_audio_entry` rejects a storage path
the caller does not own). The Firebase branch does the equivalent with
`addDoc` / `updateDoc` against `users/{uid}/entries`.

**Anonymous auth on both.** Supabase: `ensureSupabaseAuth()` reuses the
persisted session, and de-dupes concurrent callers behind a single in-flight
promise so two simultaneous calls cannot create two anonymous users. It surfaces
a `getSession` read error rather than silently signing in again, for the same
reason. Firebase: `initializeAuth` with `getReactNativePersistence` over
AsyncStorage, then `onAuthStateChanged` + `signInAnonymously`.

**Live progress.** Supabase Realtime drives pipeline progress and the server
prompt list. The Firestore path uses `onSnapshot` for pipeline status and does
not sync prompts live at all — `subscribeServerPrompts` returns a no-op
unsubscribe when `USE_SUPABASE` is false.

**Parity is deliberately partial.** The fallback covers the core
record → admit → enrich → read loop and nothing more. Audio-first entries,
parts management, person merging, onboarding prompt seeding, and feed pagination
all guard with an explicit throw or early return:

```ts
if (!USE_SUPABASE) throw new Error('Parts management requires the Supabase backend');
```

## Rationale

- The pipeline's output is a graph. Postgres models it directly; Firestore would
  have required denormalising it into documents and maintaining the duplicates.
- An RPC is the only place the trial gate, the insert, and the job enqueue can
  happen atomically. Firestore security rules can reject a write but cannot
  perform the surrounding work.
- The RPC surface also gave the write path somewhere to put an idempotency key
  later — see [009-submit-idempotency](009-submit-idempotency.md). A client-side
  `addDoc` has nowhere to put one.
- Keeping both branches inside the store, rather than behind a repository
  abstraction, kept the diff at the call sites at zero and made the flag a
  build-time concern. The cost is that `journalStore.ts` carries the branch in
  roughly twenty places.
- The flag is read from `process.env` at module scope, so it is inlined at build
  time and a build is unambiguously one backend or the other.

## Alternatives Considered

**Stay on Firebase.** Rejected: the relational shape of the enrichment output
and the need for an atomic gated admit both cut against the document model.

**Delete the Firebase path at cutover.** Rejected at the time: a single flag
that can be flipped back in a build is the cheapest possible rollback for a
backend swap, and the code was already written. The cost is that the fallback is
now materially behind — several features throw on it outright — so it is a
rollback lever for the core loop, not a supported second backend.

**A repository interface with two implementations.** Rejected: it would have
moved the branch out of the store at the price of an abstraction covering
methods that only ever have one real implementation (all the Supabase-only
actions above). The `if (USE_SUPABASE)` branch states the asymmetry honestly
instead of hiding it behind a symmetric interface.

## Outcomes

- Production runs the Supabase path. The Firebase path still compiles and still
  handles auth, entry submission, pipeline snapshots, and retry.
- Both `src/supabase/journal.ts` and `src/store/journalStore.ts` are excluded
  from `collectCoverageFrom` — they are the impure boundary. Branch decisions
  that matter (prompt seeding eligibility, feed merging, page cursors, trial
  gating) are pushed into separate pure modules that are covered, per
  [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md).
- Because `USE_SUPABASE` is inlined at build time, flipping it requires a new
  build, not an OTA update — the OTA channel cannot change backends. See
  [008-ota-runtime-version](008-ota-runtime-version.md).

## Related

- [001-tech-stack](001-tech-stack.md)
- [005-state-management-zustand](005-state-management-zustand.md)
- [009-submit-idempotency](009-submit-idempotency.md)
- [feature-voice-journaling](../intent/feature-voice-journaling.md)
- [feature-pipeline-visibility](../intent/feature-pipeline-visibility.md)
- [feature-ifs-parts](../intent/feature-ifs-parts.md)
- [feature-people-and-mentions](../intent/feature-people-and-mentions.md)
- [idempotent-rpc](../knowledge/patterns/idempotent-rpc.md)
- [resolve-after-insert](../knowledge/patterns/resolve-after-insert.md)
- [covered-pure-helper](../knowledge/patterns/covered-pure-helper.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Accepted
- **Note**: Documented from existing implementation
