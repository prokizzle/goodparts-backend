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
- The app half of all three ships with the GoodParts OTA that reads `current_kill_switches`.
  Until then, `recording` does nothing. Bundles older than that OTA see `cloud_voice` off as a
  transcription outage: the edge function's 503 shows as the existing "service is unavailable"
  failure on the take.
