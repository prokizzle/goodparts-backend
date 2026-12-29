# Supabase log archive and the CloudTrail trail (GOO-916)

Runbook gap 8: Supabase keeps its logs for 7 days and answers at most 24 hours per query, and AWS
kept only its 90-day event history. Neither outlived the breach runbook's 60-day scoping window.
Since 2026-10-30 both are kept in one restricted bucket in account 063331380238:

```
s3://goodparts-audit-logs-063331380238/
  supabase/<source>/<YYYY-MM-DD>.json.gz     every Supabase log source, one object per UTC day; expires at 90 days
  cloudtrail/AWSLogs/063331380238/...        the trail goodparts-management; Glacier IR at 90 days, expires at 400
```

The bucket blocks public access, enforces bucket-owner ownership, encrypts with SSE-S3, versions
objects and refuses non-TLS requests. In a versioned bucket "expires at 90 days" places a delete
marker: the object leaves every listing on day 90 and its hidden version is erased 7 days later by
the non-current-version rule, so a log line is physically gone by about day 97 (400 plus 7 for
`cloudtrail/`), within the privacy page's six-month backup bound. Versioning is kept so an
accidental overwrite or delete of evidence is recoverable for those 7 days. Nick chose this
daily copy over the native Supabase log drain ($60 a month per project) and the 400-day CloudTrail
retention to match GCP's `_Required` logs. The privacy page's "Security and access logs: kept 90
days" line describes the `supabase/` prefix and ships only once a day has actually been kept.

## The Supabase archive

`.github/workflows/backend-log-archive.yml` runs `scripts/supabase-log-archive.mjs` on the
self-hosted Linux pool:

- `archive` at 05:30 UTC pulls the previous UTC day of every source in `ARCHIVE_SOURCES` (the
  sources the runbook evidence table names) through the Management API's read-only logs endpoint,
  the same call `context/compliance/breach-containment-recipes.md` § 1 makes by hand, and PUTs each
  as gzip JSON (`{ref, source, day, start, end, row_count, rows}`). An empty day is still written
  with `row_count: 0`. Each object is listed back and its size compared with the bytes sent.
- `check` at 17:30 UTC lists yesterday's object for every source and fails when one is missing or
  empty. That failure is the alert for a day the archive never ran (runner offline, schedule
  skipped); a failure step inside the archive job cannot raise it. GitHub notifies on the failed
  scheduled run exactly as it does for `backend-migration-drift.yml`. Nick chose this over a Sentry
  cron monitor so the alert costs nothing.

Both can be run by hand with `workflow_dispatch` (choose the command; `day` defaults to yesterday),
or locally from `backend/`:

```bash
SUPABASE_ACCESS_TOKEN=... AWS_LOG_ARCHIVER_ACCESS_KEY_ID=... AWS_LOG_ARCHIVER_SECRET_ACCESS_KEY=... \
  node scripts/supabase-log-archive.mjs archive --day 2026-10-29
```

The S3 requests are signed by `scripts/s3-sigv4.mjs` with node:crypto; its test pins the signer to
the worked example in the S3 documentation, so there is no AWS SDK in `backend/scripts`.

**Credentials.** `SUPABASE_ACCESS_TOKEN` is the read-only personal access token the drift job
already uses. `AWS_LOG_ARCHIVER_ACCESS_KEY_ID` / `AWS_LOG_ARCHIVER_SECRET_ACCESS_KEY` belong to IAM
user `goodparts-log-archiver`, whose only policy, `GoodPartsLogArchiverWrite`, allows `s3:PutObject`
and `s3:ListBucket` under `supabase/*` of this bucket. The key exists only as those two repository
secrets; it was written to a 0600 file by `iam-bootstrap` and never printed. Rotation: bead
goodparts-bij (yearly). To rotate, create the second key the same way, `gh secret set` both,
dispatch `archive`, confirm the object, delete the old key.

**Content.** `edge_logs` carry request paths, client IPs and JWT subjects; `postgres_logs` can echo
SQL literals in error lines (the 2026-10-30 pre-flight found none in 2,812 lines). The archive is
personal data: it lives only in this bucket, nothing in the scripts prints a log line (counts and
keys only), and an incident export copies from here into the restricted incident store, never into
the repository, a bead or chat.

## When a run fails

- **`archive` failed for some sources.** The run names each failed key and why (`logs endpoint
  5xx`, `PUT ... failed with 403`, `size ... differs`). The day is still inside Supabase's 7 days:
  fix the cause and dispatch `archive` with `--day` for that day. Writing the same key again is
  safe: a source already kept is left as is, so a rerun only fills the gaps. `archive` refuses a
  day that has not ended and a day older than Supabase's 7 days, which could only be written empty.
- **`check` failed.** Yesterday has no object for a source. If `archive` did not run at all, look
  at the runner pool first (`gh api /repos/prokizzle/goodparts-backend/actions/runners`), then dispatch
  `archive`. If `archive` ran and passed, the key or bucket changed under it: compare
  `objectKey()` with the listing before touching anything.
- **403 from S3.** The archiver's key was deleted, rotated without updating the secrets, or the
  bucket policy changed. `aws iam list-access-keys --user-name goodparts-log-archiver` with
  `iam-bootstrap` is read-only and shows which.
- **Never** widen `GoodPartsLogArchiverWrite` to fix a run: it cannot read, delete or touch
  `cloudtrail/` by design.

## The CloudTrail trail

`goodparts-management` is a multi-region trail with global service events, management events read
and write, no excluded event sources (so KMS and `sts:AssumeRole` are recorded, which the
decision-031 alarm rules in `worker/aws/README.md` need) and log-file validation on. It was created
2026-10-30 23:22 CDT by the temporary user `goodparts-audit-trail-setup` (policy
`GoodPartsAuditTrailSetup`, created and deleted the same day by `iam-bootstrap`). Reading it:

```bash
aws cloudtrail get-trail-status --name goodparts-management            # needs cloudtrail:GetTrailStatus
aws s3 ls s3://goodparts-audit-logs-063331380238/cloudtrail/AWSLogs/063331380238/CloudTrail/us-east-1/2026/10/30/
```

No standing profile holds those rights on purpose; an incident export uses a scoped profile created
for it (iam-bootstrap creates users, profiles and policies, nothing else).
