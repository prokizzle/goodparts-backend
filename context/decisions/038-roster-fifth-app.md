# 038 — The Roster joins the shared backend as its fifth app

**Status: Accepted 2026-11-02** (Nick, relayed by coordinator session goodparts-a9; bead
goodparts-3sb, epic goodparts-3gt). Applies [022](022-app-scoped-sessions.md) and
[037](037-no-cross-app-data-use.md) to a fifth app. Replaces the separate-project proposal on
the company wiki's seed-pack page (`wiki/concepts/goodparts-seed-pack-backend.md`). That page
was a workshop proposal Nick never confirmed.

**Superseded for The Roster v1, 2026-11-05:** the app runs fully on the device, with no account
and no Supabase call ([apps/roster decision 007](../../../apps/roster/context/decisions/007-on-device-no-backend-v1.md),
goodparts-f2fl). The server work below is applied and stays. A later Roster version that adds an
account starts from this decision.

## Context

The Roster is a new app, specified on the company wiki (`wiki/concepts/roster-tracker-app.md`).
It needs what every app on this backend already gets: accounts, sessions scoped to the app,
account deletion, data export, consent, entitlements, per-app identifiers and CI.

There were two ways to host it:

1. **The same Supabase project** as GoodParts, BecomingOne, Shanks Awareness and Simple Rituals
   (`leedktubqleobkmejral`), with its data scoped by the access token's `app` claim (022).
2. **A separate Supabase project**, as the wiki's seed-pack page proposed.

The shared project already has the per-app machinery: the `app` claim, `require_app(...)`
allow-lists, `session_apps`, the `bind-session` audience map, `delete_app_data(p_app)`,
`export_account_data`, the consent ledger per (uid, app) and the server-side kill switches
(034). A second project would rebuild all of it, and add a second set of migrations, edge
functions, secrets, drift checks and bills to run.

The wiki also kept The Roster parked behind the GoodParts ad test (the CFO money gate,
`roster-tracker-app.md`, Money gates item 1). Nick lifted that gate for build work on
2026-11-02.

## Decision

- **Same project, fifth app.** The Roster runs on project `leedktubqleobkmejral` and is scoped by
  the `app` claim, as 022 sets out. It is not a separate Supabase project.
- **Identifiers.** App slug and `app` claim value `roster`. iOS bundle id and Android package
  `com.feelingmindful.roster` (goodparts-r8i, closed). The App Store name is still open
  (goodparts-niw).
- **037 applies in full.** The Roster reads and writes only its own data. No backend job, admin
  tool or support path reads another app's data to serve The Roster, or The Roster's to serve
  another app. A later handoff to BecomingOne, or any other feature that uses data across apps,
  ships with its own consent kind, asked and recorded per (uid, app) and checked on the server
  before the first read, as 037 requires.
- **The pipeline is not decided here.** The GOO-1119 spike compares on-device processing with
  Private Cloud Compute against the cloud worker; goodparts-068 decides from its findings. Until
  then only work that both options share is planned.
- **No ad-test gate.** The Roster's build work no longer waits on the GoodParts ad test. Spending
  still goes through the company account, and store products and prices stay Nick's.

### The trade-off accepted

- **Accepted risk:** one project means one blast radius. A breach of the project (a leaked
  service-role key, a database compromise, an RLS mistake on a shared table) reaches every app's
  data, The Roster's included. A separate project would have confined it.
- **What it buys:** nothing extra is spent. No second project bill, no second copy of the
  per-app machinery, and no second set of migrations, edge functions, secrets and drift checks.
- **What limits the risk:** 022's per-app RLS and the `app` claim keep one app's token out of
  another app's tables. Until GOO-857 drops the `app is null` branch, a token with no `app`
  claim is still admitted, so this barrier is not yet complete (037, Consequences).

## Consequences

- Each Roster table joins the existing per-app machinery: an `app` check in its RLS,
  `delete_app_data('roster')`, `export_account_data` and the account-deletion scope. The pgTAP
  app matrix must show a Roster token cannot read GoodParts tables, and the reverse. Epic
  goodparts-3gt holds that work.
- The privacy copy that 037 adds ("a shared account does not combine data") must cover The
  Roster when it ships with a sign-in.
- Root `CLAUDE.md` lists The Roster among the apps the backend serves.
- The company wiki still shows a separate project and the ad-test gate. It is corrected through
  the GRK channel, not from this repository.

## Related

- [022 — App-scoped sessions](022-app-scoped-sessions.md)
- [034 — Kill switches live in Supabase](034-server-side-kill-switches.md)
- [036 — On-device pipeline: not now](036-on-device-pipeline.md)
- [037 — One shared sign-in, no cross-app data use](037-no-cross-app-data-use.md)
