# Pattern: Idempotent RPC

## Description

A submit RPC takes a client-supplied idempotency key that is **stable across a
retry of the same work** and **unique per submission**. The server claims the key
with a partial unique index and resolves a repeat call to the entry it already
admitted, instead of creating a second one.

The shape has four parts, and all four are load-bearing:

1. A **fast-path replay lookup** placed above every side effect.
2. `insert ... on conflict (…) do nothing` with an **explicit conflict target**,
   followed by a **recovery select** for the concurrent-race loser.
3. Metered side effects (quota) moved **below** the insert, so quota is consumed
   per row actually created rather than per call.
4. An immutable admission key column — never the mutable working pointer the
   worker later clears.

## When to Use

- Whenever the client wraps a commit in a timeout it cannot cancel. A bare
  promise race gives up without cancelling the RPC or learning whether the
  transaction committed, so the client can never resolve the ambiguity on its
  own — the key is what makes a retry safe at all. See
  [inferring success from timeout](../anti-patterns/inferring-success-from-timeout.md).
- Whenever a retried call would cost money or burn a limit: a second
  transcription bill, a second trial slot, a second daily-quota slot.
- Whenever the user-visible artifact of a duplicate is unrecoverable-ish — two
  journal entries for one spoken take, both analysed, both in the feed.

## Pattern

**Choosing the key.** It must be derivable from durable state the retry still
has, and must not be regenerated on retry. Here it is
`storageObjectKey(job) = ${job.jobId}-${job.createdAt}`: `jobId` alone is a
per-app-session counter that resets on relaunch and collides across restarts;
`createdAt` is stamped once by the synchronous stop path and carried on the
persisted job, never regenerated. The same value serves as the Storage object key
for the audio path and as the submit idempotency key for the text path.

**Sending the key.** Omit the parameter entirely when absent rather than sending
`null`, so the call still matches the older RPC overload:

```ts
// src/supabase/journal.ts
const { data, error } = await supabase.rpc('submit_entry', {
  p_transcript: trimmed,
  p_audio_duration: audioDuration ?? null,
  p_prompt_id: promptId ?? null,
  ...(clientKey ? { p_client_key: clientKey } : {}),
});
```

Its doc records why the key exists at all:

```ts
/**
 * Idempotency key. `${jobId}-${createdAt}` from the persisted transcription job, so a
 * Retry of the same take sends the identical value and the server returns the entry it
 * already admitted rather than creating a second one
 * (20260729000001_submit_entry_idempotent_key).
 *
 * The 45s timeout below is a bare Promise.race with no AbortController: it cannot
 * cancel the RPC and cannot learn whether the server committed, so the client can never
 * decide this on its own — the key is what makes the retry resolvable at all.
 */
clientKey?: string,
```

**Server side.** The SQL lives in the separate `feeling-mindful-supabase` repo,
under `supabase/migrations/`. `submit_entry` gained `p_client_key` backed by a
partial unique index on `(user_id, client_submit_key)` in
`20260729000001_submit_entry_idempotent_key.sql`. The audio path had already
established the shape in
`20260724000008_submit_audio_entry_idempotent_retry.sql`, whose function body
reads:

```sql
-- NEW: idempotent replay. The client's 45s admit timeout (SUBMIT_TIMEOUT_MS, goodparts
-- src/store/journalStore.ts) is a plain Promise race that CANNOT cancel the in-flight
-- RPC, so this transaction may already have committed when the client gives up ...
select id into v_entry_id
  from public.entries
  where user_id = v_uid and audio_object_key = btrim(p_storage_path);
if v_entry_id is not null then
  return v_entry_id;
end if;

-- ...

insert into public.entries
    (user_id, transcript, audio_path, audio_object_key, audio_duration, status)
  values (v_uid, null, btrim(p_storage_path), btrim(p_storage_path),
          p_audio_duration, 'transcribing')
  on conflict (user_id, audio_object_key) where audio_object_key is not null
  do nothing
  returning id into v_entry_id;
```

Four properties that migration's header pins down, and that any new idempotent
RPC here should preserve:

- **The replay lookup has zero side effects and sits above the gate.** Re-gating
  a replay could newly reject it (the trial may have been exhausted meanwhile),
  and `trial_exhausted` is in the client's expected-gate set — which would make
  [fail-safe destructive gating](fail-safe-destructive-gating.md) delete audio a
  live entry still points at.
- **The conflict target restates the index predicate.** A partial unique index is
  not inferable from its columns alone; a bare `on conflict do nothing` would
  also swallow unrelated future constraint violations.
- **The recovery select is required, not defensive.** The fast path only catches
  the *sequential* retry — two simultaneous calls both find nothing there. Under
  READ COMMITTED the loser's insert blocks on the winner's speculative index
  entry until the winner commits, so the following select (a new statement, hence
  a new snapshot) is guaranteed to see the winner's row.
- **Uniqueness is scoped `(user_id, key)`, never the key alone.** `authenticated`
  still holds table-level INSERT on `entries` and the RLS policy checks only
  `user_id = auth.uid()`, so a global unique index would let any user insert a row
  squatting another user's future key — a permanent, targeted denial of service
  on that recording. The composite key makes the squat a different index tuple.
- **Quota moves below the insert.** Neither idempotent path reaches it, so "quota
  consumed exactly once per row actually created" is structural rather than a
  compensating decrement that has to be right about day rollover and concurrent
  increments.

## Example

The client half — deriving a key that is stable across a retry, and sending it.

The key is not minted at call time. It is derived from values stamped once and persisted on
the durable job, so a retry after a process kill re-derives the identical string:

```ts
// src/services/transcriptionQueue.ts
export function storageObjectKey(job: Pick<TranscriptionJob, 'jobId' | 'createdAt'>): string {
  return `${job.jobId}-${job.createdAt}`;
}
```

`jobId` alone is unsafe: it is a per-app-session counter that resets on relaunch, so two
unrelated takes can share one. Mixing in `createdAt` makes the key unique per submission
while staying identical across a retry of the same job.

Sending it — note the key is **omitted** rather than sent as `null`:

```ts
// src/supabase/journal.ts
const { data, error } = await supabase.rpc('submit_entry', {
  p_transcript: trimmed,
  p_audio_duration: audioDuration ?? null,
  p_prompt_id: promptId ?? null,
  ...(clientKey ? { p_client_key: clientKey } : {}),
});
```

The 3-arg and 4-arg forms are distinct signatures — the key deliberately has no default, so
neither call shape is ambiguous — and omitting the property is what selects the 3-arg form.
That is the pre-key behaviour, and the only form an un-migrated database has.

> **Shipped state.** Both halves are live. Migration `20260729000001` was applied to
> production on 2026-07-29 and both `submit_entry` overloads exist there; the client change
> landed on `main` in #184/#186. The audio path's equivalent (`audio_object_key`) shipped
> earlier by the same design.
>
> Note the deploy order this required, because it is the part that generalises: the server
> had to accept the key before any client sent it. An un-migrated database has no 4-arg
> overload, so shipping the client first would have failed every save.

## Files Using This Pattern

- `src/supabase/journal.ts` — `submitEntry` (`p_client_key`) and
  `submitAudioEntry` (the storage path doubles as the key).
- `src/services/transcriptionQueue.ts` — `storageObjectKey`, the key derivation,
  with the collision rationale in its doc.
- `src/services/recording.ts` — the drain loop passes `storageObjectKey(job)` to
  the transcribed-entry callback as the submit key, and to
  `createEntryAudioUploadUrl` as the object key.
- `src/store/journalStore.ts` — `addEntry` forwards `hooks?.clientKey` to
  `sb.submitEntry`, and its catch deliberately does not attempt client-side
  reconciliation.
- `feeling-mindful-supabase` repo, `supabase/migrations/` —
  `20260729000001_submit_entry_idempotent_key.sql` (text path, applied to
  production 2026-07-29) and
  `20260724000008_submit_audio_entry_idempotent_retry.sql` (audio path), plus the
  pgTAP suite under `supabase/tests/`.

## Related

- [Inferring success from timeout](../anti-patterns/inferring-success-from-timeout.md)
- [Bounded post-commit await](bounded-post-commit-await.md)
- [Fail-safe destructive gating](fail-safe-destructive-gating.md)
- [Durable transcription queue](durable-transcription-queue.md)
- [Resolve after insert](resolve-after-insert.md)
- [009 — Submit idempotency](../../decisions/009-submit-idempotency.md)
- [004 — Supabase over Firebase](../../decisions/004-backend-supabase-over-firebase.md)
- [Voice journaling](../../intent/feature-voice-journaling.md)

## Status

- **Created**: 2026-07-29 (Phase: Intent)
- **Status**: Active
- **Note**: Documented from existing implementation
