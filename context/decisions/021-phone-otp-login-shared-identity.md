# 021 — Phone (SMS OTP) login and one identity across the apps

**Status: Accepted 2026-09-30 — all recommendations accepted by Nick; legal positions Q1–Q7 adopted and residual risk accepted by the owner (GOO-831); launch gated on verified build/contract work (GOO-831).**

**D1's shared identity is subject to the outcome of GOO-853 (per-app token scoping spike, options a/b/c, Nick's choice), which may revise D1.** Today every app's session can read and write another app's rows for a shared uid (same user, cross-app), so the Stage 2 shared-identity work cannot start until GOO-853 is decided and built. GOO-853 has since been decided: [022](022-app-scoped-sessions.md) (accepted 2026-09-30) chose option (a), which keeps D1. Its build (GOO-854–GOO-858, BOI-24, SAT-121, SIM-236) has not started, so Stage 2 still waits on it.

This came out of spike GOO-822, written 2026-09-30. Nick accepted every recommendation, D1–D17, the same day. The spike itself built nothing and wrote nothing to production auth, the Supabase dashboard, Firebase or Twilio. Since then three fixes it found have merged: the claim carries Shanks history (GOO-827, #722), the delete dialog names every app (GOO-849, #727), and Shanks uses the App Store Connect bundle ID (SAT-120). The rest is filed as follow-ups (see the end of this doc).

Phone login does not go live for real users until the [SMS launch gate](#compliance-and-the-sms-launch-gate) (GOO-831) passes. That gate replaces the "counsel sign-off" the proposal first asked for. The review is owner-led, with an AI compliance reviewer (the goodparts-4b session) and no attorney. **Nothing in this ADR is legal advice.**

The evidence comes from three places:
- code on `origin/main`, re-read on 2026-09-30
- primary vendor docs, fetched on 2026-09-30
- a local Supabase stack, torn down afterwards

The owner's calls are numbered **D1–D17** under [Decisions](#decisions-accepted-by-nick-2026-09-30). Everything else is the spike's recommendation, now accepted with them. The reasoning is written down so a later change can keep it or reverse it knowingly.

Where a recommendation is the spike's own judgement and has no source, the doc says so. That applies to D12c, D12e and the toll-free lead time.

This ADR is numbered 021 because 020 (suggest-only import sources) was the latest on `main` when it was written. 022 (app-scoped sessions) followed it and answers its token-scoping gap.

## The spike's seven questions, answered

These are the spike's questions, S1–S7. "Q1–Q7" elsewhere in this ADR means the adopted legal positions.

| Spike question | Question | Short answer | Section |
|---|---|---|---|
| S1 | Can Supabase Auth do phone OTP? | Yes, with a native provider (`twilio_verify`, accepted) or a Send SMS hook. Confirmations must be on first. | §2, §3, §8 |
| S2 | Can the apps share one login? | They already do for Apple and Google, and phone login makes it unavoidable, because GoTrue allows one phone per project. Per-app isolation inside the one project comes from app-scoped sessions (022). | §1 |
| S3 | What does linking and collision handling look like? | Anonymous → phone keeps the uid. A collision goes through the GOO-750 merge claim. Of the three gaps found, `shanks_*` is fixed (GOO-827); BecomingOne (BOI-21) and the error key (GOO-843) remain. | §2 |
| S4 | Provider and cost? | Verify ≈ $0.058 per OTP sent. On Twilio's Verify sender route there is no customer A2P 10DLC Brand or Campaign registration. A hook plus toll-free ≈ $0.021, but it needs toll-free verification. | §3 |
| S5 | Abuse controls? | Country allowlist, Fraud Guard, the project SMS bucket, cooldowns and a spend cap. CAPTCHA is deferred, against Supabase's own advice, because it would break anonymous sign-in; the compliance review marks that Revisit. | §4 |
| S6 | Firebase migration and store-build order? | Only Simple Rituals (SR) has Firebase users: a lazy claim verified on the server, shipped in a store build. BecomingOne and Shanks go Supabase-only before their first release. | §5 |
| S7 | UX, App Store and web/MCP? | Phone doesn't satisfy 4.8 in place of Apple. Single-field OTP entry. The consent page needs a phone path for existing accounts only, with identical responses for known and unknown numbers. | §6, §7 |

## Context

GOO-822 asks two questions:
- Can Supabase Auth offer phone OTP login?
- Can the four apps on this backend share one login?

How each app signs in today (`origin/main`, 2026-09-30):

| App | Auth backend | Methods | Shipped? |
|---|---|---|---|
| GoodParts | Supabase | Anonymous first, then Apple (iOS) or Google through `linkIdentity` or `signInWithIdToken`. Collisions go through the merge claim (GOO-750). | Yes |
| BecomingOne | Supabase **and** `@react-native-firebase/auth`, chosen by `USE_SUPABASE` (`src/supabase/config.ts:15`). Every EAS profile pins `EXPO_PUBLIC_USE_SUPABASE` to `"false"` (`eas.json:21,35,52`). | Anonymous, Apple, Google | No. ASC 1.0 is `PREPARE_FOR_SUBMISSION`. |
| Shanks Awareness | Supabase at runtime (`USE_SUPABASE` is forced true for catalog `shanks`). It still imports BecomingOne's `src/firebase/auth` and links `@react-native-firebase/*`. | Apple only | No. ASC 1.0 is `PREPARE_FOR_SUBMISSION`. |
| Simple Rituals | Firebase Auth on `goodparts-prod` (JS SDK, AsyncStorage persistence, `src/firebase/config.ts:46`) | Anonymous; optional Apple through `OAuthProvider`, revoked through `simpleRitualsAppleRevoke` | Yes. 1.0.0 (build 24, runtime `40c58aba`) and 1.0.1 (build 26, runtime `ffe7ad89`) are `READY_FOR_SALE`. 1.0.2 is in flight (SIM-229). iOS only: SR is not on Google Play (D14c). |

Backend state:

- `backend/supabase/config.toml` (`origin/main`):
  - `[auth.sms] enable_signup = false` and `enable_confirmations = false`
  - `max_frequency = "5s"`
  - no test OTPs; the template is `"Your code is {{ .Code }}"`
  - `[auth.sms.twilio] enabled = false`
  - locally, `enable_anonymous_sign_ins` and `enable_manual_linking` are both false
- **Production is different.** Nick read the hosted auth settings on 2026-09-30 (D14e):
  - `external_phone_enabled = false`, and no Twilio SIDs are set
  - `sms_autoconfirm = false`, so SMS confirmations are effectively **on** in production. The repo's `config.toml` said `enable_confirmations = false` until GOO-828 set it to `true` and added the guard
  - `rate_limit_sms_sent` 30 an hour, `sms_max_frequency` 5 s, `sms_otp_exp` 60 s, `sms_otp_length` 6
  - CAPTCHA (Turnstile) off; manual linking on; anonymous sign-ins limited to 30 an hour
- One Supabase project serves GoodParts, BecomingOne and Shanks. Per-app data is separated by **table**, not by an app column: BecomingOne has `reflections` and `meditation_sessions`, and Shanks has the `shanks_*` copies ([014](014-separate-meditation-catalogs.md)).
  - Every per-user table has owner RLS on `user_id` and `ON DELETE CASCADE` to `auth.users`.
- GoodParts holds health-adjacent data. `apps/goodparts-web/context/decisions/009-regulated-data-classification.md`:
  - treats Washington's My Health My Data Act (MHMD) as always applying, with separate consent for collection and for sharing, and an accurate list of recipients
  - treats the FTC Health Breach Notification Rule (HBNR) as possibly applying (GOO-654, GOO-666, GOO-667)
- Under MHMD, consumer health data includes "data that identifies a consumer seeking health care services" (RCW 19.373.010(8)(b)(xii), <https://app.leg.wa.gov/RCW/default.aspx?cite=19.373.010>, re-checked 2026-09-30). Under adopted position Q1, a phone number linked to GoodParts, BecomingOne or Shanks is therefore consumer health data.
- **Connecticut** is added to the applicability list alongside MHMD and HBNR. The CTDPA amendments (PA 25-113), effective 2026-07-01, cover any business that processes sensitive data, whatever its size, and consumer health data is sensitive data (goodparts-4b's review, below). Sources for CT, HBNR, NIST and the other laws cited are in "Applicable law and standards".

## Proposal

### 1. Identity model: one shared identity, app-scoped data

**Accepted:** one `auth.users` row per person across GoodParts, BecomingOne, Shanks and, once it has migrated, Simple Rituals. Data, consent, withdrawal and deletion are then scoped per app on top of that identity. Sessions are scoped per app too, by 022.

- Per-app phone identities can't be built in one project (see below).
- D1's shared identity is subject to the outcome of GOO-853 (per-app token scoping spike, options a/b/c, Nick's choice), which may revise D1. 022 chose (a) and kept D1; had it chosen (b), separate Supabase projects, D1 would have been reversed.

Why one shared identity:

1. **It is already shared.**
   - The BecomingOne backend spec makes `auth.users.id` the cross-app join key on purpose (`apps/becomingone/docs/supabase-backend-spec.md:147`).
   - Google's `sub` is global.
   - Apple's `sub` is **team-scoped** (D14d, verified). Apple's "Bringing new apps and users into your team" (<https://developer.apple.com/documentation/signinwithapple/bringing-new-apps-and-users-into-your-team>) calls it a "team-scoped identifier" and says to "avoid exposing the user identifier to a different team to prevent correlation of a user across teams". Apple also says the identifier "remains unique and static for your developer team" (<https://developer.apple.com/documentation/signinwithapple/receiving-a-users-identity-token>, fetched 2026-09-30).
   - So one Apple ID has the same `sub` in every app in team ABCDE12345, whether or not the App IDs are grouped, and anyone who uses Apple or Google in two of the apps already ends up on one uid.
2. **GoTrue allows one phone number per project.** Measured: `updateUser({ phone })` with a number another user holds returns 422 `phone_exists`, and an OTP sign-in to that number lands on the existing uid. Phone login therefore joins app accounts into one person, whatever we decide.
3. **Nothing in Supabase Auth scopes a phone identity by app, and no request carries the app.**
   - The Send SMS hook payload is `{ user, sms: { otp } }` with no app or client field (<https://supabase.com/docs/guides/auth/auth-hooks/send-sms-hook>, fetched 2026-09-30).
   - There is one `[auth.sms] template` per project.
   - The custom access-token hook gets no client identifier either. **Correction (022):** the spike concluded from this that app-scoped tokens were impossible. They are not. The hook runs on every issue and refresh and can read tables, so it can stamp an `app` claim from a server-side session-to-app binding recorded at sign-in from evidence the other apps can't produce.
4. **Separate projects are not the only isolation (corrected by 022).** They remain the hardest isolation and cost a migration: BecomingOne and Shanks already live in this project and share one client service through a table map (014). 022's option (a) gives per-app isolation inside the one project instead.

**Privacy risks of a shared identity.** D1 had to weigh these. The first is addressed by 022 once built; the others by D13, D17 and the launch gate.

- **Session blast radius (measured in 022).** A session from any app carries the same `sub`, and owner RLS is keyed only on `user_id`. For one uid, a BecomingOne session creates GoodParts journal entries through `submit_entry`, reads the journal, and reads, writes and deletes `entry-audio`; a GoodParts session reads and deletes BecomingOne reflections. This is already true for shared Apple and Google users; phone login makes it routine.
  - A leaked or stolen token from the less-hardened meditation apps is then a GoodParts health-data exposure. Under HBNR, unauthorized access is presumed to be acquisition.
  - It is launch-gate auto-reject criterion 1. It was the token-scoping finding filed as GOO-853 (compliance requirement #18). 022 decided (a): server-side app evidence, an `app` claim and RESTRICTIVE policies, with every SECURITY DEFINER RPC guarded, because RPCs bypass RLS. Enforcement is GOO-857, the point where criterion 1 can be verified.
  - **D1's shared identity is subject to the outcome of GOO-853 (per-app token scoping spike, options a/b/c, Nick's choice), which may revise D1.** The outcome kept D1, but Stage 2 cannot start until that build lands.
- **Recycled phone numbers.** US carriers reassign numbers; the FCC runs a Reassigned Numbers Database for that reason (<https://www.fcc.gov/reassigned-numbers-database>, fetched 2026-09-30). Whoever next holds a number can complete an OTP sign-in and land in the previous holder's account, including their GoodParts journal. SIM swap gives the same result.
  - This matters most when phone is the account's only method.
  - D17 (accepted) sets the policy: phone is never an account's only method in GoodParts, and the step-up check is enforced **server-side** (GOO-839).
- **Processors.** The SMS provider receives every phone number and the time of each login. It must be named as a recipient in the privacy policy and `subprocessors.json`, and covered by a signed data processing agreement with no own-use clause, before any number is sent (MHMD's accurate recipient list, per 009; launch-gate item 3 and auto-reject criterion 2; GOO-840, GOO-666).

Before phone login makes shared uids common, the changes below, plus a brand-neutral OTP text, are prerequisites, not later work:

- **Deletion becomes per app, with a global option** (D2, GOO-835).
  - `delete_account()` deletes the `auth.users` row (`20260920000002_deletion_register.sql:71`). The cascade reaches BecomingOne's `reflections` and `meditation_sessions` and every `shanks_*` table.
  - **Today's `delete_account` reaches only Supabase.** BecomingOne and Simple Rituals production builds still store their data in Firebase `goodparts-prod`, which `delete_account` does not reach. The GoodParts dialog (GOO-849, #727) therefore names the other apps' data only as "saved to this account" and tells the user that data those apps keep in their own storage must be deleted in that app. Per-app and global deletion across both backends is GOO-835.
  - Fix:
    - add `delete_app_data(p_app)`
    - keep a global "delete my whole account" option that names every app; an unscoped request means everything, including backups, auth logs and processors such as Twilio
    - give BecomingOne and Shanks in-app deletion (Guideline 5.1.1(v)); neither calls any delete RPC today (BOI-22, SAT-118)
  - Built (GOO-835, `20261002000006`): `delete_app_data(p_app)` deletes one app's rows and keeps `auth.users` and every shared row (profiles, rate limits, store events, withdrawals, claimed ids, consents, security notice acks, rights records, the erasure register and inbox, merge claims). `account-deletion-scope.json` is the assignment, and `delete_app_data_covers_every_account_table_test.sql` fails on any per-user table no app or the account owns. Connector tokens are refused (42501).
  - Vendor erasure on a per-app GoodParts delete: AssemblyAI transcripts and leftover audio are registered for the drain, as `delete_account` does. The PostHog person and the RevenueCat subscriber are **not** erased: the app caches the analytics id for the session and PostHog's SDK keeps the identified id, so the person would be recreated; the RevenueCat subscriber is the account's purchase history and entitlement, and erasing it would break restore while the store keeps billing. Both go with `delete_account`. Revisit PostHog when a per-app UI exists and can reset the id.
  - No evidence row: as with `delete_account`, `rights_requests` stays operator-written. Firebase data is not reached (BOI-22, SAT-118, SIM-232).
  - The operator's door is `operator_delete_account` (GOO-895, `20261002000010`), service_role only, never the dashboard's Delete user. It and `delete_account` share `delete_account_core` (lock, residue, `llm_calls`, delete), so the two cannot drift. It records the deletion on the request as `rights_requests.deletion_executed_at` and never sets the outcome: the request is answered only after the vendor check (GOO-654-LAUNCH.md), so a `fulfilled` written at deletion time would claim a completion that has not happened.
  - In-flight work: a post-enrichment run already past the queue purge would otherwise write a forecast, memory, insights, prompts or `llm_calls` derived from the deleted journal, since the account (and so the `auth.users` FK that stops it under `delete_account`) survives. The worker fences each of those writes: under `lock_account_for_write`, and only while the run's entry still exists under the user (`stages/entry-alive-fence.ts`). Effective from the next worker deploy. Not fenced: an in-flight `seed_prompts` run, which writes onboarding prompts from its message, not from the journal.
  - The shared profile keeps the account's quota and trial counter; its GoodParts-only markers (`prompts_seeded_at`, `last_forecast_notified`) are reset so a returning user is onboarded again.
  - What a per-app GoodParts delete leaves, which any per-app copy (this app's, BOI-22, SAT-118, SIM-232) must generate from rather than say "all of your GoodParts data": GoodParts analytics events in PostHog, consents granted for `goodparts`, the profile's quota and trial counter, and GoodParts residue in `deletion_register` until the drain erases it. `residue` in the result counts only the app's own registered copies (audio, AssemblyAI), never the account-level vendor records.
- **ChatGPT connector tokens are refused outside the GoodParts journal** (D4, GOO-834). Inferred from code when this ADR was written; measured and fixed since (2026-10-02, `20261002000004`). Inside the journal, RLS admits a connector token only while its OAuth session is live: a disconnected token is refused at once on every client-reachable per-user table in `public` and on storage objects, not at `exp` (`app_simplerituals` is unexposed today and not yet covered) (GOO-935, `20261002000015`). SECURITY DEFINER RPCs bypass RLS, so every client-callable one now refuses a disconnected token itself: `refuse_dead_connector()` is its first declaration (GOO-937, `20261002000016`), pinned per function by `connector_definer_liveness_test.sql`. A global PostgREST pre-request hook was rejected: one fault in it would take the API down for every app.
  - The connector's credential is an ordinary `authenticated` JWT carrying `client_id` (`20260918000001_oauth_clients_never_readmit.sql:16-21,79`).
  - The BecomingOne and Shanks per-user tables have owner-all RLS, and no policy anywhere was restrictive.
  - For a shared uid, a GoodParts connector token could therefore read and write that user's BecomingOne and Shanks rows. The MCP consent never covered that.
  - Measured on a scratch stack with a token minted through the real authorize, consent and `/oauth/token` flow: select, insert, update and delete all succeeded on all four tables. Password and anonymous sessions carry no `client_id`; the connector's access token does, keeps it on refresh, and its refresh token is refused by `/auth/v1/token`, so it cannot be exchanged for a session-shaped token.
  - Fix (GOO-834): a RESTRICTIVE policy `<table>_no_oauth_client`, FOR ALL TO authenticated, USING and WITH CHECK `(select auth.jwt() ->> 'client_id') is null`, on `reflections`, `meditation_sessions`, `shanks_reflections` and `shanks_meditation_sessions`. After it, the connector reads and changes 0 rows and its inserts fail 42501; app sessions are unchanged. pgTAP: `connector_tokens_refused_on_meditation_tables_test.sql`.
  - Not closed by RLS: SECURITY DEFINER functions. `claim_anonymous_data` is the only one that touches these tables (it needs a merge-claim token and returns nothing from them). Client-callable definer RPCs over deletion, consent and rights (`delete_account`, `withdraw_account_processing`, `grant_consent`, `revoke_consent`, `submit_rights_request`, `ack_security_notice`) also accept a connector token today. 022's RPC guards (GOO-857) are where those close.
- **Consent and withdrawal get an app dimension** (D3, GOO-836).
  - `processing_withdrawals` is keyed by uid, with only the scopes `collection` and `optional_sharing` (`20260920000020_processing_withdrawals.sql:57`). Only GoodParts' admit paths enforce it.
  - Cloud consent is keyed by uid (`apps/goodparts/context/decisions/003-cloud-transcription.md:157`).
  - MHMD wants separate consent per purpose, and a withdrawal made in GoodParts must not be ambiguous for the other apps.
  - Under Q7, withdrawal takes effect immediately on every processing path: the 60-minute token window is removed. `claim_anonymous_data` must also carry the anonymous account's withdrawal rows (GOO-829).
  - Built (GOO-836, `20261002000008`): `processing_withdrawals.app` (default `goodparts`, the registry CHECK), one active episode per `(uid, app, scope)`. The old signatures mean GoodParts (`has_withdrawn_processing(uuid, text)`, `withdraw_account_processing(text)`, `reinstate_account_processing(text)`, `current_processing_withdrawals()`, `active_processing_withdrawals(uuid)`), so every GoodParts gate, the worker, the connector and shipped bundles ignore other apps' withdrawals; overloads take `p_app`, and `withdraw_processing_all_apps(scope)` writes one row per app. The operator path names an app or `all` (an unscoped email is `all`). BecomingOne and Shanks tables refuse INSERT and UPDATE while their own app's collection is withdrawn (restrictive `<table>_{insert,update}_collection_withdrawn`); SELECT and DELETE stay open. The consent ledger stamps and refuses per app, and the claim carries `app`. `delete_app_data` deletes no consent or withdrawal row: deleting a withdrawal would lift that app's gate. pgTAP: `withdrawals_by_app_test.sql`.
  - Not closed by GOO-836: Simple Rituals withdrawals are recorded but have no Supabase gate (its data is in Firebase, follow-up on SIM); BecomingOne TestFlight build 30, the last build without BOI-42, has an unconfirmed backend. It was most likely built with `EXPO_PUBLIC_USE_SUPABASE=true` (the EAS `production` variable was created at 2026-10-08 07:56Z; the build started at 08:19Z), which sends its reflections and sessions to the Supabase tables these policies already gate. Production held 0 rows in both on 2026-10-17. Because that is unproven, a `becomingone` or `all` withdrawal still stops its Firestore sync by hand as a precaution until build 30 expires (2027-01-06) or is retired (GOO-654-LAUNCH.md's procedure). Builds with BOI-42 (31 onward) keep reflections and session history on the phone and write to neither backend, so no Firestore gate is needed for them (BOI-31); the self-service doors `withdraw_processing_all_apps` and `withdraw_account_processing(scope, 'simplerituals')` record a withdrawal nothing enforces or reports to an operator, so no client may offer them for a Firebase-backed app until that gate exists or the call also files a rights request; the worker confirms only GoodParts episodes, so other apps' `effective_at` stays null; BecomingOne and Shanks clients get a raw 42501 (UX follow-ups on BOI and SAT); `p_app` is client-supplied until GOO-857; Q7's 60-minute token window outside MCP is tracked on its own.
- ~~**Cross-app linking needs explicit, separate consent at link time** (Q2, GOO-850), including for existing users who sign in to a second app.~~ **Amended by [037](037-no-cross-app-data-use.md)** (Nick, 2026-10-08, recorded 2026-10-30): the apps share a sign-in but use no data across apps, so there is no link-time step. Consent is asked, per (uid, app) in the consent ledger and checked on the server, before any future feature uses one app's data in another.
- **Enumeration: identical responses** (Q3, GOO-841). See §4.
- **The OTP text is brand-neutral** (D6).
  - A lock-screen preview reading "Your GoodParts code" tells anyone holding the phone that the number belongs to someone using a mental-health app. It tells the SMS provider and the carrier the same.
  - One template serves every app. Accepted text: `Feeling Mindful code: 123456`.
- **Sessions are app-scoped** (022, GOO-854–GOO-858).

### 2. Linking and collisions

Everything here was measured on the local stack with test OTPs (§8) unless marked otherwise. **None of it was run against `twilio_verify`.** Whether the `phone_change` path verifies correctly through Verify's check is untested, and it needs an owner-run test in a non-production project (GOO-833).

| From | To | How | Result |
|---|---|---|---|
| Anonymous | new phone | `updateUser({ phone })`, then `verifyOtp({ type: 'phone_change' })` | Same uid, `is_anonymous = false`, `phone` identity added. No data moves, as with `linkIdentity`. Verifying with `type: 'sms'` fails with 403 `otp_expired`, so clients must send `phone_change`. |
| Anonymous | phone already registered | `updateUser` returns 422 `phone_exists` **before** any SMS is sent. A pending, unconfirmed signup gives the same result. | Use the GOO-750 path: call `create_merge_claim()` while still anonymous, then `signInWithOtp` + `verifyOtp({ type: 'sms' })` (lands on the existing uid), then redeem `claim_anonymous_data`. |
| Apple/Google account | phone | `updateUser` + `phone_change` | Same uid, identities `[apple or google, phone]`. Tested with an email user standing in for Apple; real Apple tokens were not tested. A user has one phone column, so a second number replaces the first. |
| Phone account | Apple/Google | `linkIdentity` with an id token | Works. If that Apple ID already belongs to another *permanent* uid, the result is `identity_already_exists`. There is no merge, by design, because `create_merge_claim` refuses non-anonymous callers (D5). |

`claim_anonymous_data` needs **no change for phone**. It checks `auth.uid()`, the 24-hour `merge_claim_ttl` (GOO-750) and `is_anonymous` at redeem time, and it doesn't care which provider was used.

The spike found three gaps:

- **Shanks tables were not moved. Fixed** (GOO-827, #722): the claim now carries `shanks_reflections` and `shanks_meditation_sessions`, and a pgTAP test holds every table with a foreign key to `auth.users` to either moved or explicitly excluded.
- **BecomingOne drops anonymous data on a collision** (BOI-21).
  - Its Supabase upgrade path falls back to `signInWithIdToken` on `identity_already_exists` with no claim (`apps/becomingone/src/supabase/auth.ts:152-170`). The same would happen on `phone_exists`.
  - Its Firebase path drops data the same way (`src/firebase/auth.ts:139-143`).
- **GoodParts catches `phone_exists` by accident** (GOO-843). `isIdentityAlreadyLinked` (`apps/goodparts/src/supabase/auth.ts:485-491`) checks only `code === 'identity_already_exists'`. It catches `phone_exists` only because the message regex `/already.*(linked|registered|exist)/i` happens to match. Key it on the error code instead.

**Security prerequisite, measured.** With `[auth.sms] enable_confirmations = false`, which is what `config.toml` has, `updateUser({ phone })` sets `phone_confirmed_at` at once, with no OTP.
- Any session, anonymous included, can then claim a number nobody has registered yet.
- The real owner's later OTP sign-in then lands in that account.
- A number claimable in production without an OTP is launch-gate auto-reject criterion 3.

**Confirmations must be on, locally and in production, before any SMS provider is enabled.** Production has `sms_autoconfirm = false`, which means confirmations are on (D14e, re-read 2026-10-02). GOO-828 set `[auth.sms] enable_confirmations = true` in `config.toml`, and `backend/scripts/check-auth-config.mjs` fails CI whenever it is anything else, whether or not SMS signup or a provider is on (compliance req 20 tightened the original "only while SMS is on").

- The two are set separately. Merging `config.toml` does not change production's auth settings: the Supabase GitHub integration deploys migrations, functions and Storage buckets to production and ignores the `[auth]` tables, and this file has no `[remotes]` block. Production's auth values (site URL, Apple, OAuth server, manual linking, anonymous sign-ins) differ from the file in twelve places (2026-10-02), which a sync from this file would have overwritten. So the guard holds the repo and local stacks; production's value is checked by reading `GET /v1/projects/{ref}/config/auth` (`sms_autoconfirm` must be `false`), which GOO-838 owns.

### 3. Provider and cost

**Accepted: Supabase's native `twilio_verify` provider at launch** (D7). Move to a Send SMS hook sending through Twilio Programmable Messaging on a verified toll-free number only if volume passes about 10k OTPs a month and the savings pay for the work.

Why Verify:
- **It avoids US sender registration (D7/D10 correction, verified).** Twilio's A2P 10DLC page (<https://www.twilio.com/docs/messaging/compliance/a2p-10dlc>, fetched 2026-09-30) says: "If you're only using 10DLC numbers to send user verification text messages, you can use Twilio Verify rather than registering for A2P 10DLC."
  - With native `twilio_verify` there is **no customer Brand or Campaign registration**, so most of the 30–90 day lead time the spike first counted goes away.
  - EIN-backed registration applies only to a **custom sender**. A 10DLC number needs Brand and Campaign registration. A toll-free sender needs toll-free verification with a 9-digit EIN, and from 2026-09-15 new submissions also need separate privacy-policy and terms URLs.
  - GOO-830 is rescoped accordingly ("Confirm Twilio Verify's sender route needs no customer A2P registration (register only for a custom sender)") and lowered to Medium.
  - Source synthesis: `~/repos/feeling-mindful/reports/sms-otp-carrier-legal-trun_e00dc973a9.md`.
- **Fraud Guard is on by default** for Verify, at the **Standard** level. The levels are Basic, Standard and Max (<https://www.twilio.com/docs/verify/preventing-toll-fraud/sms-fraud-guard>, fetched 2026-09-30).
- **Verify Geo Permissions** give a per-country allowlist with no code of ours (<https://www.twilio.com/docs/verify/preventing-toll-fraud/verify-geo-permissions>).

The downsides:
- It costs roughly 3× plain SMS per OTP.
- **A hook and Verify can't be combined through Supabase.**
  - With the hook enabled, Supabase generates the code itself and never calls Verify's check (supabase/auth `internal/api/verify.go`: `if !config.Hook.SendSMS.Enabled && config.Sms.IsTwilioVerifyProvider()`).
  - Verify with custom codes bills per attempt, not per success.
  - Fraud Guard supports custom codes only at Standard or Max (same Fraud Guard page).
- **Twilio is a processor of consumer health data** under Q1. D7 holds only with an executed DPA with no own-use clause, and with Twilio listed in the policy and `subprocessors.json` (GOO-840, GOO-666), a deletion path (GOO-835), and the HBNR §318.3(b) notice that Q1 and Q4 now require (GOO-667).

Other providers:
- Supabase's docs list MessageBird (now Bird), Twilio, Vonage and TextLocal (community-supported) (<https://supabase.com/docs/guides/auth/phone-login>, fetched 2026-09-30). `twilio_verify` appears in the provider list in `config.toml`. The Send SMS hook covers anything else.
- WhatsApp as a channel works only through Twilio or Twilio Verify (same page).
- Bird lists US SMS at $0.0035 per message plus carrier fees (<https://bird.com/sms-api/pricing/us>; not re-checked 2026-09-30).
- Vonage publishes no per-message price; pricing is through sales.
- Phone login is billed as ordinary MAU. The $75/month Advanced MFA Phone add-on applies only to phone MFA (<https://supabase.com/docs/guides/platform/manage-your-usage/advanced-mfa-phone>).

**Unit prices** (Twilio list prices; US and Verify re-checked 2026-09-30, other countries from pages dated 2026-09-26 to 2026-09-30):

| Destination | Per SMS | Source |
|---|---|---|
| US | $0.0083 + carrier fee (T-Mobile, Verizon, US Cellular $0.0045; "all other carriers" $0.004) ≈ $0.0123–0.0128 | <https://www.twilio.com/en-us/sms/pricing/us> |
| Canada | $0.0083 + $0.0067–0.0087 carrier fee | …/sms/pricing/ca |
| UK | $0.056 | …/sms/pricing/gb |
| France | $0.0798 (+ $0.025 SMS pumping protection on Messaging) | …/sms/pricing/fr |
| Germany | $0.112 | …/sms/pricing/de |
| Australia | $0.0515 | …/sms/pricing/au |
| India | $0.0832 (needs TRAI DLT sender registration) | …/sms/pricing/in |
| Verify, on top of SMS | $0.05 per **successful** verification. SMS attempts are always charged. Twilio's pages disagree on the US Verify SMS fee: $0.0079 on the pricing page, $0.0083 on the use-case page. It is also unclear whether carrier fees pass through. | <https://www.twilio.com/en-us/verify/pricing>, <https://www.twilio.com/en-us/use-cases/user-verification-identity> |
| Every failed message | + $0.001 | US pricing page |

Programmable Messaging's SMS pumping protection is free in the US and Canada (<https://www.twilio.com/docs/messaging/features/sms-pumping-protection-programmable-messaging>).

**Monthly estimate.** These are the spike's estimates, not quotes. Assumptions:
- one "OTP" means one SMS sent
- traffic is 85% US, 5% CA, 5% UK and 5% other countries at about $0.08
- 80% of sends end in a successful verification (about 1.2 sends per login)
- list prices, before volume discounts
- on Verify, a blended SMS fee equal to Messaging's (the conservative choice, given the discrepancy above)

| OTPs / month | Verify, all-in (≈ $0.058 / OTP) | Hook + toll-free (≈ $0.021 / OTP + ≈ $3–12 fixed) | Plain SMS only (floor) |
|---|---|---|---|
| 1k | ≈ $58 | ≈ $25–35 | ≈ $18 |
| 10k | ≈ $580 | ≈ $215 | ≈ $180 |
| 100k | ≈ $5,800 | ≈ $2,070 | ≈ $1,800 |

For US-only traffic, a *completed* login costs about $0.065 on Verify and about $0.015 on the hook path. The worst-case cost of an attack depends far more on the country allowlist than on the provider (§4).

**US registration lead times** (only for a custom sender, that is the hook path under D7(b); none on Verify's route):

- **Toll-free verification**
  - Free. Needs a 9-digit EIN, and from 2026-09-15 separate privacy-policy and terms URLs.
  - Messages from unverified or pending toll-free numbers to the US and Canada have been blocked since 2024-01-31 (<https://www.twilio.com/en-us/changelog/messaging-on-u-s--toll-free-phone-numbers-pending-verification-i>, re-checked 2026-09-30).
  - Twilio publishes no firm review time. Plan on 1–2 weeks. **This is the spike's estimate, with no source.**
- **10DLC**
  - Brand and Campaign registration. Fees: $4.50 brand fee, $15 campaign vetting, then $1.50–$10 a month per campaign (effective 2025-08-01, <https://help.twilio.com/articles/1260803965530>; not re-checked).
  - Vetting time is quoted as "up to 5 business days" in one article (<https://help.twilio.com/articles/11587910480155>) and "up to 10 business days" in another (<https://support.twilio.com/hc/en-us/articles/1260800720410>).
  - A new EIN can take 30–90 days to show up in validation systems (<https://www.twilio.com/docs/messaging/compliance/a2p-10dlc/collect-business-info>).
  - Whether the Twilio account is opened under the business EIN or as a sole proprietor is D10.

### 4. Abuse controls

**Supabase's own docs say to "adjust your project's rate limits and configure CAPTCHA" to keep SMS costs under control** (<https://supabase.com/docs/guides/auth/phone-login>, fetched 2026-09-30). D9 still defers CAPTCHA, for the reasons below. That departs from the vendor's guidance, and the compliance review marks it **Revisit** (GOO-838, GOO-846).

- **Where Supabase applies it.**
  - In supabase/auth, CAPTCHA applies to the whole `/signup` route, which includes `signInAnonymously`.
  - It also applies to `/otp` (email and phone), `/resend`, `/magiclink`, `/recover`, and `/token` with the password grant.
  - Only the `id_token`, `refresh_token` and `pkce` grants skip it (`internal/api/api.go` routes and `middleware.go` `isIgnoreCaptchaRoute`; <https://supabase.com/docs/guides/auth/auth-captcha>).
- **What would break.**
  - Every Supabase app starts with `signInAnonymously()` and sends no captcha token (`apps/goodparts/src/supabase/config.ts:196`, `apps/becomingone/src/supabase/config.ts:63`).
  - No app lists a captcha library or `react-native-webview` as a direct dependency.
  - So turning CAPTCHA on would break anonymous sign-in on every build in the field. It would also break the goodparts-web admin email OTP (`apps/goodparts-web/src/app/(service)/admin/actions.ts:15`).
- **What readiness takes.** A store build of each app first, then waiting for old builds to stop being used.
- **A gap CAPTCHA would not close either.** `PUT /user` (`updateUser({ phone })`) sends an SMS from any session, anonymous included.
  - The per-IP `/otp` limits don't cover it. Anonymous sign-in is limited per IP (30 an hour in production, D14e), but an attacker can reuse one anonymous session and walk through numbers.
  - Only the project-wide SMS bucket, the per-number cooldown, the allowlist and Fraud Guard bound this path. That is why §4 layers 1–3 must be in place before Stage 1, and why Stage 1 should not run long before Stage 2 (§5).

Use these layers instead, in this order:

1. **Country allowlist.**
   - On Verify, use Verify Geo Permissions: allow US and CA at launch, add GB/EU/AU on demand, and leave IN off (TRAI DLT).
   - On the hook path, use Messaging Geo Permissions plus a country-code check inside the hook.
2. **Fraud Guard.** Keep **Standard**, Twilio's default. Twilio suggests Basic for mainly North American traffic, but Basic blocks less; drop to it only if Standard's false positives (Twilio: "<1%") show up in support. Use Max if other countries are opened.
3. **`rate_limit_sms_sent`.**
   - It is one bucket for the **whole project**, not per IP (global `limiterOpts.Phone`, `internal/api/phone.go`).
   - Production is 30 OTPs an hour, project-wide (D14e), Supabase's documented hosted default (<https://supabase.com/docs/guides/auth/rate-limits>, fetched 2026-09-30). That is about 21.6k a month, below the 100k tier. Size it to peak legitimate traffic.
   - It also caps the worst case: **the most a pumping attack can cost per day ≈ `sms_sent` × 24 × the price of the dearest allowed country.**
   - Example: US/CA only at 100 an hour ≈ 2,400 × $0.016 ≈ $38 a day.
   - Keep it low (for example 10 an hour) during Stage 1, before any client offers phone.
4. **Per-number cooldown** `auth.sms.max_frequency`. Production and local are both 5 s (D14e). Set both to **60 s**, the documented hosted default (phone-login page).
5. **Per-IP limits.** `sign_in_sign_ups` (30 per 5 min on `/otp`) and `token_verifications` (the rate-limits page gives 360 an hour, bursts of 30, on `/verify`). NIST SP 800-63B-4 requires failed-attempt rate limits on SMS codes.
6. **Twilio Console.** A spending cap and balance alerts (D8).
7. **Later, if needed: a Send SMS hook with per-number and per-IP counters** (GOO-845).
   - The payload carries `metadata.ip_address` and `user.phone` (`internal/hooks/v0hooks/v0hooks.go`).
   - The time budget is 5 s for HTTP hooks and 2 s for Postgres hooks.
   - Hooks are available on the Free and Pro plans (<https://supabase.com/docs/guides/auth/auth-hooks>).
   - This is the only per-IP control over the `PUT /user` path.

**OTP expiry (D14e, explicit).** Supabase's phone-login page contradicts itself: codes "expire after 1 hour" in one place, and must be verified "within 60 seconds" in another (fetched 2026-09-30). Production's `sms_otp_exp` is 60 s.
- **Set the SMS OTP expiry to 300 s (5 minutes)**, not the 60 s production value, because SMS delivery can lag. Five minutes is long enough for a slow SMS and for WCAG SC 2.2.1, and short enough to limit guessing within the per-IP verify limit.
- On `twilio_verify`, Verify's own code lifetime governs (default 10 minutes), not `sms_otp_exp`. Record which setting governs under `twilio_verify`, pair the two, and confirm it in the owner check (GOO-833).
- Keep `max_frequency` at 60 s (layer 4).

**Enumeration** (measured). Four ways to learn whether a number has an account, all through GoTrue's native endpoints:

- `signInWithOtp({ phone, options: { shouldCreateUser: false } })` returns 422 `otp_disabled` for an unknown number and 200 for a known one.
- With the default (create allowed), the response is `{}` for a new or unconfirmed number and `{ message_id }` for a confirmed one. This was seen with test OTPs; confirm it against a real provider in a non-production project (GOO-833).
- Any anonymous session can call `updateUser({ phone })` and get `phone_exists`, and no SMS is sent. This probe costs the attacker nothing and costs us nothing, so rate limits barely slow it.
- The same shapes reach anyone calling `/otp`, `/verify` and `PUT /user` directly, whatever the apps' own wording.

In a shared project these responses reveal "registered with one of the family apps", not "uses GoodParts". Under adopted position Q3 that still counts as sharing: **responses must be identical for registered and unregistered numbers.** Enumeration of numbers or of app membership is launch-gate auto-reject criterion 4.

Mitigations (GOO-841, requirement #19):
- never send `shouldCreateUser: false` from the apps
- use generic wording in the apps
- rely on the rate limits above
- close the native-endpoint signal: route send, verify and phone-link through an edge function that always returns the same body, and keep the GoTrue endpoints that differ from reaching clients. Under Q3 this is required, not optional. The enumeration of GoTrue's native endpoints is part of GOO-841.

The goodparts-web consent page is covered in §7: under Q3 its `shouldCreateUser: false` send must give identical responses too, or be dropped (GOO-844, GOO-841).

### 5. Firebase migration and store-build sequencing

**Only Simple Rituals has Firebase users.** App Store Connect (read-only, 2026-09-30) shows that BecomingOne and Shanks have never shipped. They need no user migration and go Supabase-only before their first submission.

**Simple Rituals: a lazy claim, verified on the server. No bulk import.**

A bulk `firebase auth:export` → `auth.users` import is rejected, for four reasons:

- A Firebase uid is a 28-character string and `auth.users.id` is a uuid, so the uid can't be kept.
- GoTrue's admin create refuses a user with neither email nor phone (`supabase/auth internal/api/admin.go:417`), so anonymous users can't be created through the API.
- The official `firebase-to-supabase` `import_users.ts` (<https://github.com/supabase-community/firebase-to-supabase/blob/main/auth/import_users.ts>) has three problems:
  - it writes raw SQL with `uuid_generate_v4()`
  - it puts the Firebase record in `raw_user_meta_data`, which the user can edit
  - it creates no Apple `auth.identities` rows
- Even after an import, the device holds no Supabase refresh token and can't resume its session.

Supabase third-party auth with Firebase JWTs (`[auth.third_party.firebase]`, disabled in `config.toml`) is rejected too:
- Every user would need a `role: authenticated` custom claim, which means new Cloud Functions on `goodparts-prod`.
- RLS would key on a text `sub`, which breaks uuid foreign keys, `delete_account` and `claim_anonymous_data`.
- It costs $0.00325 per third-party MAU over quota (<https://supabase.com/docs/guides/auth/third-party/overview>).
- It never gives one identity or phone OTP.

Keeping Firestore behind Supabase auth is also rejected: it means running two backends forever.

How the claim works:

1. The new SR build starts a Supabase session: `signInAnonymously`, or `signInWithIdToken('apple')` for Apple users (D12a). It binds the session to `simplerituals` from its first Supabase build (022, SIM-236).
2. It calls a new edge function, `claim-legacy-firebase`, with its Supabase JWT and the Firebase ID token the device still holds.
   - SR persists Firebase Auth in AsyncStorage (`src/firebase/config.ts:46`), so an anonymous user who kept the app installed still has a refreshable Firebase session.
3. The function verifies the Firebase token against Google's securetoken JWKS (iss/aud `goodparts-prod`; <https://firebase.google.com/docs/auth/admin/verify-id-tokens>).
   - For Apple users it also requires the Firebase user's `apple.com` provider uid to equal the `sub` of the Supabase Apple identity. SR uses one App ID on both backends, and the `sub` is team-scoped (D14d), so it is the same.
   - An Apple user who reinstalled has no Firebase session. They are matched on the server through the Admin SDK's `getUserByProviderUid`.
   - An anonymous user who lost the device or reinstalled is lost, as today.
4. It writes `private.legacy_identities(firebase_uid primary key, user_id uuid, app, claimed_at, source_provider)`.
   - Clients have no grants on this table.
   - The first claim wins; a second goes down the merge-claim path.
5. It copies `users/{uid}/{rituals,completions,profile}` into `app_simplerituals.*`.
   - The copy is idempotent.
   - Completions stay a union (SR ADR 008).
   - It then sets a "migrated" marker on `users/{uid}` that only the server can write.

SR data may become health data once it is linked to a GoodParts identity. It must not be linked without disclosure, and it stays per app (compliance verdict on D12).

**RevenueCat.** Call `Purchases.logIn(legacyFirebaseUid ?? supabaseUid)`, so Pro subscribers keep their entitlement without a transfer (D12b). Today SR logs in with the Firebase uid (`src/revenuecat/useRevenueCatIdentity.ts:18`).
- The client must read `legacyFirebaseUid` from the server mapping, through a small RPC or a claim in the function's response, and not from device storage. Otherwise a reinstalled Apple user logs in to RevenueCat under the Supabase uid and loses Pro.

Two stale facts, now answered:
- The SR plan says "No data migration (no production users)" (`apps/simplerituals/docs/plans/2026-06-22-supabase-backend-migration.md:7`). That is wrong now that SR is live; SIM-232 updates it.
- **No `app_simplerituals` DDL exists under `backend/supabase/`.** D14a: production's `app_simplerituals` exactly matches `apps/simplerituals/supabase/migrations/20260622_app_simplerituals.sql`. It sits outside the backend migration history, and the schema is not exposed through PostgREST. GOO-848 adopts it as a no-op migration.

**Apple revoke continuity.**
- `simpleRitualsAppleRevoke` stays deployed at its current URL while any Firebase-era SR build is installed. The URL is compiled into builds 24 and 26 (`apps/simplerituals/src/firebase/appleRevocation.ts:9-11`). It uses key `Z6M8H3UV34` with `client_id` `com.feelingmindful.simplerituals`.
- Supabase has no Apple token revocation, doesn't support Apple's server-to-server notifications, and doesn't store Apple refresh tokens from `signInWithIdToken` (<https://supabase.com/docs/guides/auth/social-login/auth-apple>).
- So port the handler to a shared Supabase edge function, `apple-revoke` (GOO-837). It keeps today's contract:
  - the client sends a **fresh `authorizationCode`** from a Sign in with Apple prompt at deletion time
  - the function exchanges it with the app's client secret
  - it checks that the returned `id_token`'s `sub` matches the caller
  - it revokes, and answers 204/401/403/502/503 (`backend/firebase/functions/src/__tests__/apple-revoke-*.test.ts`)
  - It takes the `client_id` as a parameter and signs with **that app's own `.p8` key** (D14d: one key per app, stored in Vault or Secret Manager).
  - Every app's delete flow therefore needs a re-authenticate-with-Apple step for Apple-linked users.
- **GoodParts already offers Apple sign-in on Supabase with no revoke path.** `git grep -i 'auth/revoke\|apple-revoke'` over `apps/goodparts` and `backend/supabase` finds nothing. That is a Guideline 5.1.1(v) gap today (<https://developer.apple.com/news/?id=12m75xbj>, 2022-05-24).
- Deleting a migrated SR user also deletes the legacy Firebase user. That triggers `simpleRitualsCleanupDeletedUser`'s `recursiveDelete`.

**Supabase Apple provider client IDs (D14d).** Each app keeps its own primary App ID; live apps are not regrouped. Today the provider lists only `com.feelingmindful.goodparts.auth` and `com.feelingmindful.goodparts`. Each app's client ID is added when its stage lands. **Shanks comes first:** it already signs in with Apple through Supabase. In `apps/shanks-awareness` `settings.tsx`, `signInWithApple` from `becomingone/src/firebase/auth` branches on `USE_SUPABASE` (`auth.ts:154`) to `signInWithAppleSupabase`, which uses `linkIdentity` and `signInWithIdToken`, and Shanks always runs with Supabase. So `com.feelingmindful.awareness` must be on the provider's client-ID list before Shanks' first TestFlight sign-in test. That owner step is tracked on SAT-120.

**Firestore after the claim.**
- A rule refuses client writes under a migrated `users/{uid}/**`. An old SR build on a second device then can't write diverging data, and it shows the existing `CompletionSyncBanner` and `UpdateBanner`.
- The ruleset covers the whole project (SR, BecomingOne, legacy GoodParts). Extend the emulator test suite and deploy the rules first, with `--only firestore:rules` (`backend/firebase/README.md`). Never run a bare `firebase deploy`.
- After a grace period (D12c), purge the migrated subtrees (data minimisation under MHMD).

**Cutover metric** (D12e). The threshold needs a denominator we can actually read. Accepted metric:

> (legacy uids in `private.legacy_identities`) ÷ (Firebase Auth users whose `lastRefreshTime` is in the last 30 days, from Admin SDK `listUsers`, run read-only as a script)

No analytics SDK is needed. Anonymous users who never reopen the app are counted as lost, as today.

**Sequencing.** Backend prerequisites land first, then clients. Migrations apply automatically on merge. **Stage 2 cannot start until GOO-853's outcome (022, option (a)) is built, and no stage puts phone login in front of real users until the SMS launch gate (GOO-831) passes.**

| Stage | GoodParts | BecomingOne | Shanks | Simple Rituals |
|---|---|---|---|---|
| **0: backend, no client change** | `enable_confirmations` guard (GOO-828); restrictive `client_id` RLS (GOO-834); `claim_anonymous_data` covers `shanks_*` with a table-coverage test (done, GOO-827) and withdrawal rows (GOO-829); `delete_app_data` (GOO-835); app column on consent and withdrawals (GOO-836); `apple-revoke` edge function (GOO-837); app-scoped sessions in report-only form, then the RPC guards (022: GOO-854–GOO-856) | none | Owner adds `com.feelingmindful.awareness` to the Supabase Apple provider's client IDs before the first TestFlight sign-in test (SAT-120) | `app_simplerituals` adopted as a no-op migration (GOO-848), plus `legacy_identities` (SIM-230); `claim-legacy-firebase` tested against the emulators (SIM-231) |
| **0b: owner-run provider test** | In a **non-production** Supabase project: `twilio_verify` end to end for `sms` and `phone_change`, the enumeration response shapes, and which OTP expiry governs (GOO-833) | none | none | none |
| **1: provider on (owner)** | The owner enables `twilio_verify` with confirmations on, the allowlist, Fraud Guard Standard, a low `sms_sent`, `max_frequency` 60 s, a 300 s OTP expiry (or Verify's lifetime, per GOO-833) and the spend cap. Needs the Twilio DPA and listings first (GOO-840). No client offers phone yet, but `PUT /user` and `/otp` can already send from direct API calls (§4), so **schedule Stage 1 for just before Stage 2 ships**, not weeks ahead. | none | none | none |
| **2: clients** | Blocked until 022 is enforced (GOO-857) and App Attest / Play Integrity evidence exists for phone-OTP sessions (GOO-858). Phone link and sign-in UI with linking consent (GOO-850) and SMS consent text (GOO-852); key on `phone_exists`; merge claim for collisions; Apple revoke (re-auth) on delete (GOO-843). **JS-only, so it ships by OTA to the current runtime**: `autoComplete="one-time-code"` needs no native module (§6), and `src/` doesn't feed the fingerprint. Measure the fingerprint if `package.json` changes (GOO-465/472). Raise `sms_sent` to peak need. | **The first submission is Supabase-only** (D16, BOI-20): drop `@react-native-firebase/*` and `src/firebase/*`; bind the session (BOI-24); merge claim on collision (BOI-21); phone UI (BOI-23); in-app deletion with Apple revoke (BOI-22). A native change costs nothing before the first build. | Same first-submission build: move imports to `becomingone/src/supabase/*`; drop the Firebase packages (SAT-117); bind the session (SAT-121); merge claim and deletion with Apple revoke (SAT-118); phone UI (SAT-119). | **Store build, not OTA** (D12d): the claim flow behind a server kill switch (SIM-232). 1.0.2 (SIM-229) is already in flight with the RevenueCat bump, so this is a separate **1.0.3**. iOS only (D14c). |
| **3: cutover** | none | none | none | Once the D12e threshold is met: Firestore write-block rule for migrated users, then a minimum version (SIM-233, SIM-234). Phone OTP is added only now (JS, SIM-235). |
| **4: cleanup** | CAPTCHA only if D9 is revisited to yes, and only after a captcha-capable store build of every app is widely installed (GOO-846) | Same | Same | Purge the Firestore copies after the grace period. **Keep** `simpleRitualsAppleRevoke`. |

SR rollback: before a user has claimed, flip the server switch and the build stays on Firebase. After a claim there is no reverse sync; the user stays on Supabase.

The SR claim could technically ship by OTA, since `firebase` and `@supabase/supabase-js` are both JS-only. Even so, an auth-backend switch should not go out by OTA to runtimes `40c58aba` or `ffe7ad89`. Per project memory, OTAs for build 24 must come from `fa32e0c9`, and a claim bug reached by OTA can't be pulled from users who already launched it.

### 6. UX and App Store

- **Guideline 4.8.**
  - The exemption says "another login service is not required if your app **exclusively** uses your company's own account setup and sign-in systems" (<https://developer.apple.com/app-store/review/guidelines/#login-services>, re-checked 2026-09-30).
  - Phone OTP through our own Supabase Auth counts as our own system. It adds no 4.8 obligation, but an app that also offers Google is not "exclusively" our own, so phone **can't** replace Apple as the equivalent option.
  - Keep Apple wherever Google is offered (GoodParts, BecomingOne). Shanks and SR offer Apple only and are not affected either way.
- **Autofill needs no native work on Expo 56/57.**
  - In RN 0.85/0.86, `autoComplete="one-time-code"` maps to iOS `oneTimeCode` and to Android `AUTOFILL_HINT_SMS_OTP` (installed RN 0.85.3, `TextInput.js:851,891`; `ReactTextInputManager.kt:1087`; <https://reactnative.dev/docs/textinput>).
  - It is JS-only and safe to ship by OTA.
- **Skip Android SMS Retriever and SMS User Consent.**
  - Both need a native module.
  - SMS Retriever also needs an 11-character hash in the message, different for each app and signing key. One shared template, and a hook with no app context, can't supply that for four apps.
  - Play policy points apps to SMS Retriever or the Digital Credentials API instead of `READ_SMS`/`RECEIVE_SMS` (<https://support.google.com/googleplay/android-developer/answer/10208820>). No app requests SMS permissions, and none should.
- **Domain-bound codes are a coordinated store-build item, not a free improvement** (D11, GOO-847).
  - iOS suggests an `@domain #123456` code only in apps that have that associated domain (<https://developer.apple.com/documentation/security/enabling-autofill-for-domain-bound-sms-codes>).
  - No app declares `associatedDomains`, and goodparts-web serves no AASA file.
  - Changing the shared template first would turn off code suggestions in every app without the entitlement. Start with plain SMS.
- **Accessible OTP entry.**
  - Use one real `TextInput` with `autoComplete="one-time-code"`, `keyboardType="number-pad"`, `maxLength={6}` and `accessibilityLabel="Verification code, 6 digits"`.
  - If the design wants separate boxes, draw them over that input and hide them from assistive tech.
  - Separate per-digit inputs break paste and autofill. WCAG 2.2 SC 3.3.8 cites this as a failure (<https://www.w3.org/WAI/WCAG22/Understanding/accessible-authentication-minimum>).
  - Announce send, resend and errors.
  - Show the resend countdown as text.
  - Don't expire the code faster than a user can realistically finish (SC 2.2.1; see OTP expiry in §4).
- **SMS consent at the phone field** (GOO-852, requirement #15). Code-only messages (TCPA, CASL), consent wording at the phone field ("We'll text a code… Msg & data rates may apply"), stored consent records (timestamp, wording version, IP, app), and a decision on STOP handling.
- **App Review access** (D13). Guideline 2.1 asks for a demo account or demo mode when an app has a login (same guidelines page).
  - Anonymous-first apps give reviewers full access without signing in. Keeping a non-phone path avoids a production test number.
- **Disclosures for every app that adds phone:**
  - App Store privacy label (Contact Info > Phone Number)
  - Play Data safety (Personal info > Phone number)
  - the SMS provider named as a recipient in the privacy policy and `subprocessors.json`, with a signed data processing agreement
  - a separate "Privacy" link on the store page and in settings, with Connecticut's LLM-training statement and a last-updated date (requirement #10)
  - in-app deletion that covers phone accounts (5.1.1(v))

### 7. goodparts-web and the ChatGPT MCP connector

**Today:**
- The consent page (`apps/goodparts-web/src/app/(service)/oauth/consent/page.tsx`) offers Apple and Google (:72-85) and email/password, labelled "Reviewers and email accounts" (:94-104).
- **A phone-only user can't complete consent today.** `/upgrade` is OAuth-only too (`upgrade/page.tsx:115`).
- `src/lib/oauth.ts:21-50` checks `sub`, `client_id`, `role`, `exp` and the `openid` scope, then checks subscription and withdrawal by `user_id`. It never reads email, so phone accounts need no change there.

**Accepted consent-page change** (GOO-844): an in-page phone form.
- Fields:
  - phone: `type=tel autocomplete=tel`
  - code: `inputmode=numeric autocomplete=one-time-code maxlength=6`
- Send: `signInWithOtp({ phone, options: { shouldCreateUser: false } })`, plus `captchaToken` only if D9 is revisited to turn CAPTCHA on.
- Verify: `verifyOtp({ type: 'sms' })`, then reload, as the email path does at :103.
- `authorization_id` survives without any `/auth/callback` change.
- `'phone'` is added to the `Pending` type (:13).

**Safeguards on that page:**
- `shouldCreateUser: false` stays, because without it the page becomes a public, unauthenticated way to trigger SMS signups. But `shouldCreateUser: false` answers 422 for unknown numbers and 200 for known ones. Under Q3 the page must give **identical responses** whether or not the number is registered (for example through the same-body edge function in §4), or the exception is dropped (GOO-844, GOO-841).
- The page is the most exposed place that can send an SMS. A Turnstile token would belong here, but that needs Supabase CAPTCHA, which is project-wide (§4). Until D9 is revisited, the page relies on the allowlist, Fraud Guard and rate limits, or gates the send in a hook.
- The wording stays generic: "If this number is linked to a GoodParts account, we sent a code."

**Other effects:**
- A BecomingOne or SR phone user who signs in here has no GoodParts Pro and gets `CHATGPT_SUBSCRIPTION_REQUIRED` (:57-62). That is safe, but the message should say the account has no GoodParts journal. It must not name the other app, because that would itself disclose app use.
- `/upgrade` passes `customerEmail: session.user.email` (:77), which is undefined for phone-only users. The RevenueCat paywall then asks for an email itself. `/upgrade` gets phone sign-in in the same PR (D15b).
- Supabase's OAuth server supports a `phone` scope that puts `phone_number` into ID tokens and UserInfo (<https://supabase.com/docs/guides/auth/oauth-server/oauth-flows>). The ChatGPT client is restricted to `openid` so no phone number reaches OpenAI (D15c, GOO-842).
- The connector's reach into BecomingOne and Shanks tables is covered in §1 and D4.

### 8. Local prototype evidence

**Setup:**
- Versions: Supabase CLI 2.117.0, GoTrue `v2.196.0`, `@supabase/supabase-js` 2.112.3.
- Ran in a throwaway worktree off `origin/main` with `project_id goo822-sms-proto`.
- The throwaway config set `enable_signup = true`, `enable_confirmations = true`, anonymous sign-ins on, and `[auth.sms.test_otp]`.
- All migrations through `20260930000004` applied.

**Teardown:** stopped with `supabase stop --no-backup` and removed the worktree. Nothing was committed.

| Case | Result |
|---|---|
| Setup: test OTP with no provider enabled | 400 `phone_provider_disabled`, even for test numbers. **An enabled provider block is required.** Placeholder Twilio credentials are enough, and test numbers never reach Twilio. Any local or CI config that turns SMS on needs this. |
| New user by phone | `signInWithOtp` returns `{ user: null, session: null }`. A wrong code gives 403 `otp_expired`. A resend inside `max_frequency` gives 429 `over_sms_send_rate_limit`. `verifyOtp({ type: 'sms' })` creates the user (`is_anonymous = false`, identities `[phone]`). Signing in again returns the same uid. Phone numbers are stored in E.164 format **without** the `+`. |
| Anonymous → phone | Same uid. `new_phone` stays pending until `verifyOtp({ type: 'phone_change' })`, then `is_anonymous = false` and identities `[phone]`. |
| Collision | 422 `phone_exists` before any SMS, for a confirmed or a pending number. The second user is unchanged. Nothing links automatically. |
| Email user (standing in for Apple) adds phone | Same uid, identities `[email, phone]`. A later OTP sign-in from a fresh client lands on it. |
| Enumeration | With `shouldCreateUser: false`: 422 `otp_disabled` vs 200. The `updateUser` probe returns `phone_exists`. |
| Confirmations off | `updateUser({ phone })` sets `phone_confirmed_at` immediately, with no OTP (anyone can claim an unregistered number). |
| Provider send failure | An unknown number sent to dummy Twilio credentials gives 422 `sms_send_failed`. The new user row is rolled back. |

Not tested here:
- real Apple id tokens
- `twilio_verify` end to end (send and check for `sms` and `phone_change`; GOO-833)
- a real SMS provider's response shape
- the ChatGPT connector's reach into BecomingOne and Shanks tables (inferred from code)

Measured since: the hosted rate-limit and OTP-expiry values (D14e), and cross-app token reach, which 022 measured on a local stack (§1).

## Compliance and the SMS launch gate

The compliance review is **owner-led, with an AI compliance reviewer (the goodparts-4b session) and no attorney**. Nick has no outside counsel. An optional fixed-fee attorney review was recommended once; it is **not a gate**. None of this is legal advice. Decision 009 records the same (its 2026-09-30 note).

Source: goodparts-4b's report, `~/repos/feeling-mindful/reports/sms-identity-compliance-check-2026-09-30.md` (the "compliance check" below).

### Applicable law and standards

This list is the source for every law and standard the ADR cites; other sections name the law and refer back here.

- **Washington MHMD (RCW 19.373).** Source: <https://app.leg.wa.gov/RCW/default.aspx?cite=19.373>, fetched 2026-09-30. Applies at any size. Consent or necessity for collection, separate consent or necessity for sharing, company-wide withdrawal and deletion (backups within 6 months), a binding processor contract, reasonable security, a separate policy link.
- **Nevada (NRS 603A.400–.550, including .515).** Source: <https://www.leg.state.nv.us/NRS/NRS-603A.html>, fetched 2026-09-30. Applies once there is any Nevada consumer. Deletion within 30 days; backups kept no more than 2 years.
- **Connecticut CTDPA (CGS §42-515 et seq.), as amended by PA 25-113, effective 2026-07-01.** Sources: <https://www.cga.ct.gov/current/pub/chap_743jj.htm> and PA 25-113 (SB 1295) <https://www.cga.ct.gov/2025/ACT/PA/PDF/2025PA-00113-R00SB-01295-PA.PDF>, both fetched 2026-09-30. Covers any business processing sensitive data regardless of size; consumer health data is sensitive data. Processing needs reasonable necessity **and** consent; processing stops within 15 days of revocation; a data protection assessment (§42-522, GOO-851); a "privacy" link, an LLM-training statement and a last-updated date.
- **FTC HBNR (16 CFR 318, including §318.3(b)).** Source: <https://www.ecfr.gov/current/title-16/chapter-I/subchapter-C/part-318>, fetched 2026-09-30. Planned for as applying to all four apps (Q4). Unauthorized access is presumed to be acquisition.
- **CCPA and its regulations (11 CCR §7000 et seq., including §7022(h)).** Source: <https://cppa.ca.gov/regulations/>, fetched 2026-09-30. Designed to regardless of revenue (Q6).
- **NIST SP 800-63B-4** (final, July 2025). Source: <https://pages.nist.gov/800-63-4/sp800-63b.html> (DOI <https://doi.org/10.6028/NIST.SP.800-63b-4>), fetched 2026-09-30. Not binding, but the benchmark for reasonable security. It treats PSTN/SMS as a **"restricted" authenticator**: it SHALL offer a non-restricted alternative, give notice and keep a migration plan; codes are at least 6 digits; failed attempts are rate-limited; it SHOULD check SIM-change and porting signals. This supports D13 (phone always offered alongside other methods) and D17 (phone is never the only method in GoodParts; step-up after long inactivity). The recorded acceptance of the restricted-authenticator risk is requirement #14.

### Legal positions Q1–Q7 (adopted by Nick, 2026-09-30)

Nick adopts the conservative readings as the legal basis. They replace the questions the compliance check had left for counsel:

- **Q1:** GoodParts, BecomingOne and Shanks are "health care services", so a linked phone number is consumer health data.
- **Q2:** cross-app linking is not necessary, so it needs explicit, separate consent at link time, including for existing users (GOO-850).
- **Q3:** registration disclosure counts as sharing, so responses must be identical for registered and unregistered numbers (GOO-841).
- **Q4:** plan the HBNR breach response as if all four apps are PHR vendors: 60 days from discovery, and a notice method for phone-only users (GOO-667).
- **Q5:** comply with both MHMD and HBNR; the stricter rule wins.
- **Q6:** design to CCPA regardless of revenue applicability, which Nick supplies.
- **Q7:** withdrawal takes effect immediately, so the 60-minute token window is removed (GOO-836, GOO-829).

### The gate (GOO-831)

Phone login does not go live for real users until the gate passes. Stage 2 client work, which builds several gate items, may be built and shipped behind the server switch, but no client offers phone login to real users before GOO-831 closes. Stage 2's shared-identity work separately waits on GOO-853's build (022). The gate has four items:

1. **All 20 requirements** in the compliance check are Met, each with verifiable evidence (code, tests, config, contract, policy text) that goodparts-4b checks itself. #17 ("counsel decision") is closed by the Q1–Q7 adoption and the risk acceptance.
2. **The Q1–Q7 build items** are built and tested: linking consent (Q2), identical responses (Q3), the breach notice method (Q4) and immediate withdrawal (Q7).
3. **A signed Twilio DPA** with no own-use clause, and Twilio listed in the consumer-health policy and in `subprocessors.json`.
4. **A written residual-risk acceptance by Nick. Satisfied:** Nick, 2026-09-30, Linear comment 742c9d3b on GOO-831.

So D1 no longer waits on any legal decision. **Remaining gating work** is build and contract work only, each item verified by goodparts-4b: the requirements below Met with evidence; the Q2, Q3, Q4 and Q7 build items; and the Twilio DPA with the policy and `subprocessors.json` listing. Separately, Stage 2's shared-identity work waits on GOO-853's outcome being built (022).

**Auto-reject criteria** (Nick delegated the final decision, 2026-09-30, GOO-831). The compliance record tests each criterion explicitly. Any one of them means REJECT; otherwise Nick accepts.

1. Health content readable by another user or by a non-contracted party, including cross-app token leaks.
2. A vendor with no DPA, or with own-use rights.
3. A phone number claimable in prod without an OTP.
4. Enumeration of numbers or of app membership.
5. Deletion or withdrawal that does not match what is promised, including at Twilio and in backups.
6. Behaviour that contradicts a published privacy promise.
7. An open P1 or P2 privacy or data-loss bug in the identity path.

(GOO-827 and GOO-849, the two such bugs the spike found, are closed.)

**Sign-off.** goodparts-4b signs a **compliance record as a new decision doc**, stating that the checklist is verified, testing each auto-reject criterion, and stating that it is NOT legal advice. Only then does phone login go live, and GOO-831 closes.

### Compliance verdicts per decision

D1–D17 are accepted by the owner. D1 is held by the SMS launch gate (GOO-831): owner risk acceptance, the adopted positions Q1–Q7 and the goodparts-4b compliance review replace the original counsel condition. D7 is conditional on an executed Twilio DPA and the policy + `subprocessors.json` listing. D9 is Revisit.

| Decision | Verdict | Condition / tracking |
|---|---|---|
| D1 shared `auth.users` identity, per-app data | Needs conditions | Holds only while the SMS launch gate (GOO-831) stays a hard gate before any real user uses phone login or the shared identity. The counsel condition was replaced on 2026-09-30 by owner risk acceptance, Q1–Q7 and the goodparts-4b review; this ADR and decision 009 say so. Subject to GOO-853 (decided in 022: option (a), D1 kept; build GOO-854–GOO-858) and linking consent (GOO-850). |
| D2 per-app deletion plus global delete | Holds, with changes | Unscoped request = everything, incl. backups (WA 6 months, NV 2 years) and processor notices, Twilio included; per-app only as a user-picked scope (CCPA §7022(h), NRS 603A.515). GOO-835, GOO-849. |
| D3 per-app consent and withdrawal | Holds, but is not enough | Split collection from sharing consent or record necessity per recipient; company-wide withdrawal; immediate (Q7) on every processing path, which meets CT's 15 days. GOO-836, GOO-829. |
| D4 ChatGPT connector refused on BecomingOne/Shanks tables | Holds | Extend the same scoping to every app's tokens and to RLS: GOO-853 (022), alongside GOO-834. |
| D5 permanent-account merge | No legal blocker found | |
| D6 neutral SMS text "Feeling Mindful code" | Holds | Record the trade-off against NIST's guidance to name the service; code-only for TCPA/CASL (GOO-852). |
| D7 Twilio `twilio_verify` provider | Needs conditions | **Conditional on an executed Twilio DPA with no unresolved own-use clause and on the policy + `subprocessors.json` listing** (GOO-840, GOO-666), a deletion path (GOO-835), and the §318.3(b) notice, now required under Q1/Q4 (GOO-667). |
| D8 US and CA only; low `rate_limit_sms_sent`; spend cap | Holds | |
| D9 CAPTCHA deferred | **Revisit** | Not legally required, but weakens reasonable security while confirmations are off in the repo and step-up is UI-only. Temporary, with NIST failed-attempt limits and the spend cap. GOO-838, GOO-846. |
| D10 Twilio account under the business entity | No legal blocker found | |
| D11 plain SMS now, domain-bound codes later | No legal blocker found | |
| D12 Simple Rituals Firebase-to-Supabase move | No legal blocker found | Must not link SR data to GoodParts health data without disclosure (SR data may become health data once linked); keep data per app. |
| D13 phone never the sole method; review access | Holds | Matches NIST's non-restricted alternative requirement. |
| D14 facts (SR schema, Shanks bundle ID, SR on Play, Apple `.p8` scope, prod auth values) | No legal blocker found | D14d verified: Apple's `sub` is team-scoped, so uids are shared through Apple as well as Google. |
| D15 consent page, `/upgrade`, openid-only scope | Holds (openid-only scope) | D15a's `shouldCreateUser: false` exception no longer goes to counsel: under Q3 it must give identical responses whether or not the number is registered, or be dropped (GOO-844, GOO-841). |
| D16 BecomingOne first release Supabase-only | No legal blocker found | BOI-20 is blocked by GOO-850 and GOO-853's build (BOI-24). |
| D17 recycled numbers and SIM swap | Holds | Step-up must be enforced **server-side** (RLS/RPC), plus SIM-change/porting signals and a stronger check for rights requests. GOO-839, GOO-668. |

### Compliance requirements → issues

| # | Requirement | Coverage | Issue(s) |
|---|---|---|---|
| 1 | Twilio disclosed as recipient ("sign-in codes") in policy + `subprocessors.json` before any number is sent | partial | GOO-840 |
| 2 | Binding Twilio processor contract, no own use; DPA + Verify terms reviewed | partial | GOO-840, GOO-666, GOO-671 |
| 3 | Twilio notified of PHR-vendor status (16 CFR 318.3(b)), all four apps | partial | GOO-667 |
| 4 | Collection consent separate from sharing consent, or necessity basis per recipient (incl. Twilio) | partial | GOO-836 |
| 5 | Cross-app linking disclosed as a purpose + explicit consent at link time (incl. existing users) | none → **new GOO-850** | GOO-850; consumers blocked by it: BOI-20, SAT-117, SIM-232, GOO-843, BOI-23, SAT-119, SIM-235; policy line on GOO-840 |
| 6 | Withdrawal company-wide, every app, immediate (Q7) on every processing path | partial | GOO-836, GOO-829 |
| 7 | Unscoped deletion = everything, incl. backups, auth logs, processors, Twilio | partial | GOO-835 |
| 8 | Delete-dialog copy accurate | full | GOO-849 (sole owner; bullet removed from GOO-835) |
| 9 | Reasonable security (umbrella of 18, 19, 20) | partial | GOO-828, GOO-841, GOO-853 |
| 10 | Separate "Privacy" link in store + settings; CT LLM-training statement; last-updated date | partial (GoodParts mostly met; BOI/SAT/SIM none) | BOI-20, SAT-117, SIM-232; training statement on GOO-840 |
| 11 | Secure rights-request authentication, not phone OTP alone | partial | GOO-668 |
| 12 | Breach procedure: recycled number, SIM swap, cross-app token reads, number claimed without code; phone-only notice | partial | GOO-667, GOO-839, GOO-671 |
| 13 | Connecticut data protection assessment (§42-522) | none → **new GOO-851** | GOO-851 |
| 14 | NIST SP 800-63B-4 SMS auth; server-side step-up; SIM-change signals; recorded risk acceptance | partial | GOO-838, GOO-839, GOO-846 |
| 15 | SMS consent text at phone field, stored consent records, STOP handling | none → **new GOO-852** | GOO-852; blocks GOO-843, BOI-23, SAT-119, SIM-235, GOO-844 |
| 16 | In-app deletion in every app with phone login; phone identity in both D2 paths; SIWA revocation | partial | GOO-835, GOO-837, BOI-22, SAT-118, SIM-232 |
| 17 | Counsel decision → replaced by owner risk acceptance + Q1–Q7 + goodparts-4b gate | **closed** by the Q1–Q7 adoption and risk acceptance (742c9d3b) | GOO-831 |
| 18 | Per-app token scoping: another app's session can read AND write the GoodParts journal today | none → **new GOO-853** (decided in 022; build GOO-854–GOO-858, BOI-24, SAT-121, SIM-236) | GOO-853 (related GOO-834, prior art FMA-75 canceled) |
| 19 | Identical responses whether a number is registered, incl. GoTrue native endpoints | partial | GOO-841, GOO-833, GOO-843, GOO-844 |
| 20 | SMS confirmations on in `config.toml` (main, now) and production | partial: on in `config.toml` with a CI guard (GOO-828); on in production per D14e, re-read 2026-10-02 | GOO-828, GOO-838 |

## Decisions (accepted by Nick, 2026-09-30)

Each item lists the options, the accepted recommendation (**R**) and the trade-offs of each option. The compliance verdict for each is in the table above. Follow-ups are listed at the end of this doc.

**Identity and data**

1. **D1: Identity model.**
   - Options:
     - (a) one shared `auth.users` identity with per-app data, consent, withdrawal and deletion
     - (b) separate Supabase projects per app, or at least GoodParts apart from the meditation apps
   - **R: (a). Accepted.** It no longer waits on any legal decision: the counsel condition was replaced by the SMS launch gate (GOO-831), which holds real-user launch until the build and contract work is verified.
   - **D1's shared identity is subject to the outcome of GOO-853 (per-app token scoping spike, options a/b/c, Nick's choice), which may revise D1.** Stage 2 cannot start until GOO-853 is decided and built. It was decided in 022: option (a), D1 kept (N1). The build is GOO-854–GOO-858, BOI-24, SAT-121 and SIM-236.
   - (a):
     - Keeps the cross-app join and matches what already happens with Apple and Google users.
     - Makes the prerequisites in §1 mandatory.
     - Needs app-scoped sessions (022), because today a session from any app can read and write another app's rows for a shared uid.
     - Leaves an enumeration signal across the app family unless responses are made identical (Q3).
   - (b):
     - The hardest isolation of GoodParts' health data from the other apps' sessions and phone lookups.
     - Moves BecomingOne and Shanks out (the 014 table map is rebuilt, and their un-shipped status makes this cheapest now), loses the join, and means one SMS setup per project.
2. **D2: What "Delete" means in each app.**
   - Options:
     - (a) per-app `delete_app_data(app)` by default, plus an explicit "delete my whole account" that names every app
     - (b) always global
     - (c) always per app, with global deletion only through support
   - **R: (a). Accepted.** An unscoped request means everything (compliance verdict).
   - (a) is the most work and needs clear copy. (b) is simplest but erases other apps' data without saying so. (c) falls short of 5.1.1(v) and MHMD deletion rights.
3. **D3: Consent and withdrawal granularity.**
   - Options:
     - (a) key cloud consent and `processing_withdrawals` by `(uid, app)`
     - (b) keep them per uid, so one withdrawal applies to every app
   - **R: (a). Accepted,** with a company-wide withdrawal option and immediate effect (Q7).
   - (a) is a migration plus a gate change in every admit path. (b) is no work, but it is ambiguous under MHMD's per-purpose consent, and it would surprise a BecomingOne user who withdrew in GoodParts.
4. **D4: ChatGPT connector scope.**
   - Options:
     - (a) refuse OAuth-client tokens on BecomingOne and Shanks tables (restrictive RLS on `client_id`)
     - (b) leave the connector with owner-level reach
   - **R: (a). Accepted.**
   - (a) means the connector can never read meditation history, which the consent never offered anyway. (b) keeps a reach the consent doesn't describe.
5. **D5: Merging two permanent accounts** (for example a phone account and an Apple ID that belongs to another permanent uid).
   - Options:
     - (a) unsupported, as today; tell the user to sign in with the other method
     - (b) a merge run by an operator
     - (c) a self-service merge
   - **R: (a)** at launch, with (b) as a runbook if support requests appear. **Accepted.**
   - (a) can strand a user's data under the other method. (b) needs an identity-proof procedure. (c) is a large, risky RPC that touches every table.

**Provider and abuse**

6. **D6: SMS brand text.**
   - Options:
     - (a) neutral "Feeling Mindful code: 123456" for every app
     - (b) per-app branding through a custom Send SMS hook, plus an app signal we would have to invent (and which would rule out Verify, see §3)
   - **R: (a). Accepted.**
   - (a) reveals nothing about mental-health app use on the lock screen or to carriers, and fits a shared identity, at the cost of weaker recognition of each app. NIST suggests naming the service; the trade-off is recorded.
7. **D7: Provider path.**
   - Options:
     - (a) native `twilio_verify`: about $0.058 per OTP sent, no customer A2P registration on Verify's sender route, Fraud Guard and Geo Permissions included, no code of ours
     - (b) a Send SMS hook plus Programmable Messaging on a verified toll-free number: about $0.021 per OTP, toll-free verification (9-digit EIN, and from 2026-09-15 separate privacy-policy and terms URLs), and our own edge function and counters
     - (c) Bird or Vonage: similar or lower unit prices, but less of the fraud tooling is built in, and it is a hook or a native provider with its own review
   - **R: (a) now; revisit above about 10k OTPs a month. Accepted,** conditional on the Twilio DPA and listings (§3, verdict table).
   - **Correction (verified 2026-09-30):** on Verify there is no Brand or Campaign registration of ours, so most of the 30–90 day lead time goes away. Registration applies only to a custom sender. GOO-830 is rescoped and lowered to Medium.
8. **D8: Launch countries, SMS rate limit and spend cap.**
   - Countries: **R: US and CA only**; add GB/EU/AU on demand; exclude IN.
   - `rate_limit_sms_sent`: **R: low (for example 10 an hour) during Stage 1, then sized to peak legitimate traffic.** Production is 30 an hour (D14e), which caps the project at about 21.6k a month. Accept a worst case of `sms_sent × 24 ×` the dearest allowed country's price per day.
   - Twilio Console monthly cap and alert thresholds: amounts only Nick can set.
   - **Accepted.**
9. **D9: CAPTCHA.**
   - Options:
     - (a) never project-wide; rely on the allowlist, Fraud Guard and rate limits, and gate in a hook if needed
     - (b) plan project-wide CAPTCHA: a captcha-capable store build of every Supabase app, wait for old builds to fall out of use, then turn it on
   - **R: (a) at launch. Keep (b) as a backup plan** by shipping the captcha dependency in each app's next planned store build. **Accepted; compliance verdict Revisit** (GOO-838, GOO-846).
   - (a) departs from Supabase's documented advice and leaves the consent page and `PUT /user` without bot checks. (b) turned on early breaks anonymous sign-in on every shipped build and the web admin email OTP.
10. **D10: Twilio account entity.**
    - Options: the business EIN, or a sole proprietor.
    - **R: the business EIN. Accepted.**
    - **Correction (verified 2026-09-30):** the EIN matters only for a custom sender (10DLC or toll-free, under D7(b)) and for volume pricing. On Verify's sender route there is no customer A2P registration, so the EIN's age no longer sets a launch lead time (GOO-830).

**UX and store**

11. **D11: Domain-bound SMS codes.**
    - Options:
      - (a) not now; plain SMS
      - (b) adopt them on a neutral domain such as feelingmindful.com. That needs an AASA file listing all four app IDs, plus a `webcredentials:` store build of each app before the template changes.
    - **R: (a) now, (b) later as one coordinated item** (GOO-847). **Accepted.**
    - (a) forgoes phishing-resistant autofill. Doing (b) only partly turns autofill off in the apps that lack the entitlement.
12. **D12: Simple Rituals migration choices. Accepted as recommended.**
    - a. **Apple-linked SR users.**
       - Options: an Apple prompt before the claim, so the identity is right from the start (**R**); or a silent anonymous claim with Apple linked later.
       - The prompt adds one sheet at launch. The silent option has no friction but leaves a window where the claimed data sits on an anonymous uid, and it relies on `linkIdentity` later. Manual linking is on in production (D14e).
    - b. **RevenueCat app user ID.**
       - Options: keep the Firebase uid for migrated users, read from the server mapping (**R**; no entitlement move); or move Pro subscribers to the Supabase uuid, which needs a restore or transfer.
    - c. **Grace period for the read-only Firestore copy**, and whether to delete the legacy Firebase user at claim time or at the end of the grace period.
       - **R: 30 days, then delete both at the end.** This is the spike's judgement; neither MHMD nor any vendor doc sets a number.
       - A longer period helps rollback and second-device users. A shorter one is better data minimisation.
    - d. **Which store build carries the claim.**
       - **R: a separate 1.0.3**, not SIM-229's 1.0.2, and never an OTA.
       - This costs one more review cycle, in exchange for a smaller blast radius.
    - e. **Cutover.** The threshold that triggers the write-block and minimum version.
       - **R: the §5 metric reaches 90%, or 60 days after 1.0.3 is `READY_FOR_SALE`, whichever comes first.** This is the spike's judgement, with no source.
       - A higher bar or a longer wait strands fewer users on old builds but keeps two backends running longer.
13. **D13: Phone next to Apple, and App Review access.**
    - Options:
      - (a) phone is always added alongside the existing methods, never alone, and a non-phone path is kept for reviewers
      - (b) phone-only in some apps, with a production test number and a fixed OTP for review
    - **R: (a). Accepted.** It matches NIST SP 800-63B-4's requirement to offer a non-restricted alternative.
    - (a) keeps more buttons on the sign-in screen. (b) is a production auth change and leaves a permanent number with a known OTP on the project.
**Facts Nick confirmed** (2026-09-30)

14. **D14.**
    - a. **`app_simplerituals` in production.** It exactly matches `apps/simplerituals/supabase/migrations/20260622_app_simplerituals.sql`, sits outside the backend migration history, and is not exposed through PostgREST. Adopted as a no-op migration: GOO-848.
    - b. **Shanks bundle ID.** Nick chose `com.feelingmindful.awareness` (ASC record 6757964670, "Shanks Awareness Training", with SIWA, HealthKit and build 54). `app.json` and Shanks ADR 004 were amended in SAT-120.
    - c. **SR on Google Play.** No: 0 Android EAS builds, and the Play API returns 404 for `com.feelingmindful.simplerituals`. No Android staging track is needed.
    - d. **Sign in with Apple keys.** Nick chose **one `.p8` key per app.** Each app keeps its own primary App ID, with its key stored in Vault or Secret Manager. Every app's client ID is added to the Supabase Apple provider (today only `com.feelingmindful.goodparts.auth` and `com.feelingmindful.goodparts`) when that app's stage lands; live apps are not regrouped. The Apple `sub` is team-scoped (§1), so one Apple ID has the same `sub` in every app in team ABCDE12345 whether or not the App IDs are grouped, and D1 holds. SR's revoke uses key `Z6M8H3UV34` with `client_id` `com.feelingmindful.simplerituals`. Shanks is sequenced first (§5, SAT-120).
    - e. **Production auth values:** `external_phone_enabled` false; `sms_autoconfirm` false, so confirmations are effectively on, while the repo's `config.toml` says `enable_confirmations = false` (GOO-828 covers the guard); `rate_limit_sms_sent` 30/h; `sms_max_frequency` 5 s; `sms_otp_exp` 60 s; `sms_otp_length` 6; no Twilio SIDs set; CAPTCHA (Turnstile) off; manual linking on; anonymous sign-ins 30/h.
       - **Explicit OTP expiry:** set the SMS OTP expiry to **300 s (5 minutes)**, not the 60 s production value, since SMS delivery can lag. Pair it with Verify's own code expiry: under `twilio_verify`, Verify's code lifetime (default 10 minutes) governs, so record which setting governs and confirm it in the GOO-833 owner check. Set `max_frequency` to 60 s, the documented hosted default, rather than 5 s.

**Web and MCP**

15. **D15. Accepted as recommended.**
    - a. Should the consent page accept phone only for numbers already linked to an account (`shouldCreateUser: false`)?
       - **R: yes,** with identical responses for known and unknown numbers under Q3, or the exception is dropped (GOO-844, GOO-841). The alternative, also creating accounts there, would make the page a public SMS signup surface.
    - b. Should `/upgrade` get phone sign-in?
       - **R: yes, in the same PR** (GOO-844). Otherwise a phone-only user can't reach the web paywall.
    - c. Should the ChatGPT OAuth client be limited to `openid`, with no `phone` or `email`?
       - **R: restrict it to `openid`** (GOO-842).
16. **D16: BecomingOne's first release.**
    - Options:
      - (a) go straight to Supabase and drop `@react-native-firebase` entirely
      - (b) ship with the Firebase path and migrate later
    - **R: (a). Accepted** (BOI-20).
    - (a) delays the first submission until the Supabase path is store-ready, but BecomingOne has never shipped, so the native change costs nothing now. (b) ships sooner but would create a second migration like SR's.

**Account safety**

17. **D17: Phone number recycling and SIM swap.**
    - Options:
      - (a) phone never becomes an account's only method in GoodParts; a phone-only account must add Apple or Google before cloud-stored health data is shown after, for example, 90 days' inactivity
      - (b) phone-only is allowed, and inactive phone-only accounts are deleted after a set period, with notice
      - (c) accept the risk as disclosed
    - **R: (a) for GoodParts. Accepted.** The meditation apps' fallback to (c) applied only if D1 were (b), and D1 is (a).
    - **The step-up check is enforced server-side** (RLS or RPC), never in the UI alone, and is paired with SIM-change and porting signals (for example a Twilio lookup) and a stronger check for rights requests (GOO-839, GOO-668). NIST SP 800-63B-4 supports it.
    - (a) adds friction for phone-only users. (b) is data minimisation but deletes the data of users who return. (c) leaves the recycled-number takeover of health data unmitigated.

## Follow-ups (filed)

31 follow-ups were filed on acceptance, all parented to GOO-822 (GOO 18, SIM 6, BOI 4, SAT 3), plus SAT-120 and GOO-848. GOO-827 and GOO-828 cover two drafts that were not filed separately. The compliance review added GOO-850–GOO-852 and the GOO-853 spike; 022 added its build. Within each group the order is the build order.

### Launch gate and compliance

- **GOO-831** SMS launch gate: compliance checklist verified (owner risk accepted). In Progress.
- **GOO-850** Cross-app account linking: disclose the purpose and ask for explicit consent at link time (Q2).
- **GOO-851** Connecticut data protection assessment: shared identity, phone login and health data.
- **GOO-852** SMS consent wording at the phone field, and stored consent records (all apps).
- **GOO-840** Privacy policy and processor agreement for the SMS provider (with GOO-666 processor contracts, GOO-667 HBNR notices and incident response, GOO-668 rights-request authentication).

### App-scoped sessions (GOO-853, decided in 022)

- **GOO-853** Scope every app's session to its own tables. Done: decision 022, option (a).
- **GOO-854** `session_apps`, custom access token hook, report-only restrictive policies.
- **GOO-855** `bind-session` edge function (Apple/Google id_token) and the GoodParts bind by OTA.
- **GOO-856** Guard the 38 SECURITY DEFINER RPCs and 4 edge functions; pgTAP app matrix.
- **GOO-857** Enforce (drop the app-is-null branch): the auto-reject criterion 1 check point.
- **GOO-858** App Attest / Play Integrity evidence for phone-OTP sessions.
- **BOI-24**, **SAT-121**, **SIM-236** Each app binds its Supabase session after sign-in.

### GOO (backend and GoodParts)

- **GOO-828** `[auth.sms] enable_confirmations = true` in `config.toml`, and a CI guard that fails whenever it is not (and names SMS signup or a provider if either is on).
- **GOO-832** Local phone-OTP test setup and integration tests.
- **GOO-833** Owner-run `twilio_verify` end-to-end check in a non-production project (response shapes, which OTP expiry governs).
- **GOO-830** Confirm Twilio Verify's sender route needs no customer A2P registration (register only for a custom sender). Rescoped, Medium.
- **GOO-834** Refuse ChatGPT connector tokens on BecomingOne and Shanks tables. Done (`20261002000004`).
- **GOO-827** `claim_anonymous_data` carries `shanks_*` rows, with a table-coverage test. Done (#722).
- **GOO-829** `claim_anonymous_data` carries the anonymous account's `processing_withdrawals` rows.
- **GOO-835** Per-app deletion: `delete_app_data(p_app)`, global deletion across Supabase and Firebase, processors and backups.
- **GOO-849** Delete-dialog copy names every app, qualified for data kept in Firebase. Done (#727).
- **GOO-836** App dimension for cloud consent and `processing_withdrawals`; immediate withdrawal (Q7).
- **GOO-837** Shared `apple-revoke` edge function, wired into GoodParts deletion (one key per app, D14d).
- **GOO-838** ADR for production SMS abuse controls (including the 300 s expiry and the D9 revisit).
- **GOO-841** Consistent OTP responses, including GoTrue's native endpoints (Q3).
- **GOO-843** GoodParts phone link and sign-in flow.
- **GOO-844** ChatGPT consent page: phone OTP for existing accounts, plus `/upgrade`.
- **GOO-842** Restrict the ChatGPT OAuth client's scopes to `openid`.
- **GOO-845** Send SMS hook prototype (local only, behind a flag).
- **GOO-846** CAPTCHA readiness plan across the Supabase apps.
- **GOO-847** Domain-bound SMS codes across the apps.
- **GOO-839** Recycled-number and SIM-swap policy for GoodParts, with server-side step-up (D17).
- **GOO-848** Adopt the `app_simplerituals` schema into backend migrations (no-op).

### BOI (BecomingOne)

- **BOI-20** First release Supabase-only.
- **BOI-21** Keep anonymous data when signing in to an existing account.
- **BOI-22** In-app account and data deletion with Apple revoke.
- **BOI-23** Phone OTP option next to Apple and Google.

### SAT (Shanks Awareness)

- **SAT-120** Adopt the ASC bundle ID `com.feelingmindful.awareness` in `app.json` and amend Shanks ADR 004. Done; the Supabase Apple client-ID owner step is tracked here.
- **SAT-117** Remove Firebase imports and native modules.
- **SAT-118** Merge claim and in-app deletion for Shanks.
- **SAT-119** Phone OTP option in Shanks.

### SIM (Simple Rituals)

- **SIM-230** `app_simplerituals` as a real migration, plus `private.legacy_identities`.
- **SIM-231** `claim-legacy-firebase` edge function.
- **SIM-232** Client migrate-on-launch behind a server kill switch (store build 1.0.3).
- **SIM-233** Cutover metric script.
- **SIM-234** Firestore write-block for migrated users, then purge.
- **SIM-235** Phone OTP in Simple Rituals after the move.

## Alternatives rejected

- **Per-app phone identities in one project.** GoTrue enforces one phone per project, and the hook has no app context. It can't be built without forking the auth server.
- **Separate Supabase projects per app** (D1(b), and 022's option (b)). It would reverse D1 and give up one account across the apps and phone linking.
- **For Simple Rituals: a bulk Firebase user import, Supabase third-party Firebase auth, or Firestore behind Supabase auth** (§5).
- **Project-wide CAPTCHA as the first abuse control** (§4), with Supabase's contrary advice noted.
- **Android SMS Retriever** (§6).
- **Verify with custom codes through a hook.** It is billed per attempt, Fraud Guard works with it only at Standard or Max, and Supabase skips Verify's check when a hook is on.

## Consequences

- Phone login makes shared uids routine.
  - Deletion, consent, withdrawal, connector scope and cross-app session reach stop being GoodParts-only questions.
  - The GOO prerequisites in §1 must land before any client ships phone login.
- Real-user launch is gated by the SMS launch gate (GOO-831), not by a legal opinion. The gate is build and contract work, verified by goodparts-4b against the seven auto-reject criteria.
- Stage 2 waits on app-scoped sessions (022) being built and enforced.
- `enable_confirmations` becomes a security setting, not a UX setting.
- A phone number becomes a credential that carriers can reassign, which D17 addresses server-side.
- One SMS template means one brand for every app.
- Verify costs roughly 3× plain SMS per message but needs no sender registration. The hook path is cheaper, but it costs a toll-free verification wait and an edge function we have to own.
- Twilio becomes a processor of consumer health data and needs a signed DPA before any number is sent.
- `simpleRitualsAppleRevoke` and the `goodparts-prod` Firestore rules stay deployed as long as any Firebase-era SR build is installed.
- Every app's Apple deletion path needs a re-authentication step to get a fresh authorization code.
- The anonymous-first flow is unchanged. Phone becomes one more way, next to Apple and Google, to make an anonymous account permanent.

## Related

- [014: Separate meditation catalogs](014-separate-meditation-catalogs.md)
- [022: App-scoped sessions](022-app-scoped-sessions.md) (GOO-853's outcome)
- `apps/goodparts-web/context/decisions/009-regulated-data-classification.md` (2026-09-30 note)
- `apps/goodparts/context/decisions/003-cloud-transcription.md`
- `apps/simplerituals/context/decisions/006-backend-facade-behind-flag.md`, `007-firebase-ships-supabase-gated-off.md`
- `backend/firebase/README.md`
- goodparts-4b's compliance check, `~/repos/feeling-mindful/reports/sms-identity-compliance-check-2026-09-30.md`; carrier and Twilio synthesis, `~/repos/feeling-mindful/reports/sms-otp-carrier-legal-trun_e00dc973a9.md`
- GOO-831 (launch gate), GOO-750 (merge-claim TTL), GOO-654 / GOO-666 / GOO-667 (MHMD / HBNR), SIM-212, SIM-229

## Status

- **Created**: 2026-09-30 (GOO-822 spike)
- **Status**: Accepted 2026-09-30 — all recommendations accepted by Nick; legal positions Q1–Q7 adopted and residual risk accepted by the owner (GOO-831); launch gated on verified build/contract work (GOO-831).
- **D1 caveat**: D1's shared identity is subject to the outcome of GOO-853 (per-app token scoping spike, options a/b/c, Nick's choice), which may revise D1. Decided in 022 (option (a), D1 kept); Stage 2 waits on its build.
- **Revisit if** OTP volume passes about 10k a month, a country outside US/CA is opened, Supabase adds app context to auth hooks or tokens, Twilio changes Verify pricing or its 10DLC exemption, a new state health-data law takes effect (for example the New York Health Information Privacy Act, S9269 of the 2025–2026 session, <https://www.nysenate.gov/legislation/bills/2025/S9269>, fetched 2026-09-30), or the owner takes up the optional attorney review.
