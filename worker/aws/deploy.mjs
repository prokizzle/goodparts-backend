#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { lookup } from 'node:dns/promises';

export const backendRoot = fileURLToPath(new URL('../../', import.meta.url));
export const runtime = JSON.parse(readFileSync(new URL('./runtime.json', import.meta.url), 'utf8'));
export function validateRuntime(config) {
  if (config.environment?.LLM_PROVIDER !== 'bedrock' || config.environment?.EMBEDDING_DIMENSIONS !== '1024') {
    throw new Error('AWS runtime must use the reviewed Bedrock route and 1024-wide embeddings');
  }
  if (config.secrets?.includes('REVENUECAT_V2_SECRET_API_KEY') && !/^proj[0-9a-f]+$/.test(config.environment.REVENUECAT_PROJECT_ID)) {
    throw new Error('AWS runtime needs a valid REVENUECAT_PROJECT_ID before mounting the v2 secret');
  }
  // The worker reads anything but exactly "apply" as shadow (names/reconcile-person/mode.ts), so a
  // misspelt flip would release silently in shadow mode. Refuse it here instead (GOO-1031 PR2).
  const mode = config.environment?.PERSON_RECONCILE_MODE;
  if (mode !== undefined && mode !== 'shadow' && mode !== 'apply') {
    throw new Error('PERSON_RECONCILE_MODE must be shadow or apply');
  }
}
validateRuntime(runtime);
export function command(bin, args, options = {}) {
  return execFileSync(bin, args, { cwd: backendRoot, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'pipe'], ...options });
}
export function aws(run, args) {
  return JSON.parse(run('aws', [...args, '--region', runtime.region, '--output', 'json']));
}
export function assertAccount(run) {
  const identity = aws(run, ['sts', 'get-caller-identity']);
  if (identity.Account !== runtime.account) throw new Error(`Expected AWS account ${runtime.account}; refusing deployment`);
}
export function stackOutputs(run) {
  const stacks = aws(run, ['cloudformation', 'describe-stacks', '--stack-name', runtime.stack]).Stacks;
  if (stacks?.length !== 1 || !['CREATE_COMPLETE', 'UPDATE_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'].includes(stacks[0].StackStatus)) {
    throw new Error('AWS host stack is absent or not ready');
  }
  const outputs = Object.fromEntries((stacks[0].Outputs ?? []).map(o => [o.OutputKey, o.OutputValue]));
  if (!/^i-[a-f0-9]+$/.test(outputs.InstanceId) ||
      outputs.RepositoryUri !== `${runtime.account}.dkr.ecr.${runtime.region}.amazonaws.com/goodparts-worker` ||
      !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(outputs.WorkerDomain)) {
    throw new Error('AWS stack returned unexpected deployment outputs');
  }
  return outputs;
}

/** Request traffic is not the consumer guard: every warm revision must be accounted for. */
export function assertNoCloudRunConsumers(services, revisions, domain) {
  if (!Array.isArray(services) || !Array.isArray(revisions)) throw new Error('Cloud Run state could not be verified');
  const isRelay = resource => {
    const template = resource.spec?.template ?? resource;
    const metadata = template.metadata ?? {};
    const containers = template.spec?.containers;
    const container = containers?.[0];
    const annotations = metadata.annotations ?? {};
    return containers?.length === 1 && metadata.labels?.['goodparts-mode'] === 'webhook-relay' &&
      JSON.stringify(container?.command) === '["node"]' &&
      JSON.stringify(container?.args) === '["/relay/index.mjs"]' &&
      container?.env?.find(e => e.name === 'RELAY_TARGET')?.value === `https://${domain}` &&
      Number(annotations['autoscaling.knative.dev/minScale'] ?? 0) === 0 &&
      annotations['run.googleapis.com/cpu-throttling'] === 'true';
  };
  // The runbook retires the relay after old callback retry windows finish. An empty
  // Cloud Run is valid for subsequent AWS releases; remaining consumers never are.
  if (services.length > 1 || services.some(s => !isRelay(s)) || revisions.some(r => !isRelay(r))) {
    throw new Error('Cloud Run still has a queue-consuming worker revision; AWS activation refused');
  }
  if (services.some(s => Number(s.metadata?.annotations?.['run.googleapis.com/minScale'] ?? 0) !== 0)) {
    throw new Error('Cloud Run relay must have zero service minimum instances');
  }
}
export function verifyCloudRun(run, domain) {
  const common = ['--project', 'goodparts-prod', '--region', 'us-central1', '--format=json'];
  const services = JSON.parse(run('gcloud', ['run', 'services', 'list', ...common, '--filter=metadata.name=goodparts-worker']));
  const revisions = JSON.parse(run('gcloud', ['run', 'revisions', 'list', ...common, '--service=goodparts-worker']));
  assertNoCloudRunConsumers(services, revisions, domain);
}
export function migrationGate(run) {
  // Keep the GOO-343/344 and wrong-linked-project incident gates, in this order.
  run('node', ['scripts/check-linked-project.mjs']);
  run('supabase', ['db', 'push', '--linked']);
  run('node', ['scripts/check-migrations-applied.mjs']);
}
export function assertImage(image, repository) {
  if (!image?.startsWith(`${repository}@sha256:`) || !/@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error('Worker image must be an immutable digest in the worker ECR repository');
  }
}
export function buildImage(run, repository) {
  const password = run('aws', ['ecr', 'get-login-password', '--region', runtime.region]);
  run('docker', ['login', '--username', 'AWS', '--password-stdin', repository.split('/')[0]], { input: password });
  const revision = run('git', ['rev-parse', '--short', 'HEAD']).trim();
  const tag = `${revision}-${Date.now()}`;
  console.log('Building and publishing the linux/arm64 worker image');
  run('docker', ['buildx', 'build', '--platform', 'linux/arm64', '--push', '--tag', `${repository}:${tag}`, 'worker/']);
  const digest = aws(run, ['ecr', 'describe-images', '--repository-name', 'goodparts-worker', '--image-ids', `imageTag=${tag}`])
    .imageDetails?.[0]?.imageDigest;
  const image = `${repository}@${digest}`;
  assertImage(image, repository);
  return image;
}
export function releaseCommand(mode, image, domain, proxyImage) {
  if (!['prepare', 'activate'].includes(mode)) throw new Error('Unknown release mode');
  assertImage(image, `${runtime.account}.dkr.ecr.${runtime.region}.amazonaws.com/goodparts-worker`);
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) || !/^caddy@sha256:[a-f0-9]{64}$/.test(proxyImage)) {
    throw new Error('Invalid hostname or immutable proxy image');
  }
  const script = readFileSync(new URL('./host-release.sh', import.meta.url)).toString('base64');
  const config = Buffer.from(JSON.stringify(runtime)).toString('base64');
  return `set -eu\ninstall -d -m 700 /opt/goodparts-worker\nprintf '%s' '${script}' | base64 -d > /opt/goodparts-worker/release.sh\nprintf '%s' '${config}' | base64 -d > /opt/goodparts-worker/runtime.json\nbash /opt/goodparts-worker/release.sh ${mode} '${image}' '${domain}' '${proxyImage}'`;
}
// Buildx's default `imagetools inspect` summary names the index digest on its own `Digest:` line.
export function imageDigest(inspectOutput) {
  const digest = inspectOutput.match(/^Digest:\s+(sha256:[a-f0-9]{64})\s*$/m)?.[1];
  if (!digest) throw new Error('Could not resolve immutable Caddy proxy digest');
  return digest;
}
export async function sendRelease(run, outputs, mode, image, proxyImage, sleep = ms => new Promise(r => setTimeout(r, ms))) {
  const dir = mkdtempSync(join(tmpdir(), 'goodparts-release-'));
  try {
    const path = join(dir, 'parameters.json');
    writeFileSync(path, JSON.stringify({ commands: [releaseCommand(mode, image, outputs.WorkerDomain, proxyImage)], executionTimeout: ["600"] }), { mode: 0o600 });
    const response = aws(run, ['ssm', 'send-command', '--instance-ids', outputs.InstanceId,
      '--document-name', 'AWS-RunShellScript', '--parameters', `file://${path}`, '--timeout-seconds', '600']);
    const id = response.Command?.CommandId;
    if (!id) throw new Error('SSM did not return a command id');
    for (let attempt = 0; attempt < 120; attempt++) {
      await sleep(5000);
      let result;
      try {
        result = aws(run, ['ssm', 'get-command-invocation', '--command-id', id, '--instance-id', outputs.InstanceId]);
      } catch (error) {
        if (String(error.stderr).includes('InvocationDoesNotExist')) continue;
        throw error;
      }
      if (result.Status === 'Success') { console.log(`Host ${mode} succeeded`); return; }
      if (!['Pending', 'InProgress', 'Delayed'].includes(result.Status)) {
        throw new Error(`Host ${mode} failed (${result.Status}); inspect SSM command ${id} and Sentry`);
      }
    }
    throw new Error(`Host command ${id} did not complete within ten minutes`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export async function deploy(options = {}, dependencies = {}) {
  const run = dependencies.run ?? command;
  const send = dependencies.send ?? sendRelease;
  const dns = dependencies.dns ?? (domain => lookup(domain, { all: true }));
  const health = dependencies.health ?? (async domain => {
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        const response = await fetch(`https://${domain}/host-ready`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
        if (response.ok && await response.text() === 'ready') return;
      } catch { /* Caddy may still be obtaining its certificate. */ }
      await new Promise(r => setTimeout(r, 2000));
    }
    throw new Error('Public HTTPS proxy is not ready; activation refused');
  });
  if (options.dryRun) {
    console.log('Plan: verify AWS account and DNS; build/pull immutable ARM64 images; prepare HTTPS without starting a worker.');
    if (!options.prepare) console.log('Then: require all Cloud Run consumers gone; verify linked project; apply migrations; verify migrations; stop old AWS container; start replacement; check health.');
    return;
  }
  assertAccount(run);
  const outputs = stackOutputs(run);
  const instances = aws(run, ['ec2', 'describe-instances', '--filters',
    'Name=tag:Name,Values=goodparts-worker', 'Name=instance-state-name,Values=running'])
    .Reservations?.flatMap(r => r.Instances ?? []).map(i => i.InstanceId);
  if (instances?.length !== 1 || instances[0] !== outputs.InstanceId) {
    throw new Error('Expected exactly one running worker host belonging to this stack');
  }
  const addresses = await dns(outputs.WorkerDomain);
  if (!addresses.length || addresses.some(a => a.address !== outputs.WorkerIp)) {
    throw new Error('Worker hostname must resolve only to the stack Elastic IP before preparation');
  }
  if (!options.prepare) verifyCloudRun(run, outputs.WorkerDomain);
  const image = options.image ?? buildImage(run, outputs.RepositoryUri);
  assertImage(image, outputs.RepositoryUri);
  const proxyDigest = imageDigest(run('docker', ['buildx', 'imagetools', 'inspect', runtime.proxyImage]));
  const proxyImage = `caddy@${proxyDigest}`;
  await send(run, outputs, 'prepare', image, proxyImage);
  await health(outputs.WorkerDomain);
  if (!options.prepare) {
    // Recheck after a slow build/preparation; old revisions must not have been restarted.
    verifyCloudRun(run, outputs.WorkerDomain);
    migrationGate(run);
    await send(run, outputs, 'activate', image, proxyImage);
  }
  console.log(`Image: ${image}\nWebhook base: https://${outputs.WorkerDomain}`);
  return { image, outputs, proxyImage };
}

export function parseArgs(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--prepare') options.prepare = true;
    else if (args[i] === '--dry-run') options.dryRun = true;
    else if (args[i] === '--image' && args[i + 1]) options.image = args[++i];
    else throw new Error('Usage: deploy.sh [--prepare] [--dry-run] [--image ECR_URI@sha256:DIGEST]');
  }
  return options;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  deploy(parseArgs(process.argv.slice(2))).catch(error => { console.error(error.message); process.exitCode = 1; });
}
