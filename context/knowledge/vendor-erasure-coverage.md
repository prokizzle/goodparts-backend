# Vendor erasure coverage: what each vendor holds about an account, and when it goes (GOO-902)

A deletion request is not complete while a vendor or a backup still holds the account's data with
no record of when it goes. This table lists every vendor that can hold account-linked data, built
from the code and configuration on `origin/main` on 2026-10-08, not from a vendor list. For each it
gives what is held, how long, and how it is erased: either an erasure call the drain makes
(`backend/worker/src/deletion-register.ts`, kinds in `deletion_register_artifact_kind_check`) or a
retention bound we can cite.

**Retention rule.** A figure is stated as fact only when it was read from the vendor's configuration
for our account or from our own code. Anything else is marked **unverified** with its source. Never
turn an unverified figure into a date in a response to a user: say the data is removed under that
vendor's retention, without a date (`context/compliance/deletion-response-template.md`).

GoodParts is the account app. BecomingOne, Shanks Awareness Training and Simple Rituals data is
noted where a vendor also serves them.

## The table

| Vendor | Account-linked data it holds | Retention | Erasure on account deletion | Evidence |
|---|---|---|---|---|
| **Supabase** (database, auth, storage) | All journal content, the account row, entry audio in the `entry-audio` bucket | Live rows: until deleted. **Backups: daily physical backups, 7 kept, PITR off** (verified 2026-10-08 from the project's backup list: 7 completed backups, 2026-10-02 to 2026-10-08, `pitr_enabled: false`). | `delete_account` removes the auth user; every user table cascades; leftover audio is registered as `storage_object` and erased by the drain. Backups age out (next section). | `supabase backups list --project-ref <prod>` (read-only); migrations `20260920000002`, `20261001000004` |
| **Supabase** (platform logs) | API gateway, Postgres and auth logs: request paths, IPs, user ids and session ids | **7 days** (Supabase log retention, cited in `context/compliance/breach-containment-recipes.md` § 1; **unverified** against our plan's setting) | None: logs age out | breach-containment-recipes § 1 |
| **AssemblyAI** (cloud transcription, live: the worker and the `transcribe` edge function call it) | The uploaded audio of a cloud-transcribed take, and its transcript | Transcript and upload: until deleted. For requests made from 2026-10-11, AssemblyAI starts deleting them **1 day** after the request, and its deletion can lag by hours or days: the account's Data Controls TTL covers audio and transcripts (set by Nick on 2026-10-11, GOO-1056; owner-confirmed in the dashboard, not read back by engineering, so re-check it there before a response cites it). Requests made before 2026-10-11 follow AssemblyAI's defaults, which are **unverified**: about 24–48 h for an upload and 30 days for a transcript, per its data-retention docs (one older support article says indefinite) | The drain calls AssemblyAI's delete for each registered `assemblyai_transcript` and `assemblyai_upload` | `backend/worker/src/assemblyai.ts`, `deletion-register.ts`; kinds in `20260923000010` |
| **PostHog** (product analytics, GoodParts only, consent-gated) | A person keyed by the random `analytics_id` (not the uid), and its events (no journal content). The id is per app: GoodParts' is `profiles.analytics_id`, any other app's is its row in `app_analytics_ids` (GOO-1017) | Until deleted | `posthog_person`, one row per id: the drain calls persons `bulk_delete` with `delete_events: true` | `backend/worker/src/posthog-erasure.ts:50-58`; `20261001000004`; `20261009012000` |
| **RevenueCat** | The customer keyed by the uid: subscription and purchase history; for web billing, the email | Until deleted | `revenuecat_subscriber`: the drain calls `DELETE /v2/projects/{project}/customers/{app_user_id}` | `backend/worker/src/revenuecat-erasure.ts`; `20261001000004` |
| **Stripe, Apple App Store, Google Play** (payments) | Payment and purchase records | Under each provider's own terms (**unverified**; the privacy page says they are kept under those terms) | None from us: retained by the provider | consumer-health-privacy page |
| **Amazon Bedrock** (AI analysis, us-east-1) | Prompts and outputs during a call | **None kept**: data retention mode none and model invocation logging off on our account (decision 031; configuration verified when it was set, GOO-873; **re-verify** before citing in a response) | Nothing to erase | `backend/context/decisions/031-application-level-encryption-kms.md` |
| **AWS** (worker host) | Worker container logs on the host: uid and entry ids at most, never content | Bounded by size, not time: Docker json logs `max-size=10m`, `max-file=3`, so about 30 MB, overwritten as new logs arrive | None: rotated out | `backend/worker/aws/host-release.sh:77` (`--log-opt`) |
| **AWS** (CloudTrail) | Management events (who called which AWS API), no account content | Event history: 90 days; trail `goodparts-management` to `s3://goodparts-audit-logs-063331380238/cloudtrail/`, 400 days by lifecycle rule (GOO-916, 2026-10-30) | None | AWS default plus the bucket lifecycle |
| **AWS** (S3 audit bucket, Supabase log copies) | Every Supabase log source, one gzip JSON object per UTC day under `supabase/` in `goodparts-audit-logs-063331380238`: request paths, client IPs, JWT subjects and user ids, no journal content (GOO-916) | 90 days by lifecycle rule (listed), physically erased by about day 97; survives account deletion until then, which the privacy page states ("Security and access logs: kept 90 days") | None; an erasure request is not applied to the archive | Bucket lifecycle |
| **AWS DynamoDB** `goodparts-user-keys` (decision 031, from step 6 on) | Per-user wrapped encryption keys | **Permanent tombstone by design**: deletion removes every wrapped key and leaves an item marked deleted, so no key is ever created again for that id. The tombstone holds the user id and no key material. | Tombstone write on deletion (step 14, GOO-1035); the wraps are the shredding | `backend/worker/aws/infrastructure.yaml:235-239`; `backend/worker/src/crypto/ports.ts` |
| **Sentry** (error reports) | Error reports and traces; no account id (GOO-1016), but the SDK's per-install installation id and device details | **Unverified**: 90 days per Sentry's plan documentation, as the public data-deletion page states; our organization's setting was not read | None: reports age out | GOO-1016; data-deletion page |
| **Expo** (push relay `exp.host`) | Push tokens and the completion notice (no entry id, no user id, no content) | **Unverified** | None from us | `backend/worker/src/push.ts` header |
| **Expo** (EAS Update) | Update requests: device and runtime information, a random per-install client id | **Unverified** | None | expo-updates default |
| **Apple Push Notification service** | Device tokens for Live Activities | **Unverified** | None from us | `backend/worker/src/apns.ts` |
| **Vercel** (goodparts-web) | Request logs, IPs, the OAuth and MCP routes | **Unverified** (plan dependent) | None: logs age out | `apps/goodparts-web` |
| **Google Cloud and Firebase** (`goodparts-prod`) | Cloud Run relay request logs (paths with an entry id, status); Firestore and Firebase Auth data for BecomingOne and Simple Rituals | Relay logs: **unverified** (Cloud Logging default bucket); Firestore and Auth: until deleted | Firestore and Auth: deleted from inside those apps or on request; relay logs age out | `context/compliance/breach-containment-recipes.md` § 0 |
| **Apple and Google sign-in** | The person's Apple or Google account, and the link to our app | Under each provider's own terms (**unverified**) | Apple: the `apple-revoke` edge function revokes the app's Sign in with Apple token (GOO-837; the GoodParts client step ships after the secrets are set). Google: no revoke call | `backend/supabase/functions/apple-revoke/` |
| **OpenAI ChatGPT** (connector, currently off) | Conversations in the person's own ChatGPT account | Under OpenAI's terms and the person's ChatGPT settings | None from us: the person deletes them in ChatGPT | consumer-health-privacy page |

## Backup roll-off date

Supabase keeps 7 daily physical backups and has PITR off (verified above). A row deleted at time T
is in every backup taken before T, and the latest of those backups is dropped when 7 newer daily
backups exist, about 7 days after it was taken. Backups run at a varying time of day (11:53 to
14:04 UTC in the sample), so allow one day of drift:

**Backup roll-off date = the deletion date + 8 days.**

If the backup schedule, the number kept or PITR changes, re-read the backup list and recompute this
before any response cites it. PITR on would make the window the PITR retention instead.

## Not covered here (part 2, needs migrations)

- New `deletion_register` kinds for vendors that offer an erasure API but are not yet called.
  Today every vendor with such an API that holds account data is already called. Re-check when a
  vendor is added.
- A roll-off date column on `rights_requests`, so each deletion's record stores the date the
  response quoted.
