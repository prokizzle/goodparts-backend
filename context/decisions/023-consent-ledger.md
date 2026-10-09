# 023 — Consent ledger: evidence of grants beside the withdrawal authority

**Status: Accepted 2026-10-02** (GOO-893, under GOO-668 C5). Migration
`20261002000001_consent_ledger.sql`. Coordinates with GOO-836 (an app dimension for cloud consent
and withdrawals) and GOO-852 (stored SMS consent records), so there is one ledger, not three.

## Context

Washington's My Health My Data Act asks for consent to collection and consent to sharing that are
separate and that can be evidenced. The GoodParts cloud grant (`CLOUD_DISCLOSURE`, version
`2026-10-01`) lived on the device only: no server record, lost on reinstall. The server already
had `processing_withdrawals` (20260920000020), the account-level withdrawal record that about
thirteen admit and recovery migrations, the worker (`withdrawalGate.ts`) and the web connector
(`refuseWithdrawnAccount`) read through `has_withdrawn_processing`.

## Decision

**Two tables, one authority.** `processing_withdrawals` stays the only enforcement authority; no
gate changes. `public.consents` is the evidence ledger of affirmative grants and no gate reads it.
Folding withdrawals into consent rows would restate every gate for no benefit.

- **Invariant:** no live consent row coexists with an active withdrawal of the matching scope
  (kind `collection` ↔ scope `collection`, kind `sharing` ↔ scope `optional_sharing`), whether
  the row is the account's own or carried to it by a claim.
  `grant_consent` refuses while withdrawn (`processing_withdrawn`, P0001), and the AFTER INSERT
  trigger `stamp_consents_on_withdrawal` on `processing_withdrawals` stamps the matching live rows,
  own and carried, `revoked_by = 'withdrawal'` with the episode's id. A claim into an account
  that has withdrawn a scope stamps the carried rows of that kind as it links them. That one trigger covers every door: the
  account holder's RPC, the operator's, and the claim carry (20261001000003), which re-creates the
  anonymous side's active episodes as new rows. It is best-effort (a withdrawal never fails on
  bookkeeping); `consents_test.sql` asserts the invariant.
- **Precedence:** active withdrawal > server revoke > server grant > device grant.
- **Reinstating does not re-grant.** The revoked row stays revoked; the app asks again. A grant
  older than any withdrawal of its scope, reinstated or not (`requested_at > granted_at`), is
  refused with the same `processing_withdrawn`, so a grant given offline or held unsent by an
  older bundle cannot come back live past a withdrawal.
- **Per app since GOO-836** (`20261002000008`): the trigger stamps only the withdrawal's app,
  `grant_consent` refuses only while its own app is withdrawn (and only for a grant older than a
  withdrawal of that app), and a claim stamps a carried row only for a destination withdrawal of
  that row's app. Before it the trigger stamped every app (the safe over-revoke).

**The registry.** `public.consent_disclosures (kind, app, version, text_sha256, published_at,
retired_at)` lists every text a person could have been shown. `consents` references it by
foreign key. `grant_consent` refuses an unknown triple, a retired version, and a hash that differs
from the registered one, a version whose `published_at` is still ahead
(`consent_disclosure_not_published`), and clamps `granted_at` to `[published_at, now()]`, so a backfill keeps a
real grant time but cannot invent one. `backend/supabase/manifests/consent-disclosures.json` holds
the same rows; `scripts/consent-disclosures.test.mjs` requires a migration seed for each, and the
app's generated copy holds its hash to the shipped text.

**The ledger row.** `kind` (`collection`, `sharing`, `sms_verification`; a new kind replaces the
check), `app` (default `goodparts`), `version`, `disclosure_sha256`, `channel`, `client_key`
(idempotency, unique per account), `granted_at` (client-claimed, clamped), `recorded_at` (server),
`revoked_at`/`revoked_by`/`revoke_withdrawal_id`, `carried_to`/`carried_at` (the claim link),
`account_deleted_at`, and `evidence` (kind-specific proof such as GOO-852's phone hash, IP and
method; never returned to a client). One live row per account, kind, app and version.

**Doors.** `grant_consent`, `revoke_consent` and `my_consents` are SECURITY DEFINER,
`search_path = ''`, `auth.uid()`-keyed, expected-caller-pinned, EXECUTE for `authenticated`
(anonymous sessions included). `grant_consent` takes the account lock and checks the account still
exists, like `submit_rights_request`; new records are limited to 30 a day (`rate_limits` bucket
`consents`), idempotent hits are free. `revoke_consent` for collection or sharing delegates to
`withdraw_account_processing(scope, p_app)`, so the withdrawal is the revoke:
`revoke_consent('collection', app)` stops ALL collection in that app, not only cloud
transcription (GOO-836 made it per app; before, it withdrew every app and ignored `p_app`).
Nothing calls it today; GOO-852 must not read it as a cloud-only revoke. Owner read is `my_consents()`, not
an RLS SELECT policy, so `evidence` and the client key stay unreadable; the table holds no client
privilege and service_role holds SELECT only (the `rights_requests` lockdown). `sms_verification`
and the operator channel are service-only; their writer (`record_consent_service`, GOO-852) and
operator RPCs are deferred, and the table already supports them.

**Retention.** No foreign key to `auth.users`: rows are evidence that outlives the account, like
`rights_requests`. `retain_consents_on_user_delete` (BEFORE DELETE on `auth.users`) stamps every
row of a deleted account, and every row carried to it, `revoked_by = 'account_deleted'` (live ones)
with `account_deleted_at`, and nulls `evidence` for `sms_verification`, which GOO-852 says goes with
the account, and removes the `ip` key from any other kind's evidence (GOO-933). Only service_role
can read them afterwards. `purge_expired_rights_records` deletes them 5 years after the account's
deletion (GOO-933, Nick's decision 2026-10-07; /privacy publishes it). A live account's rows are
never purged.

**Claims.** A claim's handoff (a consumed claim naming the deleted account, `auth.uid()` the
destination) leaves the anonymous rows under their uid, sets `carried_to`, and hands on rows an
earlier claim carried to it. A consumed claim with no destination session (an operator deleting
an already-claimed journal) has nothing to link to and is stamped like any deletion. Carried rows
are not revoked unless the destination has withdrawn their scope, and not copied: decision 003 (app) keeps the
anonymous grant as consent for that journal's own takes only. `my_consents()` shows carried rows,
flagged `carried`, so the export includes them; the app never restores from one.

## Consequences

- The account export (GOO-892, C4, not yet built) must include the account's full consent
  history; that acceptance item of GOO-893 is tracked on GOO-892. `my_consents()` is capped at
  100 rows (live first, so the app's restore is safe), so the export must page or read through a
  service-side reader without the cap, or history is silently cut.
- Known gap: an anonymous journal's grant still unacknowledged when a claim deletes that account
  is never recorded (`grant_consent` raises `account_claimed` for the gone uid, and the app sends
  only for the signed-in account). The merged takes still upload on it. Closing it means flushing
  the anonymous outbox before the merge claim is minted (app `supabase/auth.ts`).
- `p_app` is client-supplied until 022 / GOO-857 puts an app claim in the JWT; it must then be
  checked against the claim. Today it can only name a registered disclosure.
- No admit RPC requires an active consent row. GOO-1020 (Nick, 2026-10-09) decided they will:
  refuse until re-granted, with no grandfathering, and the app waits for its grant to reach the
  server.
- The ChatGPT connector does require one (GOO-1021): before `search_entries` embeds a query or
  `save_reflection` calls `submit_entry`, goodparts-web reads `my_consents()` and refuses unless
  the account has its own live `collection` row for the app's current disclosure version, the
  same rows the app's `reconcileWithLedger` restores from. A failed or unreadable read refuses too.
- The ChatGPT connector's OAuth consent page records its sharing grant (GOO-917): the web renders
  the wording from a versioned constant, `20261002000005` seeds `('sharing', 'goodparts',
  '2026-10-01')`, and the page calls `grant_consent(..., 'web_oauth_consent', <authorization id>,
  ...)` before `approveAuthorization`. A refused record approves nothing, so a ledger outage
  blocks new connections, and so does a server without `grant_consent`.
  - GOO-932: `20261003000001` seeds `2026-10-03`, whose first paragraph names what the connector's
    tools return after GOO-929 dropped the entry_parts emotion, behaviour, strategy and sensation
    columns, and retires `2026-10-01` for new grants. A new wording is always a new version,
    never an edit. Retirement alone never closes a grant: `retired_at` is read only by
    `grant_consent`, and no gate compares a grant's version with the latest. So whether older
    grants may stay live depends on what the new version says. A pure narrowing (it names nothing
    the older text did not) may leave them live under their own version and hash. A version that
    names anything the older one did not must not: its older live grants are revoked (the OAuth
    grant and the ledger row, as `revoke_connector_sharing` does) or re-consented before it ships,
    or MCP access is gated on a current-version grant. `2026-10-03` names more than `2026-10-01`
    (titles, mood scores, part sentiment, description, summary and dates, relationships, insight
    evidence, prompts), so its migration refuses to run while a live `2026-10-01` sharing grant
    exists. Production had none (0 sharing grants, 0 live OAuth consents, connector off since
    GOO-862), so nobody was asked again.
  - Deploy order for a new sharing version: the migration applies on merge and the web deploys
    separately, so until both land Allow fails closed (`consent_disclosure_retired` from the old
    page, `unknown_consent_disclosure` from the new one). Ship a version only while the connector
    is off, or seed it ahead and retire the old one in a follow-up after the web deploy.
- GOO-996: `20261007000100` seeds collection `2026-10-07`, whose text names AWS (EC2, us-east-1)
  as the worker host where `2026-10-01` named Google Cloud, and retires `2026-10-01` for new
  grants. A new recipient is something the older text did not name, so `2026-10-01` grants must
  not count as consent to it. For the app's collection consent this is enforced on the client:
  `CLOUD_CONSENT_VERSION` moves to `2026-10-07`, and the exact-version rule (app decision 003)
  stops every older device grant and ledger row from counting, parks cloud takes and asks again.
  The migration has no guard like GOO-932's: production holds live `2026-10-01` collection rows,
  a raising guard would block the automatic apply on merge, and `revoked_by` has no "superseded"
  value. Those rows stay live as evidence of what was agreed when. Closing them on the server
  would need a new `revoked_by` value and is a separate decision.
  - Deploy order: the migration applies on merge and the OTA publishes separately. A new bundle
    before the seed gets `unknown_consent_disclosure` (classified rejected: kept, reported once,
    resent, and recorded once seeded, clamped to `published_at`). An old bundle after it gets
    `consent_disclosure_retired` for any new `2026-10-01` grant: the grant stays on the device and
    no server gate reads `consents`, so processing continues without ledger evidence, with one
    Sentry report per install, until the OTA reaches it. That text is inaccurate after the cutover,
    so refusing new evidence of it is intended. Never seed a version ahead with a future
    `published_at`: every grant would be refused until then.
- GOO-1003: `20261008000010` seeds collection `2026-10-08`, the layered consent, and retires
  `2026-10-07` for new grants. The app's first screen is a title and a summary naming categories
  of data and recipients, the purpose and the withdrawal path, with the `2026-10-07` text one tap
  away; the grant is given on the summary, so the registered hash is of the title, summary and
  full text joined by blank lines (`CLOUD_DISCLOSURE_TEXT`), never the full text alone. The
  `2026-10-07` text stays accurate, but a hash of it would not prove the screen the person
  agreed on, so the retirement follows GOO-996's pattern: strict re-consent through the app's
  version bump, no guard, recorded `2026-10-07` rows stay live as evidence, and the deploy-order
  cases are the same (`unknown_consent_disclosure` for a new bundle before the seed,
  `consent_disclosure_retired` for an old bundle after it).
- An in-app ChatGPT disconnect (GOO-901) is a second door that closes a sharing row, and it is not
  a withdrawal. The app revokes the OAuth grant through Supabase Auth's user endpoint, then calls
  `revoke_connector_sharing(p_app)` (`20261002000014`), which stamps the caller's own
  live `web_oauth_consent` sharing rows `revoked_by = 'account_holder'` and writes no
  `processing_withdrawals` row. Never record a disconnect with `revoke_consent('sharing', ...)`:
  that delegates to `withdraw_account_processing('optional_sharing', ...)`, a GoodParts-wide
  withdrawal of optional sharing.
  - The cutoff is Auth's, never the device's: nothing is stamped while any grant on the account is
    live in `auth.oauth_consents`, and otherwise only rows recorded at or before the account's
    latest Auth `revoked_at`. The consent page records before it approves, so every row behind a
    revoked grant precedes the revoke. A slow device clock cannot leave a row live, and a retry
    cannot close a reconnect.
  - Rule: the app must never record a `goodparts` sharing row at the web consent page's version.
    `grant_consent` reuses a live row whatever its channel, so the page would reuse the app's row
    and a disconnect, which stamps only `web_oauth_consent`, would close nothing.
  - Residual window, closed by GOO-935 (`20261002000015`) for RLS and GOO-937
    (`20261002000016`) for definer RPCs. The disconnect is immediate at the MCP server, which asks Auth for the token's
    session on every request (goodparts-web `session-gate.ts`). The connector's access token is an
    ordinary Supabase JWT, and until GOO-935 it kept working directly against PostgREST until
    `exp`, up to 3600 s after the disconnect: measured on a scratch stack, every GoodParts table
    and client-callable definer RPC still answered. The GOO-834 policies were never the gap: they
    refuse every connector token on the four BecomingOne and Shanks tables, live or not. GOO-935
    checks that the `auth.sessions` row the JWT's `session_id` names still exists for the same uid
    and client (`connector_session_live()`), in a RESTRICTIVE `<table>_connector_session_live`
    policy on every other per-user table and on `storage.objects`. Edge functions already refuse:
    each calls `auth.getUser()`. SECURITY DEFINER RPCs bypass RLS, so GOO-937 makes
    `refuse_dead_connector()` (42501 `connector_session_revoked`) the first declaration of every
    client-callable definer function; `connector_definer_liveness_test.sql` calls each one with a
    dead token and holds the set exactly, so a new definer function cannot skip it. That was the
    last gap before re-enabling the connector (GOO-862).
  - The session check fails closed: during an Auth outage the MCP server answers every connector
    call with a 401, and ChatGPT may ask the person to reconnect a healthy connection, as the
    withdrawal gate already can.
- **Amendment 2026-10-08 (GOO-969): the `analytics` kind** (`20261008000200_analytics_consent.sql`).
  The ledger records consent to product analytics (PostHog) per app, against the disclosure Nick
  signed on 2026-10-08. Every processing withdrawal of either scope stamps the app's live analytics
  rows and refuses new ones; turning analytics off is not a withdrawal and files none.
  - **Superseded grants.** `grant_consent` refuses an analytics grant (`analytics_grant_superseded`,
    P0001) whose `granted_at` is not strictly later than the account holder's latest analytics
    revoke in that app, on an own row, a carried row, or the account's marker. A grant given
    offline on one device must not come back live past "off" on another. At an equal instant the
    off wins. A resend of a recorded grant (same client key) still returns its row. The app drops
    a superseded grant and shows the toggle off.
  - **`profiles.analytics_revoked_at`** (`{app: timestamptz}`) is the marker: every off writes it,
    whether or not a live row was there to stamp, so an off that replaced an unsent grant still
    refuses an older grant from another device. It never moves back: the instant is taken under
    the account lock (`clock_timestamp()`, strictly after the marker it replaces), not at
    transaction start, and the write keeps the later of the two.
  - **`profiles.analytics_revoke_receipt`** (`{app: {client_key, at, previous_at, stamped_ids}}`)
    keeps what the latest off in each app did. Server-written, like the marker.
  - **`revoke_analytics_consent(p_app, p_client_key)`** is the one analytics off. It stamps the
    caller's live analytics rows, own and carried, writes the marker and the receipt, and answers
    `{at, previous_at, stamped_ids}`. A resend under the latest off's client key replays that
    answer and stamps nothing. `revoke_consent('analytics', app)` goes through it with no key.
    The app gives every off its own client key: an off that replaces an earlier unrecorded off of
    the same device sends that one first under its own key, then itself, so a replay never
    hides a grant made elsewhere between the two. A grant that replaced the device's own
    unrecorded off is ordered after it from the answer alone: only the rows it stamped count as
    seen, and the grant is re-timed past it only when `previous_at` was a marker the device knew.
  - **The residual window, closed (GOO-1015, 2026-10-09).** `granted_at` is the device's clock and
    the revoke instant the server's, so a grant given just before an off on another device, sent
    from a device whose clock ran fast, could still land live. `grant_consent` now takes
    `p_seen_revoked_at`: the newest server revoke instant the device had seen when the person said
    yes. It covers the ledger's revoked rows, the `profiles.analytics_revoked_at` marker (read
    alongside `my_consents()`), and the device's own recorded offs. An analytics grant is refused as
    `analytics_grant_superseded` when an account_holder revoke is newer than that, whether it is
    the marker or a revoked row, own or carried. Both are server instants, compared in milliseconds
    because the app holds them in milliseconds. The issue proposed a row id. A revoke has no row
    of its own, and an off that found nothing live stamps none, so the device echoes the server
    instant instead. Null (every bundle before this, or a device whose ledger answer did not read
    the marker) leaves the timestamp check alone. A grant replacing the device's own unrecorded off
    moves its seen instant past that off only when nothing else came between, the same rule its
    timestamp follows.
