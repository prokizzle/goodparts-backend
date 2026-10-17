# Decision: One EC2 Worker with a Stable HTTPS Endpoint

## Context

GOO-945 moves the always-on queue poller from Cloud Run to AWS account `063331380238`.
The worker has low CPU utilization and peaks around 164 MB of RAM, but Cloud Run's
always-allocated CPU has a one-vCPU floor. The replacement must accept RevenueCat and
AssemblyAI webhooks, use native AWS role credentials for Bedrock, preserve the migration
gate, and avoid simultaneous queue consumers. The host budget is approximately $7–12/month;
the planning saving is approximately $45/month, subject to the next billing cycle.

## Decision

Use one on-demand `t4g.micro` in `us-east-1`, in a public subnet with an internet gateway,
an Elastic IP, a 16 GiB encrypted gp3 root disk, and standard CPU credits. Run the existing
Node 24 Docker worker image built for `linux/arm64`, with Caddy terminating HTTPS for an
operator-provided hostname. Only ports 80 and 443 are public; the worker's port 8080 binds
to loopback. Manage the instance through Systems Manager, with no SSH ingress.

Version the infrastructure in `worker/aws/infrastructure.yaml` and the non-secret runtime
configuration in `worker/aws/runtime.json`. Bootstrap installs Docker but starts no worker.
Standard SecureString parameters under `/goodparts-worker/` carry runtime secrets. The
instance role may read that path, pull its ECR repository, and use the existing
`GoodPartsBedrockInvoke` policy. Require IMDSv2 with a response hop limit of two for the
container; production credentials come from the instance role, never environment keys.
Remove the Google metadata token and STS web-identity exchange from the worker adapter.

`worker/deploy.sh` verifies the AWS account, the linked Supabase project, and all migrations
before activating an image. Pull and validate the replacement before stopping the old AWS
container, then stop it before starting the replacement. There is no production canary that
drains alongside the running worker. Every activation also requires all old Cloud Run worker revisions to be absent;
sending zero traffic does not stop a pull worker. A temporary request-only HTTP relay
may retain the old URL for callbacks submitted before cutover. Its image contains only
the relay, with an explicit relay command, zero minimum instances and throttled CPU;
it never imports worker code or drains queues.
The cutover runbook requires Nick to lock the ticket before replacing the Cloud Run worker
with that relay, deleting every worker revision, and activating AWS. Provisioning and image preparation alone do not activate it.

Keep Caddy's certificate state on disk and use the Elastic IP for DNS, so callbacks retain
one HTTPS hostname across image releases. `PUBLIC_WEBHOOK_BASE` uses that hostname, and
RevenueCat's integration is updated during cutover. Pending AssemblyAI callbacks to the old
URL are forwarded by the relay until they and provider retry windows have finished;
then the relay service is deleted. Rollback uses a prior AWS image and the same migration
and single-consumer gates.

## Rationale

At 730 hours/month, an estimated $0.0084/hour instance is $6.13, one $0.005/hour public
IPv4 address is $3.65, and 16 GiB gp3 at $0.08/GiB-month is $1.28: approximately $11.06
before small ECR storage and traffic costs. This is a dated estimate, not an observed bill.
No NAT gateway, load balancer, paid interface endpoints, or per-secret monthly storage fee
is needed. Standard CPU credits avoid a surprise surplus-credit bill.

## Alternatives Considered

- **Fargate in a public subnet:** native task roles and managed task replacement are useful,
  but a task's public address changes on replacement. Stable public HTTPS ingress adds
  infrastructure and cost beyond the compute-only estimate in the ticket.
- **Lightsail 1 GB:** its bundled pricing and static address are attractive, but EC2 directly
  supports the required instance profile and the existing Bedrock IAM policy.
- **Private subnet with NAT:** rejected by the ticket; its fixed charge erases the saving.

## Consequences

The team owns host patching, Docker and proxy maintenance. A single instance permits brief
queue delays during deployments or recovery. A hostname and DNS access are cutover
prerequisites. Standard-credit throttling is possible if sustained CPU use exceeds the
instance baseline; measure before increasing the instance size.

## Outcomes

The repository now contains the infrastructure, native role provider, secret transfer,
migration-gated release tooling, and request-only callback relay. Production cutover is
tracked separately. Cloud Run remains the
production host until the cutover gate is satisfied; neither cost savings nor webhook
delivery on AWS is claimed before that happens.

- **2026-10-06:** IAM bootstrap created the `GoodPartsWorkerDeploy` assumable role. The
  stack is `CREATE_COMPLETE` with one `t4g.micro` (`i-02180385534a106c3`, Elastic IP
  `44.219.70.203`) in `us-east-1a`, online in SSM. `worker.goodparts.ai` resolves to that
  Elastic IP and public HTTPS `/host-ready` returns 200. `/health` returns 502 because no
  worker or secrets have been activated; Cloud Run remains production.
- **2026-10-07 (cutover):** `cutover.mjs --locked-ticket GOO-945` exited 0. The request-only relay
  serves the Cloud Run URL (revision 00094), every old worker revision was deleted, and AWS was
  activated. `/health` and `/host-ready` return 200 and the queues drained. The RevenueCat test
  event and a synthetic spoken entry were verified on AWS (GOO-945 comments). **AWS is the
  production host from this date**; the text above that says Cloud Run remains production
  describes the state before cutover. Still pending: relay retirement after the vendor retry
  windows, deleting `goodparts-worker-bedrock`, and the billing-cycle check.
- **2026-10-17 (GOO-947):** the relay had served no request since 2026-10-07, no callback to the
  old URL was pending, and RevenueCat delivered to the AWS hostname. With Nick's approval the
  Cloud Run service, `goodparts-worker-bedrock`, the `goodparts-worker@` service account, its 11
  Secret Manager copies and the `cloud-run-source-deploy` image repository are deleted, `deploy.sh` no longer checks Cloud Run, and the cutover
  tooling is removed. Still pending: the billing-cycle check.
- **Deployment-role scope (checked-in policy).** The role writes no IAM policy, creates no role
  and creates no stack resource (no `RunInstances`, `CreateVolume`, `CreateSecurityGroup` or
  `AllocateAddress`). It attaches only administrator-owned policies to the host role:
  `GoodPartsWorkerSsmCore` (`AmazonSSMManagedInstanceCore` without account-wide
  `ssm:GetParameter(s)`), `GoodPartsBedrockInvoke` and `GoodPartsWorkerRuntime`. Its stack
  changes are limited to `goodparts-worker`, Elastic IP and security-group changes to the
  stack's tagged resources, and parameter writes to `/goodparts-worker/*`. Through
  `ssm:SendCommand` a holder can act as the host role, which reaches the worker's own
  parameters and Bedrock and nothing else in the account. `deploy-config` applies only
  reviewed in-place change sets limited to security-group rules
  (`DEPLOY_ROLE_UPDATES`); instance actions are scoped by the reserved stack tag, not `Name`; creation, replacement, IAM changes and AMI moves
  are administrator updates (runbook: Administrator updates). `AmiId` is pinned to the
  running instance's AMI, so a new Amazon Linux image cannot replace the worker.
- **Open, owner action.** The live role still runs an earlier, broader draft (inline-policy
  writes on and creation of the host role, instance launch) and still trusts `iam-bootstrap`,
  which conflicts with the rule that `iam-bootstrap` only creates identities. In order:
  create `GoodPartsWorkerSsmCore` and `GoodPartsWorkerRuntime`; replace the live role's policy
  with the checked-in one; run the host-role migration as an administrator update; only then
  create `goodparts-worker-deployer` with only `sts:AssumeRole` on the role, apply the trust
  policy and repoint the profile.

## Related

- [Backend Technology Stack](001-tech-stack.md)
- [Root Technology Stack](../../../context/decisions/001-tech-stack.md)
- [Backend Changelog](../evolution/changelog.md)
- [AWS worker runbook](../../worker/aws/README.md)
- [AWS EC2 pricing](https://aws.amazon.com/ec2/pricing/on-demand/)
- [AWS public IPv4 pricing](https://aws.amazon.com/vpc/pricing/)
- [AWS EBS pricing](https://aws.amazon.com/ebs/pricing/)
- [IMDSv2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-service.html)

## Status

- **Created**: 2026-10-04 (Phase: Intent)
- **Status**: Accepted
