#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { command, aws, assertAccount, runtime, stackOutputs } from './deploy.mjs';

const LATEST_AMI = '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64';
/**
 * The deployment role cannot write IAM policy, so CloudFormation cannot roll an IAM change
 * back under it (a failed update would end in UPDATE_ROLLBACK_FAILED). Changes to these
 * resources are an administrator's update.
 */
export const ADMIN_ONLY_RESOURCES = new Set(['HostRole', 'HostProfile']);
/**
 * The only in-place property updates deploy-role-policy.json can apply and roll back: security
 * group rules (Authorize/Revoke on the tagged group). Anything else needs permissions the role
 * does not hold, so CloudFormation would fail midway and fail its rollback the same way: a Host
 * property, any Tags change, and Repository settings too, because the ECR update handler reads
 * and deletes the repository policy.
 */
export const DEPLOY_ROLE_UPDATES = {
  SecurityGroup: new Set(['SecurityGroupIngress', 'SecurityGroupEgress']),
};

export function assertPublicRoute(routes) {
  if (!routes.some(r => r.DestinationCidrBlock === '0.0.0.0/0' && r.State === 'active' && /^igw-/.test(r.GatewayId))) {
    throw new Error('Selected subnet needs a direct internet-gateway route; no NAT gateway is permitted');
  }
}

/**
 * Why each planned change needs an administrator: anything that creates, removes or replaces
 * a resource (the deployment role holds no create permissions, and replacing Host would start
 * an unprepared worker), and any IAM change. Empty means the deployment role may apply it.
 */
export function adminOnlyChanges(changes) {
  return changes.flatMap(({ Action, LogicalResourceId: id, Replacement, Details }) => {
    if (Action !== 'Modify') return [`${Action} ${id}`];
    if (Replacement === 'True' || Replacement === 'Conditional') return [`replace ${id}`];
    if (ADMIN_ONLY_RESOURCES.has(id)) return [`IAM change to ${id}`];
    if (!Details?.length) return [`update ${id} (no change details)`];
    const allowed = DEPLOY_ROLE_UPDATES[id];
    return Details
      .map(({ Target }) => Target ?? {})
      .filter(({ Attribute, Name }) => !(allowed && Attribute === 'Properties' && allowed.has(Name)))
      .map(({ Name, Attribute }) => `update ${id}.${Name ?? Attribute}`);
  });
}

/**
 * Whether the stack has been created. A stack still in REVIEW_IN_PROGRESS is the empty shell a
 * CREATE change set leaves and takes another CREATE change set. Only "does not exist" means
 * absent; any other error (expired credentials, throttling) stops the run.
 */
function stackExists(run) {
  let stacks;
  try { stacks = aws(run, ['cloudformation', 'describe-stacks', '--stack-name', runtime.stack]).Stacks; }
  catch (error) {
    if (/does not exist/.test(error.message)) return false;
    throw error;
  }
  return stacks?.length === 1 && stacks[0].StackStatus !== 'REVIEW_IN_PROGRESS';
}

/** The running host's AMI, so an update never moves ImageId; a new stack takes the latest. */
export function hostAmi(run, exists) {
  const ami = exists
    ? aws(run, ['ec2', 'describe-instances', '--instance-ids', stackOutputs(run).InstanceId])
      .Reservations?.[0]?.Instances?.[0]?.ImageId
    : aws(run, ['ssm', 'get-parameter', '--name', LATEST_AMI]).Parameter?.Value;
  if (!/^ami-[a-f0-9]+$/.test(ami ?? '')) throw new Error('Worker AMI could not be resolved');
  return ami;
}

function applyChangeSet(run, { exists, parameters, admin, dryRun }) {
  const name = `goodparts-worker-${Date.now()}`;
  const target = ['--stack-name', runtime.stack, '--change-set-name', name];
  run('aws', ['cloudformation', 'create-change-set', ...target, '--region', runtime.region,
    '--change-set-type', exists ? 'UPDATE' : 'CREATE', '--template-body', 'file://worker/aws/infrastructure.yaml',
    '--capabilities', 'CAPABILITY_IAM', '--parameters',
    ...Object.entries(parameters).map(([k, v]) => `ParameterKey=${k},ParameterValue=${v}`)]);
  try { run('aws', ['cloudformation', 'wait', 'change-set-create-complete', ...target, '--region', runtime.region]); }
  catch { /* A change set with no changes ends FAILED; describe-change-set says which. */ }
  const set = aws(run, ['cloudformation', 'describe-change-set', ...target]);
  const discard = () => {
    run('aws', ['cloudformation', 'delete-change-set', ...target, '--region', runtime.region]);
    // A CREATE change set leaves an empty REVIEW_IN_PROGRESS stack; deleting the change set
    // does not remove it, and the next run would read it as a created stack.
    if (!exists) run('aws', ['cloudformation', 'delete-stack', '--stack-name', runtime.stack, '--region', runtime.region]);
  };
  if (set.Status === 'FAILED') {
    discard();
    if (/didn't contain changes|No updates/i.test(set.StatusReason ?? '')) return console.log('No infrastructure changes');
    throw new Error(`Change set failed: ${set.StatusReason}`);
  }
  const changes = (set.Changes ?? []).map(c => c.ResourceChange);
  for (const c of changes) console.log(`${c.Action} ${c.LogicalResourceId}${c.Replacement ? ` (replacement: ${c.Replacement})` : ''}`);
  const refused = adminOnlyChanges(changes);
  if (refused.length && !admin) {
    discard();
    throw new Error(`Administrator update required (${refused.join('; ')}); see worker/aws/README.md`);
  }
  if (dryRun) return discard();
  run('aws', ['cloudformation', 'execute-change-set', ...target, '--region', runtime.region]);
  run('aws', ['cloudformation', 'wait', exists ? 'stack-update-complete' : 'stack-create-complete',
    '--stack-name', runtime.stack, '--region', runtime.region]);
  console.log(JSON.stringify(stackOutputs(run), null, 2));
}

export function configure({ vpc, subnet, domain, dryRun, admin = false }, run = command) {
  if (!/^vpc-[a-f0-9]+$/.test(vpc) || !/^subnet-[a-f0-9]+$/.test(subnet) ||
      !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new Error('Set WORKER_VPC_ID, WORKER_SUBNET_ID and WORKER_DOMAIN to the intended public host values');
  }
  assertAccount(run);
  const selected = aws(run, ['ec2', 'describe-subnets', '--subnet-ids', subnet]).Subnets;
  if (selected?.length !== 1 || selected[0].VpcId !== vpc) throw new Error('Subnet does not belong to the selected VPC');
  let tables = aws(run, ['ec2', 'describe-route-tables', '--filters', `Name=association.subnet-id,Values=${subnet}`]).RouteTables;
  if (!tables?.length) tables = aws(run, ['ec2', 'describe-route-tables', '--filters', `Name=vpc-id,Values=${vpc}`, 'Name=association.main,Values=true']).RouteTables;
  if (tables?.length !== 1) throw new Error('Subnet route table could not be verified');
  assertPublicRoute(tables[0].Routes ?? []);
  const exists = stackExists(run);
  if (!exists && !admin) throw new Error('Creating the stack is an administrator update; see worker/aws/README.md');
  const parameters = { VpcId: vpc, PublicSubnetId: subnet, WorkerDomain: domain, AmiId: hostAmi(run, exists) };
  console.log(dryRun ? 'Reviewing the change set only' : 'Applying AWS host configuration; bootstrap starts no worker');
  applyChangeSet(run, { exists, parameters, admin, dryRun });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const flags = process.argv.slice(2);
    if (flags.some(a => a !== '--dry-run' && a !== '--admin')) throw new Error('Usage: deploy-config.sh [--dry-run] [--admin]');
    configure({ vpc: process.env.WORKER_VPC_ID, subnet: process.env.WORKER_SUBNET_ID,
      domain: process.env.WORKER_DOMAIN, dryRun: flags.includes('--dry-run'), admin: flags.includes('--admin') });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
