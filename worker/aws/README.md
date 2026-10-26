# AWS worker deployment (GOO-945)

The checked-in deployment target is one EC2 `t4g.micro` in AWS account `063331380238`,
`us-east-1`. The cutover below ran on 2026-10-07, and production now runs on AWS at
`https://worker.goodparts.ai`. The Cloud Run service, a request-only webhook relay after
cutover, is deleted (GOO-947).
The worker starts only through the migration and single-consumer gates in `deploy.sh`.

The host has a 16 GiB encrypted gp3 disk, standard CPU credits, an Elastic IP, an instance
role, Docker and Systems Manager. Caddy provides HTTPS; only ports 80/443 are public.
Port 8080 is loopback-only. There is no NAT gateway, load balancer or SSH ingress.
At 730 hours/month, the planning cost is approximately $11.06 for compute, IPv4 and disk,
plus ECR storage and traffic. Confirm it against the actual AWS bill; the planning saving
is approximately $45/month. Firebase's separate budget alerts stay.

## Deployment role

The worker is deployed through the `GoodPartsWorkerDeploy` role. Its trust and scoped
permissions are checked in as `deploy-role-trust.json` and `deploy-role-policy.json`.
`iam-bootstrap` only creates identities and profiles. It never deploys, and it is never a
`source_profile` for deployment work.

What the role can and cannot do:

- **It writes no IAM policy, creates no role, and cannot tag or delete the host role** (tags
  could satisfy `aws:PrincipalTag` conditions elsewhere). It can attach only three administrator-owned
  managed policies to the host role: `GoodPartsWorkerSsmCore` (`worker-ssm-core-policy.json`),
  `GoodPartsBedrockInvoke` and `GoodPartsWorkerRuntime` (`worker-runtime-policy.json`: ECR pull
  and `/goodparts-worker/` parameter read). It may detach the AWS-managed
  `AmazonSSMManagedInstanceCore` but never attach it, because that policy allows
  `ssm:GetParameter(s)` on every parameter in the account. `GoodPartsWorkerSsmCore` is the same
  policy (version of 2019-05-23) without those two actions.
- **It creates no stack resource.** `RunInstances`, `CreateVolume`, `CreateSecurityGroup`,
  `AllocateAddress` and create-time tagging are not granted. The only in-place updates
  `deploy-config` lets it apply are security-group rules (`DEPLOY_ROLE_UPDATES`). Any Host
  property, any Tags change, Repository settings (the ECR update handler reads and deletes the
  repository policy) and anything else is an administrator update, because the role lacks the modify
  permissions and CloudFormation would fail midway and fail its rollback the same way. It can
  also change the stack's Elastic IP association, stop or start the instance (both scoped by the
  reserved `aws:cloudformation:stack-name` tag, never the editable `Name` tag), push images, write `/goodparts-worker/*` parameters (SecureString on the
  AWS-managed `aws/ssm` key, so no KMS grant is needed) and run commands on the worker.
- **What it can still reach:** through `ssm:SendCommand` it acts as the host role, so it can read
  the worker's own parameters and call Bedrock. That is the access a deploy needs; it is
  bounded by the three policies above.

### Administrator updates

A reviewed create (`--dry-run --admin` on a missing stack) deletes the empty `REVIEW_IN_PROGRESS`
stack the CREATE change set leaves, as does a refused or failed create. `deploy-config` stops on
any `describe-stacks` error other than "does not exist" instead of treating it as a missing stack.

`deploy-config.sh` never applies infrastructure blindly. It creates a change set, prints it, and
refuses (deleting the change set) when any change adds, removes or replaces a resource, or
touches `HostRole` or `HostProfile`. Those need an administrator profile and `--admin`:

- creating the stack, or replacing `Host`, `SecurityGroup` or `WorkerIp`;
- any IAM change, including the one-time move of the host role from the inline `WorkerRuntime`
  policy and `AmazonSSMManagedInstanceCore` to the managed policies. Under the deployment role
  that update could not roll back (rollback needs `iam:PutRolePolicy`), so a failure would leave
  the stack in `UPDATE_ROLLBACK_FAILED`;
- moving to a new AMI. `AmiId` is a literal id: `deploy-config` passes the running instance's
  AMI on every update, so a newly published Amazon Linux image never replaces the worker. A
  new stack takes the latest AL2023 arm64 AMI. Changing it replaces the instance, which comes
  up without the worker: run a code release afterwards, and plan it as an outage after cutover.

If an administrator update fails and the stack is left in `UPDATE_ROLLBACK_FAILED`, recover as
the administrator, then re-run the update:

```bash
aws cloudformation continue-update-rollback --stack-name goodparts-worker --region us-east-1 \
  --resources-to-skip HostRole   # only the resources the rollback could not restore
aws cloudformation wait stack-rollback-complete --stack-name goodparts-worker --region us-east-1
```

A skipped resource keeps its updated state; the next `--admin` update reconciles it with the
template.

### Owner follow-up, in this order

The live role was created from an earlier, broader draft (it can write inline policies on, and
create, the host role, and launch instances), and it still trusts `iam-bootstrap`.

1. Create `GoodPartsWorkerSsmCore` and `GoodPartsWorkerRuntime`.
2. Replace the live role's inline policy with `deploy-role-policy.json`.
3. As an administrator, run `./worker/deploy-config.sh --admin` (after `--dry-run --admin`
   shows only the `HostRole` modification) to move the host role onto the managed policies.
4. Only then create `goodparts-worker-deployer` (its only permission: `sts:AssumeRole` on
   `GoodPartsWorkerDeploy`), apply `deploy-role-trust.json` and repoint the profile.

The administrator commands, from `backend/`:

```bash
aws iam create-policy --policy-name GoodPartsWorkerSsmCore \
  --description 'GoodParts worker host: SSM agent without account-wide parameter reads' \
  --policy-document file://worker/aws/worker-ssm-core-policy.json
aws iam create-policy --policy-name GoodPartsWorkerRuntime \
  --description 'GoodParts worker host: ECR pull and /goodparts-worker/ parameter read' \
  --policy-document file://worker/aws/worker-runtime-policy.json
aws iam put-role-policy --role-name GoodPartsWorkerDeploy \
  --policy-name GoodPartsWorkerDeploy \
  --policy-document file://worker/aws/deploy-role-policy.json
aws iam update-assume-role-policy --role-name GoodPartsWorkerDeploy \
  --policy-document file://worker/aws/deploy-role-trust.json   # step 4, once the user exists
```

Refresh a managed policy with `create-policy-version --set-as-default`. Then configure the role
profile on top of the deployer user's own profile:

```bash
aws configure set role_arn arn:aws:iam::063331380238:role/GoodPartsWorkerDeploy \
  --profile goodparts-worker-deploy
aws configure set source_profile goodparts-worker-deployer --profile goodparts-worker-deploy
aws configure set role_session_name goodparts-worker-deploy --profile goodparts-worker-deploy
aws configure set region us-east-1 --profile goodparts-worker-deploy
```

### Content key and user-key table (GOO-1024, decision 031)

The stack holds the KMS key `alias/goodparts-content`, which wraps every user's data key. It
also holds the DynamoDB table `goodparts-user-keys`, the only place those wrapped keys live.
Both carry `DeletionPolicy: Retain`. Losing the key makes all sealed content unreadable.

**What the template sets:**

- **The key policy.** Account administrators (the root statement, through IAM) may manage the
  key, including rotation, aliases, `PutKeyPolicy` and scheduling deletion. They get no
  cryptographic action. Only `HostRole` may call `Decrypt` and `GenerateDataKey`, and only
  with the encryption context `app=goodparts`, `purpose=user-dek` and a `user_id`. The call must
  also come from the worker host: credentials EC2 delivered to `Host`'s private IP in the
  stack's VPC (`aws:Ec2InstanceSource*`), used from `WorkerIp` (`aws:SourceIp`). HostRole
  credentials copied off the host, or obtained by editing HostRole's trust to assume it
  directly, are refused. A KMS VPC endpoint would remove `aws:SourceIp` and refuse every call,
  so adding one means changing this statement first. The
  break-glass role may call `Decrypt` with MFA. Every other principal, root included, is
  explicitly denied `Decrypt`, `Encrypt`, `GenerateDataKey*` and `ReEncrypt*`. Everyone is
  denied `CreateGrant`, since a grant would bypass the policy.
- **The table.** Partition key `user_id`, on-demand billing, deletion protection, and
  point-in-time recovery for 7 days. 7 days is the crypto-shred window: a deleted user's key is
  unrecoverable once it passes. Deleting a user writes a permanent tombstone over their item:
  an `UpdateItem` that sets `status=deleted` and REMOVEs every wrapped-DEK attribute. The item
  itself is never deleted, because an absent item would read as a new user and get a fresh key.
  `GoodPartsContentKey` grants `HostRole` only `GetItem`, `PutItem` and `UpdateItem` on the
  table, and explicitly denies `DeleteItem`, `BatchWriteItem` and `PartiQLDelete`, so no policy
  added to `HostRole` later can grant a delete. That Deny only prevents removing the item. IAM
  cannot require a condition on `PutItem` or `UpdateItem`, so keeping the tombstone permanent
  is the code's job: the create stays conditional on `attribute_not_exists`, no write may
  overwrite a tombstone, and every other `UpdateItem` must condition on `status <> 'deleted'`.
  Every read uses `ConsistentRead: true`: an eventually consistent read just after the
  tombstone could still return the pre-tombstone item and its wraps. Table encryption uses the
  AWS-owned key, because the items are already wrapped by the content key.
- **Alarms.** EventBridge rules publish to the `SecurityAlerts` SNS topic (stack output
  `SecurityAlertsTopic`). They fire on:
  - a crypto call on the key by anyone other than `HostRole`;
  - `ScheduleKeyDeletion`, `DisableKey`, `PutKeyPolicy` or `DisableKeyRotation`;
  - `DeleteTable`, `UpdateTable` or `UpdateContinuousBackups` on the table;
  - `UpdateAssumeRolePolicy`, `AttachRolePolicy`, `PutRolePolicy`, a permissions-boundary change
    or `AddRoleToInstanceProfile` on `HostRole`. An administrator update that changes `HostRole`
    raises this once, expectedly;
  - `AssumeRole` of the break-glass role.

**Who can still decrypt.** `HostRole` is whatever runs on the worker host, so anyone holding the
deployer's keys can decrypt every DEK: they push the image `HostRole` runs and may send
`AWS-RunShellScript` to the host. Those calls look like normal `HostRole` use and raise no
alarm. Decision 031's amendment accepts this; treat the `goodparts-worker-deployer` access keys as
worker-compromise material, not as a lesser deploy credential.

**Prerequisites the template does not create:**

- **A CloudTrail trail.** It must log management events, read and write, in us-east-1, and it
  must not exclude KMS events. Without one, none of the rules fire. `Decrypt` and
  `sts:AssumeRole` are read-only events, so the foreign-use and break-glass rules run in
  `ENABLED_WITH_ALL_CLOUDTRAIL_MANAGEMENT_EVENTS` state; the tamper rules watch write events and
  stay `ENABLED`.
- **Break-glass sign-in region.** Break-glass `AssumeRole` calls must go through the global STS
  endpoint or the us-east-1 endpoint. A call through another region's endpoint is logged there,
  where the rule does not see it.
- **The per-user vault decrypt-volume alarm.** It needs the vault's own metrics, so it ships
  with the vault routes (decision 031, step 7).

**Deploy, as an administrator, in this order.** The key policy names the break-glass role, and
`HostRole` references `GoodPartsContentKey`, so both must exist before the stack update:

```bash
# 1. The break-glass role (trust requires MFA under an hour old) and its read-one-key policy.
aws iam create-role --role-name GoodPartsContentBreakGlass --max-session-duration 3600 \
  --description 'GoodParts content key: MFA break-glass unwrap (decision 031)' \
  --assume-role-policy-document file://worker/aws/content-break-glass-trust.json
aws iam put-role-policy --role-name GoodPartsContentBreakGlass \
  --policy-name GoodPartsContentBreakGlass \
  --policy-document file://worker/aws/content-break-glass-policy.json
# 2. The host role's DEK-table and key-use policy.
aws iam create-policy --policy-name GoodPartsContentKey \
  --description 'GoodParts worker host: user-DEK table and alias/goodparts-content (decision 031)' \
  --policy-document file://worker/aws/content-key-policy.json
#    If the policy already exists, publish the edited document as its new default version:
#    aws iam create-policy-version --set-as-default --policy-document file://worker/aws/content-key-policy.json \
#      --policy-arn arn:aws:iam::063331380238:policy/GoodPartsContentKey
# 3. Review, then apply. The dry run must list only Add rows for ContentKey, ContentKeyAlias,
#    UserKeysTable, SecurityAlerts, SecurityAlertsPolicy and the five *Alarm rules, plus the
#    HostRole modification. Any Host, SecurityGroup or WorkerIp row means stop.
./worker/deploy-config.sh --dry-run --admin
./worker/deploy-config.sh --admin
# 4. Subscribe outside the stack, so a later deploy never removes it; confirm the email.
aws sns subscribe --region us-east-1 --protocol email --notification-endpoint <owner-address> \
  --topic-arn "$(aws cloudformation describe-stacks --stack-name goodparts-worker --region us-east-1 \
    --query "Stacks[0].Outputs[?OutputKey=='SecurityAlertsTopic'].OutputValue" --output text)"
```

**After the update:**

- `aws kms get-key-rotation-status` should show rotation enabled.
- `aws dynamodb describe-continuous-backups --table-name goodparts-user-keys` should show PITR
  `ENABLED` with a 7-day period.
- No worker code reads the key until sealing is switched on (below).

**Switching sealing on (decision 031 step 6, GOO-1027).** The worker seals content only when
`CONTENT_SEALING_ENABLED` is exactly `true`. Do this only after the update above is applied and
`GoodPartsContentKey` is attached to `HostRole`:

1. Add `"CONTENT_SEALING_ENABLED": "true"` to `environment` in `runtime.json` and run a code
   release.
2. Check the first sweeps. The worker logs `sealing: swept` with counts. A refused KMS or
   DynamoDB call logs `sealing: sweep failed (reported once)` with an error type, and raises one
   Sentry issue per type. A refusal never fails a job; rows stay unsealed until it is fixed.
3. Check that one user's DEK item exists:
   `aws dynamodb get-item --table-name goodparts-user-keys --consistent-read --key '{"user_id":{"S":"<uuid>"}}' --projection-expression 'user_id,#s,current_version' --expression-attribute-names '{"#s":"status"}'`.
   The projection leaves out the wraps.

To switch it off, remove the line and release again. Values already sealed stay valid, and the
database's seal guard nulls any sealed value that a later plaintext write makes stale. While
sealing is off, the duplicate stages cannot check keyed embedding hashes. They re-embed those
parts and persons, within each run's embed budget.

**Person reconcile mode (decision 031 step 10, GOO-1031 PR2).** `PERSON_RECONCILE_MODE` in
`environment` decides how detect-persons writes a mention. It ships as `shadow`: v1
`reconcile_person` does every write, and the worker's own decision, made on the opened names, is
compared beside it. A disagreement logs `person_reconcile_drift` with a fixed `reason` (`outcome`,
`target`, `create`, `kind`, `relationship`, `guard` for the GOO-938 merge prompt, or
`written_name` for the mention's name) and nothing else. It is an environment value, not
an SSM parameter, like `CONTENT_SEALING_ENABLED`: every `secrets` name must exist in SSM before a
release, and the container's environment is fixed when it is created, so a flip is a release
either way. `deploy.mjs` refuses any value but `shadow` or `apply`.

To switch to `apply`, only after `person_reconcile_drift` has stayed quiet on the released worker:

1. Set `"PERSON_RECONCILE_MODE": "apply"` in `runtime.json` and run a code release.
2. Watch `person_reconcile_stale` (a decision `reconcile_person_sealed` found stale, retried once)
   and `person_reconcile_fallback` (left to v1 after the retry, with its `reason`). A steady
   fallback rate means the decision and the stored rows disagree; switch back.

To switch back, set `shadow` and release again. Both modes write the same rows.

**Name expiry mode (decision 031 step 10, GOO-1144 PR3).** `NAME_EXPIRY_MODE` in `environment`
decides how the rename drain's asynchronous branch expires insights for a departed part name, once
the propagation switch hands part events to it. `exact` (the release value) is the port of
`expire_insights_naming`, held to Postgres by its parity test. `coarse` expires every unexpired
insight of the user instead: the fallback if exact parity fails or its evidence gate slips. It never
changes how prose is renamed. A change is a release; `deploy.mjs` refuses any value but `exact` or
`coarse`.
**Rollback.** Removing these resources from the template deletes the alias, topic and rules,
but leaves the key and table in place, because both are retained. A key scheduled for deletion
can be recovered with `cancel-key-deletion` during its 30-day window.

### Switching the vault on (GOO-1166, decision 031 steps 7 and 13)

The vault routes (`/vault/v1/*`) ship in every image since GOO-1034 PR1, but the worker mounts
them only when `VAULT_ENABLED` is exactly `true` (`src/vault/config.ts`). Until then they answer
the worker's bare 404. Each step below is a production change and needs Nick's approval. Do
them in this order. Each step has its own rollback.

**What the vault reads from its environment.** `createVaultFromEnv` (`src/vault/http.ts`) runs at
boot:

| Variable | Rule | Production today (read 2026-10-21) |
|---|---|---|
| `VAULT_ENABLED` | exactly `true`, or the vault stays off | absent |
| `SUPABASE_URL` | a bare `https` origin, no path or query | in `runtime.json` `environment` |
| `SUPABASE_ANON_KEY` | the public key, never a secret one; sent only as PostgREST's `apikey` | added at release while `VAULT_ENABLED` is `true` (below); never in `runtime.json` or SSM |
| `CONTENT_SEALING_ENABLED` | the vault opens and seals only while this is `true` | `true` in `environment` |

There is no JWT secret: tokens are verified with ES256 against the project's JWKS
(`${SUPABASE_URL}/auth/v1/.well-known/jwks.json`). The keyring is the process keyring the
sealing sweeps already use. With `VAULT_ENABLED=true`, a missing or malformed value throws
`VaultConfigError` at boot. The release's health check then fails and `host-release.sh` stops
the new worker. The queue stops with it, so check the two lines before releasing. The worker also
refuses an `sb_secret_` key and a legacy JWT whose role is not `anon` as `SUPABASE_ANON_KEY`.

**Where `SUPABASE_ANON_KEY` comes from (Nick, 2026-10-21: the host runtime, not SSM).** It is
never committed: `validateRuntime` refuses it in `runtime.json` `environment` or `secrets`. While
`VAULT_ENABLED` is `true`, `deploy.mjs` lists the project's API keys with
`supabase projects api-keys --project-ref <ref> -o json` (the ref comes from `SUPABASE_URL`). It
takes the one entry of type `publishable` whose value starts `sb_publishable_`, and adds it to the
`runtime.json` it sends the host. Anything else stops the release before an image is built:
no such key, two of them, a list it cannot read, or a `SUPABASE_URL` that is not a hosted origin.
Nothing from the list is printed. The key is public, as the app ships one, so the SSM command
history may hold it; the list's secret keys never leave the deploying machine. The legacy `anon`
JWT the app may still send maps to the same `anon` role, so PostgREST treats both alike.

**How the host gets its environment.** `deploy.mjs` sends `host-release.sh` and `runtime.json`
to the host through `AWS-RunShellScript`. On `activate`, the script passes every
`runtime.json` `environment` entry to the container as-is. It also fetches
`/goodparts-worker/<NAME>` from SSM for every name in `secrets`. A missing or empty parameter
aborts the release before the running worker is stopped. The stack (`infrastructure.yaml`) sets
no container environment. Its parameters are only `VpcId`, `PublicSubnetId`, `WorkerDomain`
and `AmiId`. The container's environment is fixed when it is created, so any change here is a
code release.

SSM holds 12 `SecureString` parameters under `/goodparts-worker/`. Their names match the 12 in
`secrets` exactly, and none is vault-specific. This was read from `describe-parameters`
metadata, never values. The deployment role cannot call `ssm:DescribeParameters`.

**Keys and IAM: nothing new.** The vault opens and seals with the same KMS calls and DynamoDB
items as the sealing sweeps. That means `kms:Decrypt` and `kms:GenerateDataKey` on
`alias/goodparts-content`, with the `user-dek` encryption context, plus
`GetItem`/`PutItem`/`UpdateItem` on `goodparts-user-keys`. `HostRole` already has
`GoodPartsContentKey` attached, beside `GoodPartsWorkerRuntime`, `GoodPartsWorkerSsmCore` and
`GoodPartsBedrockInvoke`. The table is `ACTIVE` with deletion protection, and it holds items
because sealing is live. The vault runs in the same container on `Host`, so the key policy's
`aws:Ec2InstanceSource*` and `aws:SourceIp` conditions hold, as long as no KMS VPC endpoint is
added.

Every user is on key version 1, the only version that exists. Each RPC asserts the row's
version (`40001 stale_key_version`). Do not rotate a user's DEK during the rollout: the sealer
cannot yet preload older versions (decision 031, "Rotation", GOO-1146 B1). KMS key metadata
and rotation status were not readable with the credentials used for this check. An
administrator should confirm `aws kms get-key-rotation-status` before step 1.

**The decrypt-volume alarm (decision 031's "vault decrypt volume per `sub`", GOO-1166).** Nick
made it a gate: `deploy.mjs` refuses `VAULT_ENABLED=true` until the stack outputs
`DecryptVolumeAlarm`. KMS call volume cannot show the signal: a cached DEK opens every value of an
account for ten minutes on one `Decrypt`. So the vault counts the sealed values it opens per `sub`
(`src/vault/decrypt-volume.ts`). Each minute it publishes the largest count, and the window's
total, as `GoodParts/Vault` `MaxDecryptsPerSub` and `Decrypts`. Neither metric has a dimension,
so no uid reaches CloudWatch. `DecryptVolumeAlarm` (`goodparts-vault-decrypt-volume`) fires to
`SecurityAlerts` when `MaxDecryptsPerSub` passes 10,000 in a minute. The host line
`vault: decrypt_volume_high {uid}` names the account; reading it takes an SSM session that Nick
approves.

Why 10,000. On 2026-10-21 the largest production account held about 1,700 sealed values in all:
73 entries, 18 parts, 22 persons, 7 insights, and 240 appearances and mentions. These are
aggregate row counts, no content. A cold start plus a full export by that account opens under
3,500, so 10,000 lets the account grow about threefold. A token scripted at the per-`sub` rate
limit (120 requests a minute) against the same account opens about 100,000, because its entry
list alone is one page of about 900 values. A single export by a stolen token stays under the
line: it looks the same as the owner's export, and the export bucket allows two an hour. Revisit
the threshold when an account's export approaches 5,000 values, because a legitimate export would
then page Nick. Missing data counts as not breaching, because the metric exists only while the
vault is on. Step 1 checks that it arrives.

The alarm needs three administrator changes, and the deployment role can make none of them:

- `DecryptVolumeAlarm` itself.
- A `SecurityAlertsPolicy` statement admitting `cloudwatch.amazonaws.com`. An alarm publishes as
  CloudWatch, not EventBridge.
- A new `GoodPartsWorkerRuntime` version from `worker-runtime-policy.json`, adding
  `cloudwatch:PutMetricData` limited to the `GoodParts/Vault` namespace. Without it every publish
  fails with 403 and logs `vault: decrypt_volume_publish_failed`, and the alarm never sees data.

**0. Before anything.**

- GOO-1165 is merged and its worker is deployed. Its findings route returns sealed-only insights.
- The app side is ready. `EXPO_PUBLIC_VAULT_URL` is set in EAS `production` and `preview` (names
  checked 2026-10-21). The production OTA carrying #1146 (PR2, reads behind `vault_reads`) is
  published. `kill_switches` has `vault_reads` and `vault_writes` rows for `goodparts`, both off.
- KMS rotation status is confirmed. Hermes holds this check on card `t_7758dc91`.
- The administrator update for the alarm is applied. Use an administrator profile, not
  `goodparts-worker-deploy`:

  ```bash
  aws iam create-policy-version --set-as-default \
    --policy-arn arn:aws:iam::063331380238:policy/GoodPartsWorkerRuntime \
    --policy-document file://worker/aws/worker-runtime-policy.json
  ./worker/deploy-config.sh --admin --dry-run   # expect: Add DecryptVolumeAlarm, Modify SecurityAlertsPolicy
  ./worker/deploy-config.sh --admin
  ```

  IAM keeps five versions per policy, so delete the oldest non-default version first if five
  exist. Then confirm the stack outputs `DecryptVolumeAlarm`, and that the `SecurityAlerts`
  subscription is still confirmed.
- `supabase projects api-keys --project-ref leedktubqleobkmejral -o json` works on the deploying
  machine, so the CLI is logged in. Print only `jq 'map({name, type})'`, never the keys.

**1. Config and redeploy.**

1. Add `"VAULT_ENABLED": "true"` to `runtime.json` `environment`, and nothing else: the key is
   added at release. Merge, then run `./worker/deploy.sh --dry-run`. It should print the
   `Vault on:` line. Then run `./worker/deploy.sh`. It stops before building if the stack lacks
   `DecryptVolumeAlarm` or the key list does not give exactly one publishable key.
2. Check the release:
   - `curl -fsS https://worker.goodparts.ai/health` answers 200.
   - `curl -s -o /dev/null -w '%{http_code}' https://worker.goodparts.ai/vault/v1/entries`
     answers **401** (`not_authenticated`), not 404.
   - Sentry shows no `VaultConfigError`.
   - Within two minutes, `GoodParts/Vault` `MaxDecryptsPerSub` has datapoints, which read 0 while
     idle. Check with `aws cloudwatch get-metric-statistics --namespace GoodParts/Vault
     --metric-name MaxDecryptsPerSub --statistics Maximum --period 60` under an administrator
     profile, over the last ten minutes. No datapoints means the publisher is failing, which is
     usually the policy version. Take the vault off again before any switch moves.

*Rollback.* Remove the line, merge, and release again. `--image` with the previous
digest is not enough on its own, because the host is still sent the current `runtime.json`.
Nothing calls the routes while both switches are off, so turning the vault off here affects
no user.

**2. Smoke test as a test account.** The switches are per app, not per user. So this test calls
the vault directly before any switch moves.

- **The account (Nick, 2026-10-21).** Use a fresh anonymous account made for this test, and
  delete it afterwards. Never use Nick's own account or the GOO-1143 seed account. The vault
  accepts a session only when every `amr` method is `anonymous` or `oauth`
  (`src/vault/amr.ts`), so a password, magic-link or admin-minted session gets 403
  `auth_method_not_allowed`. Create it the way the app does: `POST
  https://leedktubqleobkmejral.supabase.co/auth/v1/signup` with the publishable key as `apikey`
  and body `{}`. That returns an anonymous session. Keep its `access_token`, `refresh_token`
  and `user.id` in a scratch file outside the repository, and never in a ticket.
- **Content.** A fresh account holds nothing, and empty reads prove little. Before the reads,
  write two or three entries through `POST /vault/v1/entries`, with synthetic text only. Then
  wait for the pipeline to finish them, so that the account has sealed parts, persons and
  findings. The write check below uses these entries.
- **Each request.** Send `Authorization: Bearer <access token>`. The vault sets
  `x-goodparts-expected-uid` on its RPC calls itself, from the verified `sub`.
- **Reads.** These must answer 200 with the account's content opened:
  - `GET /vault/v1/entries`, `/parts`, `/persons`, `/insights`, `/prompts`, `/visits`,
    `/letters`, `/system/edges` and `/entries/written`
  - one `/entries/:id` and its `/findings`
  - `POST /vault/v1/export`

  A `500 decrypt_failed` means a sealed value would not open; stop there.
- **Refusals.** No token and an expired token each answer 401.
- **Writes.** Before step 5, also send one `POST /vault/v1/entries` as the test account, and one
  Visit or letter. Then check the stored row has the sealed sibling and the plaintext. Also check
  Sentry has no `vault_plaintext_fallback:<code>`.
- **Host logs.** `vault: …` lines need an SSM session on the host, and Nick approves that read.

- **Deleting the account.** Do this when the test ends, pass or fail. Call `POST
  /rest/v1/rpc/delete_account` as the account, the way the app's `accountDeletion.ts` does: send
  `apikey`, `Authorization: Bearer <access token>` and `x-goodparts-expected-uid: <user.id>`.
  Refresh the token first if it has expired. Then confirm the `auth.users` row is gone, and that
  the deletion register's `content_key` entry for the id has completed, which tombstones its
  DEK. Delete the scratch file.

*Rollback.* None needed: no switch has moved. A failing route is a forward fix, with the
switches left off. Delete the test account either way.

**3. `vault_reads` on.** Only after step 2 passes and GOO-1165's worker is live. Run as
`postgres` (SQL editor or MCP `execute_sql`):

```sql
update public.kill_switches set enabled = true, reason = 'GOO-1166: journal reads through the vault'
  where app = 'goodparts' and key = 'vault_reads';
```

Bundles with PR2 move at their next launch or foreground. Older bundles ignore the key. Watch
for a day, as decision 031 records:

- p95 latency on `/entries` and `/insights`
- 429s by bucket (`vault_busy` lines, `rate_limited`)
- `decrypt_failed`
- Sentry errors from the app's read paths

*Rollback.* Run the same UPDATE with `enabled = false`. Devices return to PostgREST at their
next foreground; no OTA is needed.

**Never take the vault off (step 1's rollback) while either switch is on.** A disabled vault
answers a bare 404, which the app reads as `vault_http_404`, not as "nothing". Every journal
read would then fail until the device reads the switch again. Turn the switches off first, then
release.

**4. PR3: app writes behind `vault_writes`.** Commit `29cee02b8` (branch `app-vault-writes`)
touches only `src/`, so it ships as an OTA. Merge it, then confirm the production update group's
`gitCommitHash` with `eas update:list`. Merged is not shipped.

*Rollback.* With the switch off, PR3 changes nothing. Revert it only if its off path misbehaves.

**5. `vault_writes` on.** Only after `vault_reads` has run clean for a day and PR3's OTA is
published:

```sql
update public.kill_switches set enabled = true, reason = 'GOO-1166: journal writes through the vault'
  where app = 'goodparts' and key = 'vault_writes';
```

Watch three things:

- Sentry `vault_plaintext_fallback:<code>`: a sealed write the vault gave up on and sent as
  plaintext.
- The stale codes (`stale_key_version`, `stale_aliases`, `stale_name`, `stale_letter_addressee`),
  which are retried once.
- Write 4xx/5xx rates.

*Rollback.* Run the same UPDATE with `enabled = false`. Rows written through the vault carry
plaintext beside the sealed value until step 15, so the PostgREST path still reads them.

**Turning it all off.** Switch `vault_writes` off, then `vault_reads`, then remove
`VAULT_ENABLED` and release.


## Prepare infrastructure and secrets

Use Node 24.13+, AWS CLI, gcloud, Supabase CLI, and Docker with buildx. Routine updates run
as the `GoodPartsWorkerDeploy` role through the `goodparts-worker-deploy` profile above;
creating the stack is an [administrator update](#administrator-updates) with `--admin`. The
Bedrock-only profile is insufficient for deployment.

```bash
export AWS_PROFILE=goodparts-worker-deploy
export WORKER_VPC_ID=<vpc-id>          # must match deploy-role-policy.json
export WORKER_SUBNET_ID=<public-subnet-id>
export WORKER_DOMAIN=worker.goodparts.ai
./worker/deploy-config.sh --dry-run   # creates, prints and deletes a change set
./worker/deploy-config.sh
```

The subnet must belong to the selected VPC and route `0.0.0.0/0` directly to an internet
gateway. Bootstrap installs the host tools and starts **no worker**. The stack prints its
Elastic IP; create a DNS A record for the hostname pointing only to that address.
Do not create an AAAA record: this stack uses IPv4. Domain registration/DNS is external
to the template. Infrastructure updates preserve the deployed container on an unchanged
instance; replacing an instance is an administrator update and requires a subsequent code
release.

Runtime secrets are standard SSM SecureString parameters under `/goodparts-worker/`, read on
the host at activation. Change one with `aws ssm put-parameter --type SecureString --overwrite`
under the deploy profile, passing the value from a file or stdin and never on the command
line, then release; local output and SSM command history hold only
variable names, image digests and non-secret configuration. APNs keys keep their multiline
contents.

```bash
./worker/deploy.sh --prepare
```

Preparation publishes an ARM64 image to ECR, pulls it on the host, verifies native IMDSv2
role credentials without importing the queue worker, and starts the HTTPS proxy. It
checks the public TLS endpoint and prints an immutable worker image digest. It does not
apply migrations or start a second queue consumer. `/host-ready` is proxy readiness;
`/health` is worker health and will fail until the worker is activated.

## Cutover history (GOO-945, GOO-947)

On 2026-10-07, after Nick locked GOO-945, a one-time cutover script copied the secrets from the
traffic-serving Cloud Run revision into SSM, deployed a request-only relay at the old Cloud Run
URL, deleted every old worker revision (tagged canaries included) and then activated AWS. The
relay held no worker or database code, had zero minimum instances and throttled CPU, and
forwarded only `/webhooks/transcription` and `/webhooks/revenuecat`. Activation set
`PUBLIC_WEBHOOK_BASE=https://worker.goodparts.ai`, and RevenueCat's webhook integration moved to
`https://worker.goodparts.ai/webhooks/revenuecat`.

GOO-947 retired the relay once the old provider retry windows were over. Before deletion: no
entry was waiting on an AssemblyAI transcript and no AssemblyAI transcript was still queued or
processing; RevenueCat had one webhook integration, on the AWS hostname, delivering since
cutover; and Cloud Run had served no request since 2026-10-07. On 2026-10-17 (from 10:14Z),
with Nick's approval, Claude ran:

```bash
gcloud run services delete goodparts-worker --project goodparts-prod --region us-central1 --quiet
aws iam detach-role-policy --role-name goodparts-worker-bedrock \
  --policy-arn arn:aws:iam::063331380238:policy/GoodPartsBedrockInvoke
aws iam delete-role --role-name goodparts-worker-bedrock
gcloud iam service-accounts delete goodparts-worker@goodparts-prod.iam.gserviceaccount.com \
  --project goodparts-prod --quiet
gcloud artifacts repositories delete cloud-run-source-deploy --location us-central1 \
  --project goodparts-prod --quiet
```

It also deleted the worker's 11 old Secret Manager copies in `goodparts-prod`, each readable only
by that service account: `DATABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `ASSEMBLYAI_API_KEY`,
`APNS_AUTH_KEY`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `ADMIN_SECRET`, `POSTHOG_PERSONAL_API_KEY`,
`REVENUECAT_V2_SECRET_API_KEY`, `REVENUECAT_WEBHOOK_SECRET` and `TRANSCRIPTION_WEBHOOK_SECRET`.
`REVENUECAT_WEBHOOK_AUTH` stays: the default compute account, which the Simple Rituals revoke
function runs as, can read it. The worker reads its secrets from SSM only.

The shared `GoodPartsBedrockInvoke` policy stays: the EC2 role uses it. With Cloud Run gone,
`deploy.sh` no longer checks it for a queue consumer, and the cutover script, the relay and the
secret copier are removed. Never deploy the worker to Cloud Run: a current image refuses to start
there (`K_SERVICE`), but an image from before cutover would drain the same queues as the AWS
host, and no deploy gate looks for it any more.
`service.yaml` is the archived Cloud Run configuration, kept for the contracts its tests read; no
script applies it. Firebase resources are unrelated. Verify the next billing cycle before
claiming the savings.

## Release code and roll back on AWS

```bash
./worker/deploy.sh --dry-run
./worker/deploy.sh
# A prior compatible image; the linked-project and migration gates still run:
./worker/deploy.sh --image 063331380238.dkr.ecr.us-east-1.amazonaws.com/goodparts-worker@sha256:<digest>
```

There is no production `--canary`: a zero-traffic pull worker still drains queues.
Releases pull/validate images, prepare TLS and read secrets before stopping the old
container. An inert candidate is created, the old container is stopped, and only then is
the replacement started. A host lock prevents concurrent releases. A failed health check
stops the new worker; it does not automatically roll back across unknown schema changes.
Current/previous image digests are recorded under `/opt/goodparts-worker/` on the instance.
Do not roll back past GOO-620 after imported entries exist; fix forward.

Use SSM Session Manager for host diagnosis. Inspect `systemctl status goodparts-worker`,
the worker's bounded Docker logs, SSM command status, and Sentry. Treat logs as potentially
sensitive. Reboot recovery uses systemd for the worker and Docker's restart policy for
Caddy. Apply OS security updates regularly through SSM. Images retain the last ten ECR
releases; Caddy keeps its certificate state in a persistent Docker volume.

## Host telemetry (GOO-995)

The worker samples its host once a minute and writes one row to `public.worker_host_samples`
(`worker/src/host-telemetry.ts`). Each row holds:
- host CPU %, worker-process CPU %, and the 1, 5 and 15 minute load averages;
- process RSS and heap, and host total and available memory;
- the most jobs in flight since the previous sample;
- the container's limits and the worker's use against them.

The worker container is limited to `--cpus 0.5 --memory 512m` (`host-release.sh`). `os.cpus()`,
`os.loadavg()` and `os.freemem()` (MemAvailable) report the whole t4g.micro, not the container.
So a worker using its whole quota reads only about 25% host CPU, and it is OOM-killed at 512 MiB
while the host still has memory free. Each sample therefore also reads cgroup v2:
- `/sys/fs/cgroup/cpu.max` gives `cpu_quota_cores`.
- `/sys/fs/cgroup/memory.max`, or else `process.constrainedMemory()`, gives `memory_limit_bytes`.
- `/sys/fs/cgroup/cpu.stat` gives the throttling counters `nr_throttled` and `throttled_usec`.
- `/sys/fs/cgroup/memory.current` gives `cgroup_mem_current_bytes`, and `memory.stat` gives its
  `anon` and `file` (page cache) parts.

From those come:
- `worker_cpu_pct_of_quota`: process CPU against the quota. This is **utilization**, where 100
  means the whole quota was used. It is not throttling.
- `rss_pct_of_limit`: the worker process's RSS against the limit. This is kept for comparison,
  but it is not what the OOM killer checks.
- `cgroup_mem_pct_of_limit`: `memory.current` against `memory.max`, where 100 means the OOM
  killer. `memory.max` limits the whole cgroup charge: page cache, kernel memory and every process
  in the container, not one process's RSS.
- `throttled_periods_delta` and `throttled_usec_delta`: how many enforcement periods throttled the
  worker during the window, and for how long in total (summed over CPUs).
- `throttled_pct`: `throttled_usec_delta` as a share of the window. Because the time is summed
  over CPUs, it can pass 100 on a multi-core host.

The kernel enforces the quota in 100 ms periods. A worker that averages half its quota over a
minute can still be throttled in every burst, and it never shows 100% utilization. That is why
throttling is recorded separately.

The quota and limit figures are null off Linux, or when there is no limit. The cgroup memory
figures are null without `memory.current`, and `cgroup_mem_pct_of_limit` is null when `memory.max`
is `max` or absent. The throttling figures
are null without `cpu.stat` (cgroup v1, or not Linux), on the first window, and when a counter
went down because the cgroup was recreated. `host_cpu_pct` counts user, nice, sys and
irq as busy. libuv's `os.cpus()` reports no iowait or steal, so neither shows here.

Nothing leaves the process except that row: there is no agent, no CloudWatch custom metric and no
paid service. Rows hold no content, account or host name. pg_cron (`purge-worker-host-samples`)
runs hourly and deletes rows older than 30 days. Writes are best-effort, so a failed insert logs
one warning.

`public.worker_host_daily` rolls the samples up per UTC day, whatever the session's TimeZone. Both
it and `worker_job_runs` are server-only, so run this from the Supabase SQL editor. It gives peak
CPU, memory and job concurrency per day, against the container's limits, next to that day's job
volume and queue wait:

```sql
select h.day,
       h.samples,
       h.throttled_p95_pct, h.throttled_max_pct, h.throttled_samples,
       h.cgroup_mem_limit_max_pct, pg_size_pretty(h.cgroup_mem_max_bytes) as cgroup_mem_max,
       h.worker_cpu_quota_p95_pct, h.worker_cpu_quota_max_pct, h.rss_limit_max_pct,
       h.cpu_quota_cores, pg_size_pretty(h.memory_limit_bytes) as memory_limit,
       h.host_cpu_max_pct, h.host_cpu_p95_pct, h.process_cpu_max_pct, h.load_1m_max,
       pg_size_pretty(h.rss_max_bytes)           as rss_max,
       h.mem_used_max_pct,
       pg_size_pretty(h.mem_available_min_bytes) as mem_available_min,
       h.jobs_in_flight_max,
       j.jobs,
       round(j.wait_p95_ms::numeric / 1000, 1)   as wait_p95_s
  from public.worker_host_daily h
  left join lateral (
    select count(*)::integer as jobs,
           percentile_cont(0.95) within group (order by extract(epoch from r.started_at - r.enqueued_at) * 1000)
             filter (where r.read_ct = 1 and r.enqueued_at is not null) as wait_p95_ms
      from public.worker_job_runs r
     where r.started_at >= h.day::timestamp at time zone 'utc'
       and r.started_at <  (h.day + 1)::timestamp at time zone 'utc'
  ) j on true
 order by h.day desc
 limit 30;
```

About 1,440 samples make a full day. Fewer mean the worker was down or restarting.

**Saturation.** The worker hits its own limits long before the host does, so judge it against
those limits. A day is close to saturation when any of these holds:
- `throttled_p95_pct` is above 10, or `throttled_samples` is a large share of `samples`: the
  kernel held the worker back for seconds in its busiest minutes, or in most minutes. This is the
  CPU rule. `worker_cpu_quota_p95_pct` (utilization) shows how much of the quota was used, but
  throttling can start well below 100.
- `cgroup_mem_limit_max_pct` is above 90: the cgroup came within 10% of the OOM kill. This is the
  memory rule. If the minute's `cgroup_mem_file_bytes` is large, the kernel can reclaim that page
  cache first, so check `cgroup_mem_anon_bytes` in `worker_host_samples` before raising the limit.
  `rss_limit_max_pct` covers the process alone and reads lower.
- `wait_p95_s` climbs while either of those holds.

The host figures (`host_cpu_p95_pct`, `mem_used_max_pct`) matter only if the limits are raised
towards the host's size. The loop drains one queue at a time, so `jobs_in_flight_max` peaks at
`WORKER_ENTRY_CONCURRENCY` (default 2).

## Validation

Worker `npm run typecheck`, `npm test` and `npm run build` cover the native credential
provider and deployment gates. Validate the template with CloudFormation and
cfn-lint, and run the backend disclosure contracts when changing `runtime.json`.

See [decision 026](../../context/decisions/026-aws-worker-hosting.md) for the host choice
and [runtime.json](runtime.json) for the versioned runtime configuration.
