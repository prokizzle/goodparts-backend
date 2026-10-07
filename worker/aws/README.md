# AWS worker deployment (GOO-945)

The checked-in deployment target is one EC2 `t4g.micro` in AWS account `063331380238`,
`us-east-1`. Production remains on Cloud Run until the cutover below is executed.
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

Copy secrets while the original worker is still the traffic-serving Cloud Run revision:

```bash
node worker/aws/copy-secrets.mjs          # source names only; no values printed or copied
node worker/aws/copy-secrets.mjs --apply  # copy to standard SSM SecureString parameters
./worker/deploy.sh --prepare
```

The copy reads the traffic-serving revision rather than a canary or unpromoted template.
It uses the running environment's references/values. In particular, do not substitute the
stale `REVENUECAT_WEBHOOK_AUTH` secret for `REVENUECAT_WEBHOOK_SECRET`.
Avoid rotating source secrets during this transfer. APNs keys retain their multiline
contents. Secrets are read on the host for activation; local output and SSM command history
hold only variable names, image digests and non-secret configuration.

Preparation publishes an ARM64 image to ECR, pulls it on the host, verifies native IMDSv2
role credentials without importing the queue worker, and starts the HTTPS proxy. It
checks the public TLS endpoint and prints an immutable worker image digest. It does not
apply migrations or start a second queue consumer. `/host-ready` is proxy readiness;
`/health` is worker health and will fail until the worker is activated.

## Cut over after Nick locks GOO-945

```bash
node worker/aws/cutover.mjs --locked-ticket GOO-945
```

This explicit acknowledgement is required by the ticket. It prepares AWS, verifies/applies
migrations, deploys a tiny request-only relay at the existing Cloud Run service URL,
sends traffic to it, and deletes **every** old worker revision, including tagged canaries.
Only then does it activate AWS through `deploy.sh`, which rechecks the same gates.
The relay image contains no worker or database code. Its minimum instances are zero and
its CPU is throttled between requests; it exists only for old callbacks and retries.
An HTTP traffic change alone never counts as stopping a queue consumer.

Activation sets `PUBLIC_WEBHOOK_BASE=https://<worker-hostname>` for new AssemblyAI
submissions. In RevenueCat's webhook integration, change the URL to
`https://<worker-hostname>/webhooks/revenuecat`, keeping the copied authorization value.
Send its test event and confirm a successful delivery and the expected profile update.
Use a synthetic spoken entry to confirm transcription, analysis, and queue draining once.
Check native Bedrock identity/usage through the instance role and confirm no new Google
metadata or STS web-identity requests. The health endpoint must return 200 through HTTPS.

Keep the relay through the old provider retry windows. Check that no entries still await
an AssemblyAI transcript submitted with the old callback URL and that RevenueCat's new
integration is delivering. Account for late retry deliveries, even after entry state has
advanced; inspect the vendor delivery history before removing the relay. Then delete only
the relay service and retire the old worker's federated IAM role:

```bash
gcloud run services delete goodparts-worker --project goodparts-prod --region us-central1
aws iam detach-role-policy --role-name goodparts-worker-bedrock \
  --policy-arn arn:aws:iam::063331380238:policy/GoodPartsBedrockInvoke
aws iam delete-role --role-name goodparts-worker-bedrock
```

Do not delete the shared `GoodPartsBedrockInvoke` policy. The EC2 role still uses it.
`service.yaml` is the archived Cloud Run configuration, useful for historical contracts;
it is not applied by either deployment script. Firebase resources are unrelated to this
cutover. Verify the next billing cycle before claiming the savings or closing GOO-945.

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

## Validation

Worker `npm run typecheck`, `npm test` and `npm run build` cover the native credential
provider and deployment gates. `aws/deploy.test.mjs` also drives the relay over a real
local HTTP socket with a mocked upstream. Validate the template with CloudFormation and
cfn-lint, and run the backend disclosure contracts when changing `runtime.json`.

See [decision 026](../../context/decisions/026-aws-worker-hosting.md) for the host choice
and [runtime.json](runtime.json) for the versioned runtime configuration.
