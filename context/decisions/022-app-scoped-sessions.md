# 022 — App-scoped sessions: another app's token must not reach GoodParts data

**Status: Accepted 2026-09-30** (Nick, relayed by goodparts-4b: option (a), N1–N4 as below; spike GOO-853, build GOO-854–858, BOI-24, SAT-121, SIM-236). **Amended 2026-10-07** (GOO-855): scope, Google `azp`, nonce by provider, replay; see the amendment below. Blocks the SMS launch gate GOO-831 (auto-reject criterion
1: "token-scope leaks between apps"). Parent GOO-822. Builds on ADR 021
(`021-phone-otp-login-shared-identity.md`, PR #720), whose §1 predicted this risk and wrongly
concluded no in-project mitigation existed.

## Context

Every app that talks to Supabase uses project `leedktubqleobkmejral` and one publishable key. Row
level security on every per-user table is `user_id = (select auth.uid())` and nothing else: 21
tables (17 GoodParts, `reflections` and `meditation_sessions` for BecomingOne, and
`shanks_reflections` and `shanks_meditation_sessions`), plus the `entry-audio` bucket's four
"own prefix" policies. No policy anywhere is `AS RESTRICTIVE`, and the custom access token hook is
off. An access token says who the person is but never which app minted it. So when one person uses
two apps and ends up on one uid (Google always; Apple across the team; phone login makes it the
norm, ADR 021 §1), each app's session reaches the other app's data.

### Measured (local stack at origin/main, 134 migrations; `repro.sh` in the appendix)

One uid, two ordinary sign-ins standing in for GoodParts and BecomingOne. The two access tokens are
identical apart from `session_id`: same `sub`, `role`, `aud`, `iss`, `amr`, `app_metadata`, and no
app claim.

| # | The BecomingOne session… | Result |
|---|---|---|
| 1 | calls `rpc/submit_entry` (SECURITY DEFINER) | **200**: a GoodParts journal entry is created |
| 2 | `GET entries` | **200**: the whole GoodParts journal |
| 3 | downloads `entry-audio/<uid>/<entry>.wav` | **200** |
| 4 | uploads into, then deletes from, that prefix | **200 / 200** |

| # | The GoodParts session… | Result |
|---|---|---|
| 5 | reads a BecomingOne `reflections` row | **200** |
| 6 | deletes it | **200** |
| 7 | (not run) `delete_account()` from either app erases every app's data | by design today |

The control holds: a different person's session gets `[]` and 400. **There is no cross-user leak.
The leak is same-user, cross-app, through every path a client has:** direct `SELECT` (all 21
tables), direct `DELETE` (the four meditation tables), the 38 SECURITY DEFINER RPCs that
`authenticated` can execute, and storage.

Two corrections to the GOO-853 framing:
- Clients cannot `INSERT` or `UPDATE` GoodParts tables directly. Writes go through RPCs, which run
  as `postgres` (BYPASSRLS), so **RLS alone can never close the write path**. Each RPC must check
  the app itself (measured in the prototype below).
- ADR 021 §1 point 3 says a hook "never learns which app asked, so it can't mint app-scoped tokens".
  The hook indeed gets no client identifier. But it runs on every issue *and refresh*, and it can
  read tables. So it can stamp a claim from a server-side session→app binding recorded at sign-in
  (see option a).

### Production today (read-only, 2026-09-30)

- 0 restrictive policies. 0 rows in `reflections`, `shanks_reflections` and `meditation_sessions`.
- `auth.sessions` by User-Agent: GoodParts 31 (27 users), okhttp 23 (Android GoodParts), node 9,
  curl 3, openai-connectors-oauth 1 (the ChatGPT connector), SimpleRituals 1 (a June test).
- BecomingOne ships on Firebase (`USE_SUPABASE` defaults off), Shanks is unreleased, and Simple
  Rituals is on Firebase.

**So the only production Supabase client today is GoodParts.** The leak is real in the design and
in any TestFlight or dev build, but no shipped meditation app holds a Supabase session yet. **Fixing
this before BecomingOne, Shanks or Simple Rituals ship on Supabase costs almost nothing in
migration.** Fixing it after costs forced upgrades.

## Threat model

- **In scope:**
  - a token minted by app X, used against app Y's data;
  - app X's code, including a third-party SDK inside app X, calling app Y's tables or RPCs for the
    signed-in person;
  - a token stolen from the less-hardened meditation apps, used against GoodParts.
- **Out of scope:** a token stolen *from GoodParts itself*. It is valid for GoodParts data in every
  design here, as in any app. The existing controls are short expiry and refresh-token rotation.
- **Why a client-asserted claim is not enough:** "the app says which app it is" stops honest
  code in the wrong app. It does not stop code that lies. The claim must come from evidence the
  other app cannot produce.

## Options

### (a) One project: server-side app evidence, an `app` claim, RESTRICTIVE policies — **recommended**

**Mechanism (prototyped locally; `option-a-prototype.sql` plus the check in the appendix):**
- A server-only table `session_apps(session_id pk, user_id, app, evidence, bound_at)`. Clients have
  no grants and no policy.
- A `bind-session` edge function writes the row once per session; first bind wins and it is
  immutable. It only binds on evidence the claiming app alone can produce:
  - **Apple / Google:** the sign-in id_token, re-verified by the function (signature, `iss`, `exp`,
    `nonce`), whose `aud` is that app's bundle ID or OAuth client ID. GoTrue checks `aud` and then
    discards it, so it can't be read from `auth.identities`; the function must see the token itself.
  - **Phone OTP and anonymous-to-permanent upgrades:** an App Attest assertion (iOS) or a Play
    Integrity verdict (Android). `packageName` / App ID is the per-app evidence. It's verified in the
    function against Apple's attestation root and Google's decode API.
  - **Anonymous sessions:** an asserted `app` is allowed while `is_anonymous` is true. An anonymous
    uid belongs to one install of one app and holds only that app's data, so nothing cross-app can
    be reached. The hook drops an asserted binding once the user is no longer anonymous, which
    forces a re-bind with real evidence at upgrade.
  - **The ChatGPT connector:** the hook sees `claims.client_id` on OAuth-server tokens and stamps
    `app = goodparts` with no bind call. This also closes ADR 021 D4 (connector tokens can't reach
    meditation rows). *Superseded by the 2026-10-07 amendment: only an allowlisted `client_id`
    whose `auth.oauth_clients` row is live and confidential (auth method not `none`) is stamped; a
    public client never is, and the rule alone does not close D4.*
- The **custom access token hook** (a Postgres function) reads `session_apps` by
  `claims.session_id` and adds the top-level claim `app`. An unbound session gets no `app`. It runs
  on every refresh, so the claim survives refresh (verified in GoTrue source:
  `internal/tokens/service.go` invokes the hook in `GenerateAccessToken` on the refresh path too).
- **RESTRICTIVE policies**, one per per-user table and per bucket prefix,
  `(select auth.jwt()->>'app') = '<owner app>'`, are ANDed with the existing owner policy. Tables
  used by more than one app (`profiles`, `prompts`, push tokens) need an explicit list.
- **RPC guards:** a helper `private.require_app(variadic text[])` is called first in each of the 38
  SECURITY DEFINER functions, classified as GoodParts-only, meditation-only or account-wide.
  `delete_account()` becomes account-wide but app-aware, per ADR 021 D2. **Edge functions**
  (`transcribe`, `embed-query`, `recall-answer`, `suggest-part-names`) check the claim from the
  verified JWT. The **worker** is unaffected: it runs with the service role on rows already admitted.

**Prototype result:** the hook stamps the claim after refresh.

| Session | `entries` rows | `reflections` rows | entry-audio GET |
|---|---|---|---|
| bound `goodparts` | 1 | 0 | 200 |
| bound `becomingone` | 0 | 1 | 400 |
| unbound | 0 | 0 | 400 |

The same BecomingOne-bound token **still created a GoodParts entry through `submit_entry`** (200).
That confirms the RPC guards are required, not optional.

**What it does to ADR 021:**
- **D1 (shared identity):** kept. This is the in-project mitigation §1 said didn't exist.
- **D2 (per-app delete):** easier. `delete_app_data(p_app)` can trust `auth.jwt()->>'app'`.
- **D3 (consent and withdrawal per app):** withdrawal checks key on the claim.
- **D4 (connector scope):** closed by the hook's `client_id` rule. *Superseded: see the
  amendment's allowlist plus confidential-client rule.*
- **D5, D13, D17 (merge, phone next to Apple, recycling and SIM swap):** each merge or upgrade
  path must re-bind with evidence. That is a new rule for the claim-merge RPCs.
- **D6–D11 (SMS provider, text, limits, CAPTCHA, Twilio entity, domain-bound codes):** unchanged.
- **D12 (Simple Rituals migration):** SR binds as `simplerituals` from its first Supabase build.
  Its planned `app_simplerituals` tables get the same restrictive policy.
- **D14–D16:** unchanged.

**Firebase to Supabase migration:**
- BecomingOne, Shanks and Simple Rituals add one `bind-session` call after sign-in and after
  upgrade, plus a refresh.
- Because none has a production Supabase session yet, **enforcement can start before their first
  Supabase release**. No old build is ever locked out.
- GoodParts' existing sessions are backfilled as `goodparts`, since production shows no other
  client. The single June `SimpleRituals` test session is left unbound.

**Store builds:**
- **GoodParts:** the id_token bind is JS-only, so it ships by OTA. App Attest and Play Integrity
  need a native module, so a store build is needed before phone login (GOO-831 already gates phone
  login).
- **BecomingOne, Shanks:** fold into their first Supabase store builds, which are needed anyway.
- **Simple Rituals:** folds into its migration build.

**GOO-831 criterion 1:** satisfied for cross-app token use, provided phone-OTP sessions bind only
with attestation. A stolen GoodParts token stays out of scope, as for any app.

**Effort (engineer-days, rough):**

| Work | Days |
|---|---|
| Migration: table, hook, 21 restrictive policies and the storage prefix, backfill | 2 |
| RPC classification and guards (38) | 2 |
| `bind-session` with Apple and Google id_token verification | 1.5 |
| App Attest and Play Integrity verification | 3–4 |
| pgTAP matrix: 4 apps × tables and RPCs, plus no claim and the ChatGPT `client_id` | 1.5 |
| GoodParts client bind (JS) | 0.5 |
| GoodParts attestation module | 1–2 |
| BecomingOne, Shanks and Simple Rituals bind, 0.5 each | 1.5 |
| **Total** | **13–15** |

The attestation work, about 5 days, can land last, but before phone login.

**Ongoing cost:** every new per-user table or RPC needs its app rule. A pgTAP "every public table
with a `user_id` column has a restrictive app policy" test, plus a lint on new SECURITY DEFINER
functions, makes that failure loud. There is no added infrastructure spend.

### (b) A separate Supabase project per app

- **Mechanism:** GoodParts keeps `leedktubqleobkmejral`. BecomingOne and Shanks move to a new
  project, possibly one shared "meditation" project since they share an engine, or one each. Simple
  Rituals migrates into its own project instead of `app_simplerituals`. Each project has its own JWT
  signing keys, so a token from one is simply invalid at another.
- **Isolation:** hard, and not dependent on policy discipline. Existing owner RLS suffices in each
  project.
- **What it does to ADR 021:**
  - **D1 is reversed:** there is no shared identity, and the cross-app join
    (`apps/becomingone/docs/supabase-backend-spec.md:147`) is gone.
  - Phone login becomes per app: one number per project, so the same person holds up to four
    accounts, and "link your apps" disappears.
  - D2 (per-app delete), D3 (consent) and D4 (connector) become trivial.
  - The Q2 linking consent and the Q3 membership-enumeration concerns mostly vanish, because there
    is no cross-app membership to disclose.
  - D7–D11 (SMS provider, limits, CAPTCHA, Twilio, domain-bound codes) are configured per project:
    one Twilio account, with a Verify service and a spend cap each.
- **Migration:** cheap right now, because production holds 0 meditation rows and no meditation
  sessions. It means moving BecomingOne and Shanks' DDL, content tables (`courses`, `meditations`,
  `chunks`, `shanks_*`) and storage, re-pointing their clients, and giving each project its own
  Apple and Google providers. Simple Rituals' Firebase migration targets its own project.
- **Store builds:** BecomingOne, Shanks and Simple Rituals change URL and key, which folds into
  their first Supabase builds. GoodParts needs none.
- **GOO-831 criterion 1:** satisfied, most strongly.
- **Effort:** 5–7 days now:

| Work | Days |
|---|---|
| Split the migrations tree per project, and CI (pgTAP, drift, lint, pin checks, auto-apply) | 3 |
| Move content and config | 1–2 |
| Client URLs and keys | 1 |
| Twilio per project | 0.5 |

  After the meditation apps have users, add a user-and-identity export and import (anonymous users
  can't be moved).
- **Ongoing cost:** about $10/month per extra project on Pro (the Micro compute beyond the
  included credit), times 1–3. Every backend change, migration, secret, hook, rate limit and
  incident response happens N times. It also closes the door on cross-app features.

### (c) Token-exchange edge function issuing app-scoped JWTs, with per-app schemas

- **Mechanism:**
  - A function takes a Supabase session plus app evidence and mints a JWT with `app`, and possibly
    a narrowed `role` and `aud`. It signs with an **imported** signing key the function holds,
    which Supabase accepts as a standby key. Clients pass it through supabase-js `accessToken`.
  - The data moves into per-app schemas (`goodparts.*`, `meditation.*`), and each app's client
    only exposes its own schema.
  - Supabase third-party auth accepts only Clerk, Firebase, Auth0, Cognito and WorkOS, so a custom
    issuer means the imported-key route.
- **Isolation:** same evidence problem as (a). The exchange needs the same App Attest, Play
  Integrity and id_token checks, plus per-schema grants and RLS. The RPCs still need guards,
  because SECURITY DEFINER ignores the schema boundary.
- **Costs beyond (a):**
  - Minted JWTs have no `auth.sessions` row, so `auth.getUser()`, refresh, sign-out and session
    revocation need custom handling.
  - A private signing key lives in function secrets, so a leak mints tokens for any user.
  - Moving tables into schemas rewrites every RPC, the worker's queries, the MCP server and all
    four clients.
- **What it does to ADR 021:** like (a), keeps D1. D4 needs the connector to go through the same
  exchange.
- **Store builds:** every app changes its auth plumbing, so a store build for each (GoodParts too).
- **GOO-831 criterion 1:** satisfied, with the same evidence caveat as (a).
- **Effort:** 20–30 days, plus schema-move risk on a live GoodParts database, and a new key-custody
  surface.

## Recommendation (accepted)

**Choose (a)**, keeping ADR 021 D1.
- It closes the leak in one project with a mechanism measured locally. It costs about 13–15
  engineer-days and no new infrastructure spend.
- It lands before any meditation app ships on Supabase, so no build is ever stranded.
- It closes ADR 021 D4 in the same change.

(c) buys nothing (a) doesn't, at twice the cost and with new risks.

**Choose (b) instead only if Nick prefers hard isolation to shared identity**, reversing D1.
It is cheapest *now*, while the meditation tables are empty. The cost is N× operations and giving
up one account across the apps and phone linking. If D1 stands, (b) is the wrong trade.

### Order of work if (a) is chosen

1. Migration with `session_apps`, the hook, the backfill of existing sessions to `goodparts`, and
   the restrictive policies in **report-only form**: `app is null or app = owner`, so GoodParts
   keeps working until every build binds.
2. The `bind-session` function (id_token path), with a GoodParts OTA that binds after sign-in and
   refresh.
3. RPC and edge-function guards, and the pgTAP matrix.
4. **Enforce:** drop the `app is null` branch. This is the point where GOO-831 criterion 1 can be
   verified.
5. BecomingOne, Shanks and Simple Rituals bind in their first Supabase builds.
6. App Attest and Play Integrity before phone login: phone-OTP sessions without attestation stay
   unbound, and therefore see nothing.

## Decisions (Nick, 2026-09-30)

- **N1. Keep D1 (shared identity) and choose (a), or reverse D1 and choose (b)?** **Decided: (a), D1 kept.**
- **N2. Anonymous sessions may self-assert their app until upgraded?** **Decided: yes.** An
  anonymous uid holds only its own app's data. The alternative is attestation before the first
  anonymous write, which means a store build for GoodParts before step 4.
- **N3. Backfill every existing production session as `goodparts` at enforcement?** **Decided:
  yes.** Production shows no other app's sessions, and the June `SimpleRituals` test session is left
  unbound.
- **N4. When phone login launches, is App Attest / Play Integrity required on every phone-OTP
  sign-in?** **Decided: yes.** Without it, (a) cannot tell apps apart for phone-only users, and
  GOO-831 criterion 1 fails for them.

## Amendment — 2026-10-07: the binding, the hook and the id_token rules (GOO-855)

A design review of the GOO-855 build plan changed the scope of the build and tightened the
id_token rules above, following Nick's decisions D1–D3. Where this section and option (a) above
disagree, this section wins.

**Scope (D1).** GOO-855 now ships `private.session_apps`, `private.bind_session_app` and the
hook, as well as the `bind-session` function. Its own criterion ("carries `app=goodparts` after
refresh") cannot be tested without them. GOO-854 keeps the backfill of existing sessions and the
report-only RESTRICTIVE policies, is blocked by GOO-855, and runs the backfill again just before
GOO-857 enforces.
- The hook is `private.custom_access_token_hook(event jsonb)`: SECURITY DEFINER, owned by
  `postgres`, `STABLE`, `search_path` empty, `lock_timeout` 100 ms. Only `supabase_auth_admin`
  can execute it. It never raises (a warning, then the event unchanged) and never writes.
  "Drops an asserted binding" above means "does not stamp it": the row stays, and the hook
  returns the event unchanged once the user is no longer anonymous.
- A token with a non-null `claims.client_id` is stamped only when two things hold, and then with
  the `app` recorded in the allowlist row, before any `session_apps` lookup:
  1. **The owner allowlisted it.** The `client_id` has a row in `private.oauth_client_apps`
     (columns `client_id`, `app`, `approved_by`, `approved_at`, `note`). The allowlist is empty
     by default. Only the owner inserts a row, as `postgres` in the SQL editor, and each row
     records who approved it in `approved_by`. No API role, `service_role` included, holds any
     privilege on the table (rollback runbook §5).
  2. **The client is confidential.** `auth.oauth_clients` has a row whose `id` is that
     `client_id` (GoTrue puts the client's `id` uuid, as a string, in `claims.client_id`; the
     table has no `client_id` column), with `deleted_at` null, `client_type = 'confidential'`
     and `token_endpoint_auth_method` other than `'none'`. The enum `auth.oauth_client_type` has
     two labels, `public` and `confidential`; the method is one of `client_secret_basic`,
     `client_secret_post` or `none`.

  A token that fails either check passes unstamped: the `client_id` rule adds no `app`. The hook
  only reads `client_id`, the allowlist and `auth.oauth_clients`.
- **A public client can never be bound to an app by its `client_id`.** A public client uses PKCE
  and has no secret, so its `client_id` is not a credential: code in any app on the project can
  start that client's authorization flow, consent with its own session and exchange the code.
  An allowlist row for a public client would hand its stamp to whichever app ran the flow. So
  the hook ignores an allowlist row whose client is public (or deleted), and the owner must not
  add one (runbook §5). On 2026-10-07 production's only OAuth client is public, with
  `token_endpoint_auth_method = 'none'`, not deleted: the ChatGPT connector, which registered
  itself dynamically as public / none.
- Why an allowlist rather than "any `client_id`": dynamic client registration is on in
  production, and `/auth/v1/oauth/clients/register` is unauthenticated. Code inside BecomingOne
  or Shanks (a third-party SDK included) could register its own client, approve consent with
  that app's session, exchange the code, and hold a token with a `client_id`. Under the
  original rule that token would be stamped `goodparts` and, once GOO-857 enforces, read the
  whole GoodParts journal. A `redirect_uri` check does not help: the consent API returns the
  code to whoever calls it. So the `client_id` rule alone does not close ADR 021 D4. The
  owner-reviewed allowlist limits the stamp to clients the owner approved, and the confidential
  check limits it to clients whose tokens only the secret's holder can obtain. Neither is enough
  alone: an allowlisted public client can still be driven by any app's code.
- **GOO-857 is gated on the connector's binding.** Today the ChatGPT connector is a public client,
  so allowlisting it would change nothing: the hook ignores the row, and the owner must not add
  it. Before GOO-857 enforces, the connector needs either a confidential registration (a
  `client_type = 'confidential'` client with a secret, then an allowlist row for its `id`) or a
  different binding that does not rest on `client_id`. Until then the connector's tokens carry no
  `app` and, once the policies enforce, would see nothing.
- `private` is not exposed through PostgREST, so the function calls a thin
  `public.bind_session_app` wrapper that only `service_role` can execute.

**Google: the app comes from `azp`, not `aud` (D2).** GoodParts always passes its web client ID
as `serverClientID`, so a GoodParts Google id_token has `aud =
775330661162-r8a0o72ma7shefin0qs0c1mh4j5e0jtv.apps.googleusercontent.com` on both platforms.
BecomingOne uses the same web client, so `aud` is shared and cannot tell the apps apart. The
function therefore requires that exact `aud` and a present `azp`. It maps `azp` `…uue2…` (iOS)
and `…9hus…` / `…ap0t…` (Android) to `goodparts`. Any other `azp`, including BecomingOne's
`…jivj…` and `…i35b…`, or a missing one, is refused with 403. **Residual risk:** an Android
client ID is bound to a package name and signing certificate, but a Google iOS client ID is not
bound to the bundle. Another iOS app that embeds GoodParts' iOS client ID can obtain a token
with GoodParts' `azp`. App Attest (N4) is what closes that gap.

**Apple.** Apple has one issuer, `https://appleid.apple.com`, not two. `aud` must be the bundle
ID `com.feelingmindful.goodparts`. The Services ID `com.feelingmindful.goodparts.auth`, which is
also among production's Apple client IDs (`auth-config-drift.json`), is refused, because it is not evidence of the
app. Each provider has a fixed verification tuple (JWKS, issuers, audience), chosen by the
request's `provider` and never by the unverified `iss`. Only RS256 is accepted, `iat`, `exp`
and `sub` are required, the maximum token age is 10 minutes, and the clock tolerance is 60 s.

**Nonce: the rule depends on the provider (D3).** This deviates from option (a), which listed
`nonce` among the checks.
- **Apple:** if the token has no `nonce` claim, accept it. GoodParts builds before 1.0.4 send
  none. If the claim is present, require the raw nonce in the request and match lowercase
  `hex(sha256(raw))`.
- **Google:** ignore the claim. On iOS, GoogleSignIn/AppAuth adds a nonce of its own that the
  app never sees, and RNGoogleSignin 16.1.5 has no nonce option. Requiring it would refuse every
  iOS Google bind.
- **Follow-up GOO-1000:** a client-generated Apple nonce at the next store build. The app adds
  `expo-crypto` (not in the app today), generates a random raw nonce, passes `sha256(raw)` to
  Apple's `signInAsync` and the raw value to `signInWithIdToken` / `linkIdentity` and to
  `bind-session`, which then requires the claim on newer runtimes. A server-issued nonce (a
  challenge the server mints and stores) was considered and is not what GOO-1000 builds. A
  client-generated nonce ties the token to one sign-in attempt, but not to a server challenge,
  so it does not by itself stop replay of a stolen token. The replay ledger and the
  session-age rule below limit a replayed Apple token, before and after GOO-1000.
  - **Client side built (2026-10-25, GoodParts 1.0.4, SDK 58 store build):** `appleToken` sends
    `sha256(raw)` to Apple and passes the raw nonce to `linkIdentity`, `signInWithIdToken` and
    `bind-session`.
  - **Server side (2026-10-29, goodparts-6dg), GoodParts Apple tokens only.** `bind-session`
    cannot tell a runtime apart: the 1.0.4 client sends no version in the body, the headers or
    the caller JWT (`x-client-info` is supabase-js's own version, 2.117.3 in 1.0.3 and 1.0.4
    alike). What 1.0.4 sends and no earlier build ever did is the raw nonce, so the rules key on
    it:
    - **R1, always on:** a raw nonce in the request beside a token with no `nonce` claim is 403
      `nonce_missing`. A genuine token always echoes the hash the sheet was given, and
      `appleToken()` is the only producer of a GoodParts Apple token (every bind in the flow
      reuses the one `{token, nonce}` pair it returned), so this shape is never a real sign-in.
      This closes the D3 deviation for 1.0.4 and later.
    - **R2, a switch:** no raw nonce and no claim is a build before 1.0.4. It binds while the
      function's `APPLE_NONCE_REQUIRED_APPS` (a comma list of app names) does not name
      `goodparts`, and each such bind logs `apple_nonce_absent` with the uid, so the share of old
      runtimes is readable from the function logs. Setting the variable to `goodparts` turns the
      same request into 403 `nonce_required`; that is the retirement step, to take when the
      `apple_nonce_absent` rate has been negligible for a release cycle. No redeploy is needed.
    - **The bound, stated plainly:** a client that omits the raw nonce looks like 1.0.3 until R2
      is switched on. It gains nothing beyond what any 1.0.3 user has: the token must still be
      a genuine RS256 Apple token for the GoodParts bundle id, under ten minutes old, unreplayed,
      with `sub` among the caller's own identities and a session no older than the token. The
      nonce adds "minted for this sign-in attempt"; its absence allows a user's own fresh token to
      be presented from another client within ten minutes, which is the deviation this ADR
      accepted on 2026-10-07.
    - Shanks, BecomingOne and Simple Rituals keep the 2026-10-07 rule unchanged: a claim is
      checked when present, and a claimless token binds.

**Replay and session age.**
- The replay ledger, `private.id_token_replay`, is keyed on sha256 of the **decoded signature
  bytes**, not the compact JWS. Flipping the unused trailing bits of the base64url signature
  would otherwise produce a "new" token. Keys are kept until at least the token's `exp` plus the
  tolerance, then pruned by the bind function and an hourly `pg_cron` job. The ledger is a
  separate table, so a sign-out cascade on `session_apps` does not erase it. The same key on a
  different session is refused (`replayed`); the same key on the same session is idempotent.
- The session must not predate the token that binds it: `auth.sessions.created_at >= iat - 60 s`,
  so a fresh token cannot bind a session minted earlier (`session_older_than_token`). An old token
  binding a later session is bounded by `verify.ts`'s 10-minute `maxTokenAge` (`token_too_old`).
- `bind_session_app` takes the uid and `session_id` from the caller's access token, verified with
  `getUser()`, never from the request body. It requires an `auth.identities` row for that uid
  with the same provider and `sub`.
- The first bind is still immutable, with one exception: `asserted` can be upgraded to verified
  evidence for the same session and the same app. A different app returns 409. The upgrade is not
  how an anonymous user who links Apple or Google gets verified: GoTrue's id_token grant with
  `link_identity` issues a new session, and that session binds `id_token_aud` directly. The old
  anonymous session keeps `asserted`, so the hook stops stamping it once the user is permanent, and
  `session_older_than_token` refuses the token there. The upgrade stays as a defence for a session
  younger than the token, and for GOO-858's attestation evidence.

**Rollout: two PRs.** A merge to `main` publishes the GoodParts OTA. So PR1 ships the migration
(applied at merge) and the `bind-session` function, which is deployed by hand. The owner then
enables the hook in production after read-only prechecks. PR2, the client that calls
`bind-session`, merges only after the function is deployed and the hook is verified in
production. Today nothing reads the `app` claim (GOO-854's report-only policies have not
landed), and until GOO-857 enforces nothing depends on it, so turning the hook off is a safe
rollback (`apps/goodparts/docs/rollback-runbook.md` §5).

## Appendix: evidence

The scripts ran against a scratch copy of `backend/supabase` on shifted local ports, never against
production. Production was read with aggregate `SELECT`s only.
- `repro.sh`: the cross-app matrix above.
- `option-a-prototype.sql` and `option-a-check.sh`: the hook, the binding table and three
  restrictive policies, and the bound/unbound matrix.

These are recorded in GOO-853 and are not committed. They are spike tooling, not migrations.

GoTrue facts (supabase/auth source):
- Hook input is `{user_id, claims, authentication_method}` (`internal/hooks/v0hooks/v0hooks.go`).
- The hook runs on refresh (`internal/tokens/service.go`, `GenerateAccessToken`).
- The id_token `aud` is checked, then dropped (`internal/api/token_oidc.go`).
- `auth.sessions.user_agent` is the raw request header, so it is spoofable and not evidence
  (`internal/models/refresh_token.go`).

## Related

- ADR 021 (`021-phone-otp-login-shared-identity.md`, PR #720): §1 privacy risks; D1, D2, D4, D12,
  D17.
- GOO-853, GOO-831 (criterion 1), GOO-822, GOO-834 (ChatGPT `client_id` in the pgTAP matrix),
  GOO-667 (scenario c).
