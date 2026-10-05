#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { command, aws, assertAccount, runtime, stackOutputs } from './deploy.mjs';

export function assertPublicRoute(routes) {
  if (!routes.some(r => r.DestinationCidrBlock === '0.0.0.0/0' && r.State === 'active' && /^igw-/.test(r.GatewayId))) {
    throw new Error('Selected subnet needs a direct internet-gateway route; no NAT gateway is permitted');
  }
}
export function configure({ vpc, subnet, domain, dryRun }, run = command) {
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
  const args = ['cloudformation', 'deploy', '--stack-name', runtime.stack, '--region', runtime.region,
    '--template-file', 'worker/aws/infrastructure.yaml', '--capabilities', 'CAPABILITY_IAM',
    '--parameter-overrides', `VpcId=${vpc}`, `PublicSubnetId=${subnet}`, `WorkerDomain=${domain}`,
    '--no-fail-on-empty-changeset'];
  if (dryRun) console.log(`Verified account/subnet. Would run: aws ${args.join(' ')}`);
  else {
    console.log('Applying AWS host configuration; bootstrap starts no worker');
    run('aws', args);
    console.log(JSON.stringify(stackOutputs(run), null, 2));
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.slice(2).some(a => a !== '--dry-run')) throw new Error('Usage: deploy-config.sh [--dry-run]');
    configure({ vpc: process.env.WORKER_VPC_ID, subnet: process.env.WORKER_SUBNET_ID,
      domain: process.env.WORKER_DOMAIN, dryRun: process.argv.includes('--dry-run') });
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
