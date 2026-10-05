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
