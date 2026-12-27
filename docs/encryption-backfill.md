# Encryption backfill runbook (decision 031 step 8, GOO-1029)

This runbook seals every content row that dual-write (step 6) has not reached yet: rows written
before dual-write, and the rows of users no worker job has swept since. It then rewrites the
tables and checks that Postgres does not log content.

Running it in prod is an ops step that Nick approves. Nothing here runs on its own. Sealing stays
off until step 4 below.

**Order** (Nick, 2026-10-10, recorded in the GOO-1029 comments, answering decision 031 open
question 2):

1. Purge the orphaned anonymous test accounts.
2. Then run the backfill.

Nothing is deleted without a list Nick has confirmed.

## What the job does

- **Endpoint.** `POST /admin/backfill-encrypt` on the worker (`worker.goodparts.ai`). It sits behind
  the worker's `ADMIN_SECRET`, like the other admin backfills.
- **Per user.** The job is the step-6 sweep (`sealUser`), run per user until a sweep seals nothing.
  That gives it the sweep's guarantees:
  - Whole rows are resealed from what Postgres stores.
  - Each write is a compare-and-set on `xmin`.
  - It takes the account lock in short chunks, and its writes are seal-only.
  - Nothing is sealed once a delete is begun on the account.
- **Round-trip check.** Before any sealed value is written, it is opened again and compared with
  the plaintext it came from (`sealVerified`). A row that fails is not written. It stays pending
  and is counted as `verify_failed`.
- **Idempotent.** Sealed rows are not pending. A user with nothing pending costs one read and gets
  no key.
- **Output.** Counts and error codes only. It never returns content or user ids. The one exception
  is the `next` cursor.

The request body is one of these, and any other body gets `400`:

| Body | Effect |
|---|---|
| `{"dry_run": true}` | Pending rows and users per table. Seals nothing and fetches no key. Answers whether or not sealing is on. |
| empty, or `{"after": "<uuid>", "users": 1..100}` | Seals the next page of users (default 10), in user id order after `after`. Returns `409 sealing_disabled` unless `CONTENT_SEALING_ENABLED` is `true`. |

A page result looks like this:

```json
{"users":10,"sealed":412,"raced":0,"failed":{},"keyFailures":{},"busy":0,"deleteBegun":0,"unfinished":0,"next":"<uuid or null>"}
```

## 0. Preconditions

- [ ] GOO-1024 is applied: the content key, the `goodparts-user-keys` table, and
      `GoodPartsContentKey` on `HostRole` (`backend/worker/aws/README.md`).
- [ ] The worker running in prod includes this change. `GET /health` answers, and the release
      commit is at or after the GOO-1029 merge.
- [ ] Nick has approved this run.
- [ ] **`auto_explain.log_parameter_max_length` reads `0` on prod.**
  - Migration `*_auto_explain_parameter_length.sql` (GOO-1029, Nick, 2026-10-12) sets it as a role
    setting on `authenticator` (PostgREST) and `postgres` (worker, migrations, SQL editor).
    Supabase support confirmed (SU-502715) that supautils lets `postgres` set it.
  - A role setting loads only at login. A backend opened before the migration keeps `-1` for as
    long as it lives. The ones that matter are pooled and long-lived: PostgREST's `authenticator`
    connections, and Supavisor's transaction-mode `postgres` connections, which the worker uses.
    A new connection reading `0` proves only that new logins are covered.
  - Until every one of those backends is recycled, a statement slower than 10 s on one of them
    is logged with its full parameters, which can include content (step 9).
  - Do these in order. Do not start step 4 until all four pass.
    1. **Confirm the migration is applied, and note the time.** Run this in the SQL editor:

       ```sql
       select now() as confirmed_at,
              (select count(*) from supabase_migrations.schema_migrations
                where name = 'auto_explain_parameter_length') as migration_rows,
              (select string_agg(r.rolname, ', ' order by r.rolname)
                 from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
                where s.setdatabase = 0
                  and 'auto_explain.log_parameter_max_length=0' = any (s.setconfig)) as roles;
       ```

       It must show `migration_rows` = 1 and `roles` = `authenticator, postgres`. Write down
       `confirmed_at`; it is T below. `schema_migrations` records no applied-at time, so T stands
       in for it. Every backend that started after T logged in with the setting in place.
    2. **Restart the project:** Dashboard → Settings → General → Restart project, or the
       Management API's restart endpoint. A restart is the one clean way to recycle PostgREST,
       Supavisor and the worker's pooled connections together. Wait until the project reports
       healthy and the worker's `GET /health` answers.
    3. **Prove that no backend is older than T.** Run this with T from step 1:

       ```sql
       select usename, backend_type, count(*)
         from pg_stat_activity
        where usename in ('authenticator', 'postgres')
          and backend_type = 'client backend'
          and backend_start < '<T>'::timestamptz
          and pid <> pg_backend_pid()
        group by 1, 2;
       ```

       It must return **no rows**. This is the check that covers both login paths: each
       `authenticator` and `postgres` session still open must have logged in after the setting
       existed, so each one loaded `0`. If a row remains, find out what holds that connection,
       recycle it, and run the query again.
    4. **Read the setting from a new connection.** Run the step-9 `pg_settings` query:
       `auto_explain.log_parameter_max_length` must read `0`, source `user`.

## 1. List the purge candidates (read-only)

Run this in the Supabase SQL editor (as `postgres`). It reads only.
`retention_sweep_assess` is the retention sweep's own definition of an orphaned anonymous
account:

- anonymous, with no email, phone or linked identity;
- no retention hold;
- no pending or consumed merge claim;
- no open rights request;
- no live subscription.

The query keeps that definition and swaps the sweep's 12-month idle window for 30 days.

```sql
-- Who is held on purpose (the Play demo account must be here). A held account is never listed.
select user_id, reason, created_by from public.account_retention_holds;

select a.user_id, a.last_seen_at,
       (select count(*) from public.entries e where e.user_id = a.user_id) as entries
  from public.retention_sweep_assess() a
 where (a.blocked_by is null or a.blocked_by = 'recent')   -- 'recent' is the 12-month window only
   and a.last_seen_at < now() - interval '30 days'          -- "no recent activity"
 order by a.last_seen_at;
```

An account with no last-seen signal is never listed: a missing signal counts as recent. Save the
result for step 2. Never paste it into Linear or a PR: the user ids are identifiers of real
accounts.

## 2. Nick confirms the list

Send Nick the count and the list through the coordinator. Go on only with the exact list they
confirm. If they drop any id, delete it from the list, and add nothing.

## 3. Delete through the normal account-delete path

`delete_account_core` holds `delete_account`'s own destructive steps:

1. the account lock;
2. the residue register;
3. the `llm_calls` purge;
4. the `auth.users` delete, whose triggers register the vendor erasures and purge the queues.

The retention sweep uses the same function. The block below adds the sweep's safeguards. For each
account it:

- takes the account lock without waiting;
- locks the `auth.users` row;
- checks again that the account is still a candidate.

Any refusal rolls back the whole block, so either the whole list is deleted or none of it is.
An account that is already gone is skipped, so a re-run after an interrupted session is safe.
Paste the confirmed ids into `v_confirmed` and run the block in the SQL editor as `postgres`:

```sql
do $$
declare
  -- The list Nick confirmed, pasted exactly; nothing else.
  v_confirmed constant uuid[] := array['<uuid>', '<uuid>']::uuid[];
  v_uid uuid;
  v_still boolean;
begin
  foreach v_uid in array v_confirmed loop
    if not exists (select 1 from auth.users where id = v_uid) then
      raise notice 'already deleted: %', v_uid;
      continue;
    end if;
    if not public.retention_sweep_try_lock(v_uid) then
      raise exception 'account busy, nothing deleted: %', v_uid;
    end if;
    perform 1 from auth.users where id = v_uid for update;
    select (a.blocked_by is null or a.blocked_by = 'recent')
           and a.last_seen_at < now() - interval '30 days'
      into v_still
      from public.retention_sweep_assess(v_uid) a;
    if v_still is not true then
      raise exception 'no longer a candidate, nothing deleted: %', v_uid;
    end if;
    perform public.delete_account_core(v_uid);
  end loop;
end
$$;
```

Then:

- [ ] Run the step-1 query again. None of the confirmed ids is listed.
- [ ] After about 15 minutes, check that the worker's vendor-erasure drain has settled those
      accounts' `vendor_erasure_inbox` rows.

Purging first also means no key is ever minted for these accounts. The backfill skips them,
because their rows are gone.

## 4. Switch sealing on

Follow "Switching sealing on" in `backend/worker/aws/README.md`:

1. Set `CONTENT_SEALING_ENABLED` to `true`.
2. Run a code release.
3. Check the first `sealing: swept` logs.

Dual-write then seals each user after that user's next job, and the backfill covers everyone else.

## 5. Size the work (dry run)

Keep the admin secret in an environment variable: never put it on a command line others can see,
in a log, or in a chat.

```bash
curl -sS --fail-with-body -X POST https://worker.goodparts.ai/admin/backfill-encrypt \
  -H "Authorization: $ADMIN_SECRET" -H 'content-type: application/json' \
  -d '{"dry_run": true}'
```

`--fail-with-body` makes curl exit non-zero on a 4xx or 5xx and still print the error body. The
error bodies are:
- `401`: wrong secret;
- `400 bad_request`;
- `409 sealing_disabled`;
- `500`, empty: the worker log has `backfill-encrypt: failed` with a code.

Record `pendingRows` and the per-table counts. Decision 031 sized the whole job at about 1 MB.

## 6. Run the backfill

Call the endpoint page by page until `next` is null. The loop stops itself on every stop condition
in the table below:

- **A failed call.** curl exits non-zero on any 4xx or 5xx (`--fail-with-body`). An error body has
  no `next`, so without this check it would read as the end.
- **A body that is not a page.** It must have all of `users`, `failed`, `keyFailures` and `next`.
- **Any row refused** (`failed` not empty, `verify_failed` included), or **any key failure**
  (`keyFailures` not empty).

It prints where it stopped. After a fix, rerun from that `after`. Every page is idempotent, so
repeating one is safe.

```bash
after=null
while :; do
  body=$(jq -nc --argjson after "$after" '{after: $after, users: 25}')
  if ! page=$(curl -sS --fail-with-body -X POST https://worker.goodparts.ai/admin/backfill-encrypt \
      -H "Authorization: $ADMIN_SECRET" -H 'content-type: application/json' -d "$body"); then
    echo "STOP: request failed after=$after: $page"; break
  fi
  echo "$page"
  if ! jq -e 'has("users") and has("failed") and has("keyFailures") and has("next")' >/dev/null <<<"$page"; then
    echo "STOP: not a page after=$after"; break
  fi
  if ! jq -e '(.failed | length) == 0 and (.keyFailures | length) == 0' >/dev/null <<<"$page"; then
    echo "STOP: rows refused or keys unavailable after=$after (see the table)"; break
  fi
  next=$(jq -r '.next' <<<"$page")
  [ "$next" = "null" ] && { echo "DONE"; break; }
  after=$(jq -nc --arg n "$next" '$n')
done
```

Only `DONE` means the pass finished. Read each page:

| Field | Meaning | Action |
|---|---|---|
| `failed.verify_failed` | A sealed value did not open back to its plaintext. Nothing was written for that row. | Stop. This should never happen; it points at the crypto library or the host. Raise it before going on. |
| `failed` with a SQLSTATE | Postgres refused the write, for example a CHECK. | Stop and look at that table's seal guard and constraints. |
| `keyFailures` | One user's keys could not be had: KMS or DynamoDB refused (for example `AwsJsonError:AccessDeniedException`), or the key is shredded, missing or unreadable. `KeyShreddedError` means a deleted account; its rows are going away anyway. | Stop. Fix the IAM or infrastructure, then rerun from `after`. |
| HTTP 500 | Any other failure: database, connection, network or timeout. The call stops there, so the cursor never moves past a user it could not try. | Read the worker log's code, fix, rerun from `after`. |
| `busy` | The user's own write held the account lock. | Picked up by the next pass. |
| `raced` | The row changed between read and write. | Picked up by the next pass. |
| `unfinished` | The user ran out of sweeps for this call (over 10,000 rows in one table). | Run again. |

## 7. Confirm nothing is left

Run the step-5 dry run again. `pendingRows` should be 0. A few rows can be pending again by then:
plaintext written since then, which dual-write seals after that user's next job. For those,
run step 6 once more from the start (`after` null), then repeat the dry run.

Only a count that keeps coming back means something is wrong. Check the table it names before
going further.

## 8. VACUUM FULL

The backfill rewrites every content row once, which leaves a dead copy of each one. `VACUUM FULL`
rewrites each table with only its live rows.

What this does **not** do: the live rows still hold their plaintext until the contract migration
(step 15). That step drops the plaintext columns and runs `VACUUM FULL` again, and that later run
is the one that removes plaintext from the heap. Backups, PITR and WAL keep the old pages until
they age out (decision 031, migration plan step 6).

`VACUUM FULL` takes an `ACCESS EXCLUSIVE` lock, so the app cannot read or write a table while it
runs. The tables are small (seconds each), but run it at a quiet hour.

Connect with `psql` over the direct connection or the session pooler, not the transaction pooler.
The SQL editor and MCP may wrap statements in a transaction, which `VACUUM` refuses.

```sql
set lock_timeout = '5s';   -- give way rather than queue behind a long transaction; just retry
set statement_timeout = 0;
vacuum (full, analyze) public.entries;
vacuum (full, analyze) public.entry_parts;
vacuum (full, analyze) public.entry_persons;
vacuum (full, analyze) public.parts;
vacuum (full, analyze) public.persons;
vacuum (full, analyze) public.insights;
vacuum (full, analyze) public.memory;
vacuum (full, analyze) public.forecasts;
vacuum (full, analyze) public.prompts;
vacuum (full, analyze) public.part_suggestions;
vacuum (full, analyze) public.part_relationships;
vacuum (full, analyze) public.part_visits;
vacuum (full, analyze) public.part_merge_history;
```

## 9. Check what Postgres logs

Once content is sealed, the plaintext copies that remain are the columns themselves (until step 15)
and anything Postgres wrote to its log. Check the settings that decide what the log holds, for the
server and per role or database:

```sql
select name, setting, source from pg_settings
 where name in ('log_statement', 'log_min_duration_statement', 'log_min_error_statement',
                'log_parameter_max_length', 'log_parameter_max_length_on_error',
                'auto_explain.log_min_duration', 'auto_explain.log_parameter_max_length')
 order by name;

select coalesce(r.rolname, '(all roles)') as role, coalesce(d.datname, '(all databases)') as db, c as setting
  from pg_db_role_setting s
  left join pg_roles r on r.oid = s.setrole
  left join pg_database d on d.oid = s.setdatabase,
       unnest(s.setconfig) c
 where c ~ '^(log_|auto_explain\.)'
 order by 1, 2, 3;
```

Values read from prod on 2026-10-10 (pg_settings only):

| Setting | Prod | Expected | Why it matters |
|---|---|---|---|
| `log_statement` | `ddl` | `none` or `ddl` | `mod` or `all` logs every write, including RPC bodies carrying plaintext. |
| `log_min_duration_statement` | `-1` | `-1` | A value of 0 or more logs every statement slower than that, with its parameters. |
| `log_parameter_max_length_on_error` | `0` | `0` | A value other than 0 logs a failed statement's parameters. |
| `auto_explain.log_min_duration` | `10000` | `10000` (unchanged) | Supabase logs the plan and query text of any statement slower than 10 s. |
| `auto_explain.log_parameter_max_length` | `-1` | **`0`** (step 0) | `-1` logs those statements' parameters in full; `0` logs none. |
| per-role settings | `log_statement=none` for `supabase_admin`, `supabase_auth_admin`, `supabase_storage_admin` | nothing that raises logging | A per-role value overrides the server's. |

The two `log_*` settings decision 031 names are as expected. **`auto_explain` is not.** A statement
that runs longer than 10 s is logged with its full parameters, and an RPC that writes content
passes plaintext as a parameter.

Such statements are rare: the app's RPCs time out at 8 s. They are not impossible: the worker and
the `postgres` role have longer timeouts.

**Decided (Nick, 2026-10-10):** `auto_explain.log_parameter_max_length = 0` before the backfill
(step 0). Slow plans stay logged, but without their parameters. **How (Nick, 2026-10-12):** a
migration sets it on the two login roles, `authenticator` and `postgres`. The per-role query above
lists both. The decision is recorded in decision 031.

At this step, check from a new connection that it still reads `0`. If it does not, stop and tell
Nick.

## 10. Record it

Add one line to the backend changelog with:

- the date;
- how many accounts were purged (a count, never ids);
- the sealed totals;
- the final dry-run count;
- the logging decision.

Then tell the coordinator. The run is the precondition for step 9 (the worker reads `_enc`).
