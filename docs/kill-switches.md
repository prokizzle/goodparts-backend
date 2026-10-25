# Kill switches (GOO-1019)

GoodParts has three kill switches. Each is a row in `public.kill_switches`, and you flip it
without a release. `enabled = false` turns that feature off.

## Who can flip a switch

- Only an operator can, with an UPDATE run as `postgres`: the Supabase SQL editor, or the
  Supabase MCP `execute_sql` on project `leedktubqleobkmejral`.
- Clients cannot read or write the table.
- `service_role` can only read it, so a leaked service key cannot flip a switch.

Always set `reason`, so the next person knows why the switch is off.

## How the change spreads

- The server reads the switches on every call.
- The app reads them at launch and every time it comes to the foreground. A user who already has
  the app open picks up a flip the next time they bring it back.
- The app keeps the last value it read. If it has never read one, it defaults cloud voice to off
  and the paywall and recording to on.

## The switches

| Switch | Turn off | Turn back on | What off does |
|---|---|---|---|
| `paywall` | `update public.kill_switches set enabled = false, reason = '<why>' where app = 'goodparts' and key = 'paywall';` | the same UPDATE with `enabled = true, reason = null` | Every account gets past the 5-take free trial. `submit_entry` and `submit_audio_entry` skip the trial check, and the app skips its paywall gate. Purchases still work. Use it when the paywall or RevenueCat is broken. Old bundles are covered by the server, though they still show the paywall after 5 takes. |
| `recording` | `update public.kill_switches set enabled = false, reason = '<why>' where app = 'goodparts' and key = 'recording';` | the same UPDATE with `enabled = true, reason = null` | The app refuses new record starts and shows a short message. Takes already recorded still upload and save, because the server is unchanged. Use it when a capture bug hits devices. Old bundles keep recording. |
| `cloud_voice` | `update public.kill_switches set enabled = false, reason = '<why>' where app = 'goodparts' and key = 'cloud_voice';` | the same UPDATE with `enabled = true, reason = null` | No audio goes to AssemblyAI. The app keeps each take on the device and defers transcription, as it does offline. The `transcribe` edge function and the worker also refuse, so nothing is forwarded to AssemblyAI. That holds for old bundles too: their audio still reaches the edge function (or the long-take upload reaches storage, as usual), but is not sent on, and they show it as a transcription outage. Use it for a vendor incident. Takes transcribe after the switch is back on: the app picks them up on its next foreground, and the worker on redelivery. |

## The collection-grant gate (GOO-1020)

`collection_grant_gate` works the other way round from the three switches above: **on** turns
enforcement on. When it is on, the admit paths refuse journal text from an account with no live
collection grant of its own at the current disclosure version (`private.has_live_collection_grant`).

- It is seeded off, and it stays off until GoodParts build 100 is gone from devices. That build can
  only grant the retired version 2026-10-01, so with the gate on, every upload from it would be
  refused.
- Turn it on: `update public.kill_switches set enabled = true, reason = '<why>' where app = 'goodparts' and key = 'collection_grant_gate';`
- Turn it off: the same UPDATE with `enabled = false`.
- Never delete the row. `private.feature_enabled` reads a missing row as on, so deleting it would
  turn enforcement on.
- What reads it when it is on:
  - The admit RPCs `submit_entry_sealed`, `submit_audio_entry`, `import_entries_sealed`,
    `create_visit_sealed` and `reanalyze_entry` refuse with `collection_grant_missing` (P0001).
  - The edge functions `transcribe`, `suggest-part-names`, `recall-answer` and `embed-query` answer
    403 `collection_grant_missing`, through `public.collection_grant_refused`. Edge functions deploy
    by hand, so they read it only once deployed.
- **Deploy order:** deploy those four functions only after the migration that adds
  `public.collection_grant_refused` (`…_collection_grant_refused_rpc.sql`) has applied in
  production. Each function asks it on every request and fails closed. Without it, every
  transcription, name suggestion, recall answer and query embedding answers 503
  `collection_gate_unavailable`. Check before deploying (expect one row):
  `select 1 from pg_proc where proname = 'collection_grant_refused' and pronamespace = 'public'::regnamespace;`
- Turn it on only once the app waits for its grant before uploading (GOO-1020 part B) and
  build 100 is gone. Before that, an app that has not yet sent its grant is refused.

## The claim's fold after the rekey (GOO-1132)

`claim_fold_after_rekey` decides who folds a claimed anonymous account's parts and persons into the
claimer's. **Off** (the seed): `claim_anonymous_data` folds them in SQL on the plaintext names, as
it always has. **On**: the claim re-owns them unfolded and lists them in
`private.claim_folds_pending`, and the worker folds them after the claim rekey, from the opened names.

- Turn it on only with step 15 (GOO-1036), in the rollout that drops
  `parts_user_id_canonical_name_key` and `persons_user_id_canonical_name_kind_key`. While those keys
  exist, every claim where both accounts have the same part, or the same person of the same kind,
  fails with 23505.
- Turn it on: `update public.kill_switches set enabled = true, reason = '<why>' where app = 'goodparts' and key = 'claim_fold_after_rekey';`
- A missing row reads as off, unlike the other switches, because the SQL fold is the safe fallback.
- Turning it off changes only what new claims do. Folds already in `private.claim_folds_pending`
  still run in the worker, so each source's rekey can finish and its key be shredded (Nick, GOO-1132).
- Until the worker runs the fold, a part both accounts had shows twice (decision 031, accepted cost).

## Checking the state

```sql
select app, key, enabled, reason, updated_at from public.kill_switches order by app, key;
```

## Rollout status

- The migration (GOO-1019, PR A) makes the `paywall` switch work on the server.
- The `transcribe` edge function and the worker (PR B) make `cloud_voice` work on the server.
  - The edge function answers 503 `cloud_voice_paused` before any upload. It also does this when
    it cannot read the switch, because `cloud_voice` is the safety switch.
  - The worker holds each long take: it re-sends the message every 5 minutes without spending
    delivery attempts.
- The app half of all three (GOO-1019, app) ships with the GoodParts OTA that follows its merge.
  - The app reads the switches at launch, on every foreground and on reconnect, and keeps the
    last values it read.
  - `recording` off refuses new starts with a short message.
  - `paywall` off skips the app's trial gate.
  - `cloud_voice` off holds each cloud take on the phone as "Transcription paused". The app also
    holds a take on the edge function's 503, and sends the held takes once it reads the switch as
    on again. The 503 also comes from a failed switch read in the edge function, so the app reads
    the switch again 30 s, 2 min and 10 min later rather than waiting for the next foreground.
  - Until a device runs that OTA, `recording` does nothing on it. Older bundles see `cloud_voice`
    off as a transcription outage: the edge function's 503 shows as the existing "service is
    unavailable" failure on the take.
