# Breach containment recipes (GOO-903)

> **Not legal advice.** Compliance-reviewer work product; see `breach-runbook.md`. These are the
> two day-0 steps the runbook says cannot wait: preserving evidence (runbook Phase 2, step 1) and
> revoking a leaked Supabase key (Phase 2, steps 2 and 3). Checked against production and the
> Supabase docs on **2026-10-01**; re-check the "Verify" lines at incident time. Worker hosting
> updated on **2026-10-07** (GOO-999): the worker now runs on AWS EC2 (GOO-945), and Cloud Run
> `goodparts-worker` is only a webhook relay.

## 0. Where everything is

Nothing here should need looking up at 2am.

| System | Identifier | Region | Holds |
|---|---|---|---|
| Supabase project (all four apps) | `leedktubqleobkmejral` (`https://leedktubqleobkmejral.supabase.co`) | | Database, auth, storage, Edge Functions (`apple-revoke`, `bind-session`, `embed-query`, `recall-answer`, `suggest-part-names`, `transcribe`), logs |
| GCP project | `goodparts-prod` | `us-central1` | Cloud Run `goodparts-worker`, since GOO-945 (2026-10-07) only a request-only relay: it forwards `POST /webhooks/transcription` and `/webhooks/revenuecat` to the AWS worker and holds no worker code, database access or credentials; Cloud Run `simpleritualsapplerevoke` (Simple Rituals Apple revoke function); Secret Manager (the source the worker's secrets were copied from); Cloud Logging (relay request logs); Firebase |
| AWS account | `063331380238` | `us-east-1` | The Supabase pipeline worker: one EC2 host in CloudFormation stack `goodparts-worker` (stack output `InstanceId`), container `goodparts-worker` run by systemd unit `goodparts-worker.service`, public at `https://worker.goodparts.ai`; its bounded Docker logs and encrypted EBS volume; SSM Parameter Store SecureStrings under `/goodparts-worker/`; ECR repository `goodparts-worker`; Amazon Bedrock through the host's instance role (the old federated role `goodparts-worker-bedrock` stays until the relay is retired); CloudTrail event history |
| Sentry | organization `feeling-mindful` | | Errors and traces with user ids |
| Vercel | the GoodParts web project (`apps/goodparts-web`) | | Web app, MCP connector, OAuth; env `SUPABASE_SECRET_KEY` |
| EAS | one project per app (`apps/goodparts`, `apps/becomingone`, `apps/shanks-awareness`, `apps/simplerituals`) | | Builds and OTA updates; the production environment holds each app's `EXPO_PUBLIC_SUPABASE_*` key |

Which surface reads which Supabase key (from the code, and from `edge_logs`, on 2026-10-09; GOO-1022):

| Surface | Variable | Key type it should hold |
|---|---|---|
| GoodParts, BecomingOne apps | `EXPO_PUBLIC_SUPABASE_ANON_KEY`, falling back to `EXPO_PUBLIC_SUPABASE_KEY` | Publishable (`sb_publishable_`). A 24-hour `edge_logs` sample on 2026-10-09 shows every current GoodParts, BecomingOne and Shanks build sending it; the local `apps/goodparts/.env.local` uses it too. An older installed build could still send the legacy `anon` JWT: the 72-hour sweep (GOO-1022 S6) checks before the legacy keys are disabled |
| Shanks Awareness, Simple Rituals apps | `EXPO_PUBLIC_SUPABASE_KEY` | Publishable |
| Worker (`goodparts-worker`, AWS host) | `SUPABASE_SERVICE_ROLE_KEY` from SSM parameter `/goodparts-worker/SUPABASE_SERVICE_ROLE_KEY`, read on the host only when a release activates; also `DATABASE_URL` (database password) from `/goodparts-worker/DATABASE_URL` | Secret (`sb_secret_`): moved from the legacy `service_role` JWT on 2026-10-09 (GOO-1022 S3, parameter version 2) |
| Web (Vercel) | `SUPABASE_SECRET_KEY` | Secret (GOO-1022 S4, 2026-10-09; the unused legacy variables were removed) |
| All six Edge Functions (`apple-revoke`, `bind-session`, `embed-query`, `recall-answer`, `suggest-part-names`, `transcribe`) | `SUPABASE_SERVICE_ROLE_KEY` and, where a function makes a user-scoped client, `SUPABASE_ANON_KEY`, both injected by the platform | The new keys: in the 2026-10-09 `edge_logs` sample, every request the Edge Runtime made carried a secret (`sb_secret_`) or publishable (`sb_publishable_`) key and none carried a legacy JWT key, so the platform fills these variable names with the new keys. No code change is needed to retire the legacy keys |
| Local scripts | `backend/scripts/seed-becomingone-content.mjs`, `tools/meditation-pipeline/publish.py` | Secret, from the operator's shell |

Observed in a 24-hour sample of `edge_logs` on 2026-10-01: client requests used `sb_publishable_`
with ES256 user tokens (so user sessions are already signed by an asymmetric JWT signing key, not
the legacy secret); a few requests used `sb_secret_`; one request still used the legacy HS256
`service_role` key. That was the worker, moved on 2026-10-09 (GOO-1022 S3). The 2026-10-09 sample
shows no legacy-key request at all. Before disabling the legacy keys, GOO-1022 S6 confirms that over
72 hours.

## 1. Evidence export (day 0)

Supabase keeps logs for **7 days**, and every query covers **at most 24 hours** (Management API and
MCP alike). So each source needs **7 or more pulls**: one per day, oldest first, because the oldest
day is the next to disappear. Write the output only to the **restricted incident store**, never to
this repository, Linear or chat.

Sources to pull, in this order:

| Source | Why |
|---|---|
| `edge_logs` | The API gateway: request path and query, method, status, client IP, country, network (`asOrganization`), user agent, API-key prefix and hash, JWT role, subject and session id. **This is "who read what, from where, with which key".** |
| `auth_logs` | Sign-ins, token refreshes, failures |
| `auth_audit_logs` | Auth audit events (actor, action, user) |
| `postgres_logs` | Database statements, roles, errors. `event_message` can contain SQL literal values, which may include user content: keep the file in the restricted store and never copy lines out of it |
| `function_edge_logs` | Requests to Edge Functions, with the same IP, key and JWT fields |
| `storage_logs` | Only if audio or other stored objects may be involved |

`postgrest_logs` is PostgREST process output, not a per-request access record; per-request
evidence for the REST API is in `edge_logs`.

### Option A: a human at a terminal (Management API)

Needs Node 22 and a Supabase personal access token
(https://supabase.com/dashboard/account/tokens). Read-only. Run it from inside the restricted
store's folder:

```bash
export SUPABASE_ACCESS_TOKEN='sbp_...'     # paste; do not save it in shell history files
export OUT="$PWD/supabase-logs"            # a folder INSIDE the restricted incident store
export DAYS=8                              # 8 windows: an empty oldest window proves the edge
node - <<'EOF'
const REF = 'leedktubqleobkmejral';
const SOURCES = ['edge_logs', 'auth_logs', 'auth_audit_logs', 'postgres_logs',
  'function_edge_logs', 'storage_logs'];
const PAGE = 1000;
const { SUPABASE_ACCESS_TOKEN: TOKEN, OUT } = process.env;
if (!TOKEN || !OUT) throw new Error('Set SUPABASE_ACCESS_TOKEN and OUT');
const fs = await import('node:fs');
fs.mkdirSync(OUT, { recursive: true });
const end = new Date(Math.floor(Date.now() / 60000) * 60000);   // the API rounds to the minute
const days = Number(process.env.DAYS ?? 8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function query(sql, start, stop) {
  const url = new URL(`https://api.supabase.com/v1/projects/${REF}/analytics/endpoints/logs`);
  url.searchParams.set('sql', sql);
  url.searchParams.set('iso_timestamp_start', start.toISOString());
  url.searchParams.set('iso_timestamp_end', stop.toISOString());
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${TOKEN}` } });
    if (res.status === 429 && attempt < 6) { await sleep(5000 * attempt); continue; }
    const body = await res.json();
    if (!res.ok || body.error) throw new Error(`${res.status} ${JSON.stringify(body.error ?? body)}`);
    return body.result ?? [];
  }
}
for (let d = days; d >= 1; d--) {                                 // oldest window first
  const start = new Date(end - d * 864e5), stop = new Date(end - (d - 1) * 864e5);
  for (const source of SOURCES) {
    const rows = [];
    for (let offset = 0; ; offset += PAGE) {
      const page = await query(
        `select id, timestamp, source, event_message, toJSONString(log_attributes) as attrs
         from logs where source = '${source}'
         order by timestamp, id limit ${PAGE} offset ${offset}`, start, stop);
      rows.push(...page);
      if (page.length < PAGE) break;
    }
    const file = `${OUT}/${source}_${start.toISOString().slice(0, 16)}Z.json`;
    fs.writeFileSync(file, JSON.stringify({ ref: REF, source, start, stop, rows }, null, 1));
    console.log(`${source} ${start.toISOString()} → ${rows.length} rows`);
  }
}
EOF
shasum -a 256 "$OUT"/*.json > "$OUT/SHA256SUMS"   # integrity record for the incident file
```

Record in the incident record: the run time (UTC), who ran it, the row count per file and the
`SHA256SUMS` file's own hash. Run it again on day 1 if the incident window is still open, and
before day 7 for anything that happened after the first run.

### Option B: Claude through the Supabase MCP

Call `query_logs` with `project_id: "leedktubqleobkmejral"`, an explicit `iso_timestamp_start`
and `iso_timestamp_end` no more than 24 hours apart, and the same SQL as Option A, one call per
source per day, paging with `offset` while a page returns 1,000 rows. Claude saves each result
only into the restricted store and reports counts, never rows, back into chat.

### Narrowing once the leak is known

After the full export, these queries find the incident inside it (same 24-hour windows):

```sql
-- Every request made with a given key, by hour and client IP
select toStartOfHour(timestamp) as hour,
       log_attributes['request.headers.cf_connecting_ip'] as ip,
       log_attributes['request.cf.asOrganization'] as network,
       log_attributes['request.sb.apikey.apikey.prefix'] as key_prefix,
       log_attributes['request.sb.jwt.apikey.payload.role'] as legacy_key_role,
       log_attributes['request.sb.jwt.authorization.payload.role'] as jwt_role,
       log_attributes['request.path'] as path, count() as n
from logs
where source = 'edge_logs'
  and (log_attributes['request.sb.jwt.authorization.payload.role'] = 'service_role'
       or log_attributes['request.sb.jwt.apikey.payload.role'] = 'service_role'
       or log_attributes['request.sb.apikey.apikey.prefix'] like 'sb_secret_%')
group by hour, ip, network, key_prefix, legacy_key_role, jwt_role, path
order by hour;
```

```sql
-- Which accounts a given IP or session touched (subject = user id)
select log_attributes['request.sb.jwt.authorization.payload.subject'] as user_id,
       min(timestamp) as first_seen, max(timestamp) as last_seen, count() as n
from logs
where source = 'edge_logs'
  and log_attributes['request.headers.cf_connecting_ip'] = '<IP>'
group by user_id;
```

A service-role read carries no user subject: scope it from the paths, query strings
(`request.search`) and `content_range` response headers, and treat every row the key could read
as exposed unless the logs prove otherwise.

### The rest of the day-0 list

| Source | Command or place |
|---|---|
| GCP admin activity (400 days) | `gcloud logging read 'logName:"cloudaudit.googleapis.com%2Factivity"' --project goodparts-prod --freshness=30d --format=json > gcp-admin-activity.json` |
| GCP Secret Manager access | Same, with `protoPayload.serviceName="secretmanager.googleapis.com"`; data-access logs exist only if enabled |
| Cloud Run relay logs (30 days) | `gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="goodparts-worker"' --project goodparts-prod --freshness=30d --format=json > relay.json`; same for `simpleritualsapplerevoke`. Since GOO-945 (2026-10-07) these cover only the webhook relay: request path (including the `entry_id` query) and status. Lines from the old worker revisions, before that date, may still be here if Cloud Logging has not expired them |
| Worker host logs (short-lived) | **30 days of worker logs are not kept anywhere.** The worker's Docker logs on the AWS host are capped at 3 files of 10 MB (`--log-opt max-size=10m --log-opt max-file=3`), so older lines rotate out. Copy them at once: open an SSM Session Manager session on the stack's `InstanceId` (no SSH), check `systemctl status goodparts-worker`, and save the `goodparts-worker` container's Docker logs into the restricted store. Treat them as sensitive. A release removes the old `goodparts-worker` container and its Docker logs. Copy the host logs before running `./worker/deploy.sh` |
| Worker evidence that lasts | Sentry (below); Supabase tables such as `worker_job_runs`, `llm_calls` and `worker_host_samples` (query them into the restricted store; `worker_host_samples` holds host and container numbers only, one row a minute for 30 days); CloudTrail (next row) for AWS API calls, including SSM sessions, commands and parameter writes |
| AWS CloudTrail (90 days) | `aws cloudtrail lookup-events --region us-east-1 --start-time <ISO> --end-time <ISO> --output json > cloudtrail.json` (account `063331380238`; management events only) |
| Sentry | Organization `feeling-mindful`: export the affected users' issues and events for the window |
| Vercel | Runtime logs for the web project, exported immediately (short retention) |

## 2. Supabase key compromise

Find out **which** secret leaked before touching anything. The prefix tells you: `sb_secret_`,
`sb_publishable_` (public by design; not a breach on its own), a JWT whose payload says
`"role":"service_role"` (legacy service-role key) or `"role":"anon"` (legacy anon key, public by
design), the legacy JWT secret itself, a JWT signing key, or the database password in
`DATABASE_URL`.

**Do not "rotate the JWT secret" as a first move.** On this project that would not revoke an
`sb_secret_` key at all, and revoking the legacy JWT secret requires turning off the legacy `anon`
and `service_role` keys first (Supabase: "before you revoke the legacy JWT secret, you must disable
the `anon` and `service_role`"; https://supabase.com/docs/guides/auth/signing-keys). Any shipped
app build that still carries the legacy `anon` key stops working until it gets an OTA or a store
update.

### (a) A leaked `sb_secret_` key: revoke it on its own

No user-facing break if the worker release succeeds; do this first and fast. The release
briefly stops the worker, and a failed health check leaves it stopped (no automatic rollback):
re-run `./worker/deploy.sh` once the parameter is fixed.

1. Dashboard, **Project Settings → API Keys → Publishable and secret API keys**: create a new
   secret key named `incident-<YYYYMMDD>`.
2. Worker (AWS host, since GOO-945): as the `goodparts-worker-deploy` profile, overwrite the SSM
   SecureString parameter `/goodparts-worker/SUPABASE_SERVICE_ROLE_KEY` in `us-east-1` with the
   new key. Pass the value from a file or stdin, never on the command line. The host reads
   parameters only when a release activates, so then run a release from `backend/`. A release
   removes the old `goodparts-worker` container and its Docker logs. Copy the host logs (§ 1)
   before running `./worker/deploy.sh`. Run `./worker/deploy.sh --dry-run`, then
   `./worker/deploy.sh`. To keep the running code, pass
   `--image` with the digest recorded in `/opt/goodparts-worker/current-image` on the host.
   Confirm `https://worker.goodparts.ai/health` returns 200 and a job completes. There is no
   production `--canary`. Do not use `worker/aws/copy-secrets.mjs`: it copies from Cloud Run,
   which now runs only the relay. Secret Manager's `SUPABASE_SERVICE_ROLE_KEY` is no longer read
   by the worker. It still holds the worker's old key, which stops working once that key is
   deleted at step 5.
3. Web: set `SUPABASE_SECRET_KEY` to the new key in the Vercel project's Production environment
   and redeploy production.
4. Scripts: replace the key in the operator's shell for `seed-becomingone-content.mjs` and the
   meditation pipeline.
5. **Delete the leaked key** on the API Keys page. Note the UTC time; requests with it fail from
   then on.
6. Verify with the `edge_logs` query in § 1: no request with the old key's prefix after step 5.

### (b) A leaked legacy `service_role` key

The legacy `anon` and `service_role` keys switch off **together**, and only together. Blast
radius: any surface still sending the legacy `anon` key (an old installed app build; see § 0). The
worker, web, local scripts and all six Edge Functions already use the new keys (§ 0).

1. Do (a) steps 1 to 4 first, so the worker, web and scripts no longer use the legacy key.
2. Edge Functions: nothing to change. All six read `SUPABASE_SERVICE_ROLE_KEY` and
   `SUPABASE_ANON_KEY`, which the platform fills with the new keys (§ 0, verified in `edge_logs`
   on 2026-10-09). At incident time, re-confirm in the § 1 export that requests from the Edge
   Runtime (user agent `Deno/… SupabaseEdgeRuntime`) carry only `sb_secret_` or `sb_publishable_`
   keys; if any carries a legacy JWT key, the injection changed and the function must read
   `SUPABASE_SECRET_KEYS` before the legacy keys go off. Their gateway `verify_jwt` checks the
   caller's ES256 user token, which the legacy-key switch does not touch.
3. Apps: confirm from `edge_logs` which API-key prefixes the apps send. The 2026-10-09 sample shows
   every current build on `sb_publishable_`. If any traffic still uses
   the legacy `anon` JWT (`request.sb.jwt.apikey.payload.role = 'anon'`), set each app's EAS
   production `EXPO_PUBLIC_SUPABASE_KEY` (and `EXPO_PUBLIC_SUPABASE_ANON_KEY`, which wins when
   set) to the `sb_publishable_` key and publish OTAs in this order: **GoodParts** (most user data),
   **BecomingOne**, **Shanks Awareness**, **Simple Rituals** (OTAs for build 24 must be published
   from commit `fa32e0c9`, whose runtime matches that build; main's runtime does not). Confirm
   each from `eas workflow:runs`/`eas update:list`, never from config. An installed app picks up
   an OTA only on its next launch, so some users stay on the old key.
4. **Decide, and record the decision with its time:** turn off the legacy keys now (Dashboard,
   **Project Settings → API Keys**, the legacy keys tab; reversible), accepting that any app still on the
   legacy `anon` key breaks until it updates; or keep them on for a stated number of hours while
   the OTAs land, accepting continued exposure. A leaked `service_role` key reads everything, so
   the strict default is **disable now**.
5. The leaked JWT is still a token signed by the legacy JWT secret, valid for years. Supabase does
   not document whether the gateway refuses it once legacy keys are off when it is sent as a
   `Bearer` token beside a valid publishable key. **Assume it does not**, and revoke the legacy JWT
   secret: Dashboard, **JWT Keys**: the legacy secret should already sit under "Previously used"
   (user tokens are ES256 today); **Revoke** it. Because users' sessions are signed by the ES256
   key, this should not sign anyone out; verify at incident time.
6. Verify with § 1's query: no `service_role` traffic from the attacker's IPs after step 4 or 5.

### (c) The legacy JWT secret or a JWT signing key leaked

Whoever holds it can mint a token for any user or role.

1. If it is the **current** signing key: create a new standby key, **Rotate keys**, then
   **Revoke** the leaked one at once. Access tokens it signed stop working immediately; clients
   refresh to tokens signed by the new key. The publishable and secret API keys are not JWTs, so
   nothing else changes.
2. If it is the **legacy JWT secret**: do (b) steps 1 to 4 (legacy keys off), then revoke it as
   in (b) step 5.
3. Then revoke sessions as in `GOO-654-LAUNCH.md` (GOO-686 section).

### (d) The database password (`DATABASE_URL`) leaked

Copy the worker host logs (§ 1) first. After the reset the worker logs connection errors, which
rotate the 30 MB cap faster, and the release removes the old `goodparts-worker` container and its
Docker logs. Then reset the database password in the Dashboard (**Database → Settings**), write
the new `DATABASE_URL` to the SSM parameter `/goodparts-worker/DATABASE_URL`, and run a worker
release as in (a) step 2. The worker cannot reach the database between the reset and that
release. Check the Supavisor and pgbouncer logs in the § 1 export for connections from unknown
addresses.

### Before launch, so rotation stops breaking shipped binaries

Runbook Gap 13: the worker, web, scripts and all six Edge Functions are off the legacy keys
(GOO-1022, 2026-10-09); confirm in `edge_logs` over 72 hours that no legacy `anon` or
`service_role` traffic remains (S6), then disable the legacy keys (S7). After that, every leak in (a) to (c) is a no-user-impact revocation.
Supabase says the legacy keys keep working only until the end of 2026
(https://supabase.com/docs/guides/getting-started/migrating-to-new-api-keys).
