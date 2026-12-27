#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { lookup } from 'node:dns/promises';

export const backendRoot = fileURLToPath(new URL('../../', import.meta.url));
export const runtime = JSON.parse(readFileSync(new URL('./runtime.json', import.meta.url), 'utf8'));
const committedRuntime = runtime;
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
  // The same for the asynchronous drain's insight expiry: anything but exactly "coarse" reads as
  // exact (src/names/expire-insights-naming.ts), so a misspelt fallback would release exact (GOO-1144).
  const expiry = config.environment?.NAME_EXPIRY_MODE;
  if (expiry !== undefined && expiry !== 'exact' && expiry !== 'coarse') {
    throw new Error('NAME_EXPIRY_MODE must be exact or coarse');
  }
  // The worker mounts the vault only for exactly "true" (src/vault/config.ts): refuse a misspelt
  // flip rather than release with the vault silently off (GOO-1166).
  // GOO-1036 (c): strip removes merge snapshots' plaintext for good, so a misspelt flag must not
  // release it on, or leave it silently off when it was meant on.
  const strip = config.environment?.MERGE_SNAPSHOT_STRIP_ENABLED;
  if (strip !== undefined && strip !== 'true') throw new Error('MERGE_SNAPSHOT_STRIP_ENABLED must be exactly true, or absent');
  const vault = config.environment?.VAULT_ENABLED;
  if (vault !== undefined && vault !== 'true') throw new Error('VAULT_ENABLED must be exactly true, or absent');
  // goodparts-2td: the LLM proxy mounts only for exactly "true", and reads SUPABASE_URL through the
  // vault's config reader, which needs the anon key release adds only while the vault is on.
  const llmProxy = config.environment?.LLM_PROXY_ENABLED;
  if (llmProxy !== undefined && llmProxy !== 'true') throw new Error('LLM_PROXY_ENABLED must be exactly true, or absent');
  if (llmProxy === 'true' && vault !== 'true') throw new Error('LLM_PROXY_ENABLED needs VAULT_ENABLED');
  // The proxy refuses to boot without the edges' signing key (llm-proxy/edge-auth.ts), so a
  // release that turns it on without mounting the key would fail at start. Refuse it here.
  if (llmProxy === 'true' && !config.secrets?.includes('LLM_PROXY_EDGE_SECRET')) {
    throw new Error('LLM_PROXY_ENABLED needs LLM_PROXY_EDGE_SECRET in secrets');
  }
  if ('LLM_PROXY_EDGE_SECRET' in (config.environment ?? {})) {
    throw new Error('LLM_PROXY_EDGE_SECRET is a secret; list it in secrets, never in environment');
  }
  if ('SUPABASE_ANON_KEY' in (config.environment ?? {}) || config.secrets?.includes('SUPABASE_ANON_KEY')) {
    throw new Error('SUPABASE_ANON_KEY is added at release from the project key list; keep it out of runtime.json');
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

export function vaultEnabled(config) {
  return config.environment?.VAULT_ENABLED === 'true';
}
/** The project ref in a hosted SUPABASE_URL (`https://<ref>.supabase.co`). */
export function projectRef(config) {
  const ref = /^https:\/\/([a-z0-9]{20})\.supabase\.co$/.exec(config.environment?.SUPABASE_URL ?? '')?.[1];
  if (!ref) throw new Error('SUPABASE_URL must be a hosted project origin to release the vault');
  return ref;
}
const PUBLISHABLE_KEY = /^sb_publishable_[A-Za-z0-9_-]{8,}$/;
/**
 * GOO-1166: the project's one publishable key, which the vault sends as PostgREST's `apikey`. It is
 * public (the app ships one), but it is read at release rather than committed. The key list also
 * holds the secret keys, so only an entry of type `publishable` with that prefix is ever taken,
 * and nothing from the list is printed or put in an error. The worker refuses a secret key too.
 */
export function publishableKey(run, config) {
  let keys;
  try { keys = JSON.parse(run('supabase', ['projects', 'api-keys', '--project-ref', projectRef(config), '-o', 'json'])); }
  catch (error) {
    if (/hosted project origin/.test(error.message)) throw error;
    throw new Error('Could not list the project API keys with the Supabase CLI; log in and retry');
  }
  const publishable = Array.isArray(keys)
    ? keys.filter(k => k?.type === 'publishable' && typeof k.api_key === 'string' && PUBLISHABLE_KEY.test(k.api_key))
    : [];
  if (publishable.length !== 1) throw new Error(`Expected one publishable project key, found ${publishable.length}; refusing to release the vault`);
  return publishable[0].api_key;
}
/** What the host is sent: runtime.json, plus the vault's publishable key while the vault is on. */
export function releaseRuntime(run, config = runtime) {
  validateRuntime(config);
  if (!vaultEnabled(config)) return config;
  return { ...config, environment: { ...config.environment, SUPABASE_ANON_KEY: publishableKey(run, config) } };
}
/**
 * The vault goes on only behind its decrypt-volume alarm (GOO-1166): the stack must already carry
 * DecryptVolumeAlarm, an administrator update (README "Switching the vault on").
 */
export function assertVaultAlarm(config, outputs) {
  if (vaultEnabled(config) && !/^goodparts-vault-decrypt-volume$/.test(outputs.DecryptVolumeAlarm ?? '')) {
    throw new Error('VAULT_ENABLED needs DecryptVolumeAlarm in the stack first; run the administrator update');
  }
}

export function migrationGate(run) {
  // Keep the GOO-343/344 and wrong-linked-project incident gates, in this order.
  run('node', ['scripts/shared/check-linked-project.mjs']);
  run('supabase', ['db', 'push', '--linked']);
  run('node', ['scripts/shared/check-migrations-applied.mjs']);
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
export function releaseCommand(mode, image, domain, proxyImage, config = runtime) {
  if (!['prepare', 'activate'].includes(mode)) throw new Error('Unknown release mode');
  assertImage(image, `${runtime.account}.dkr.ecr.${runtime.region}.amazonaws.com/goodparts-worker`);
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) || !/^caddy@sha256:[a-f0-9]{64}$/.test(proxyImage)) {
    throw new Error('Invalid hostname or immutable proxy image');
  }
  const script = readFileSync(new URL('./host-release.sh', import.meta.url)).toString('base64');
  const encoded = Buffer.from(JSON.stringify(config)).toString('base64');
  return `set -eu\ninstall -d -m 700 /opt/goodparts-worker\nprintf '%s' '${script}' | base64 -d > /opt/goodparts-worker/release.sh\nprintf '%s' '${encoded}' | base64 -d > /opt/goodparts-worker/runtime.json\nbash /opt/goodparts-worker/release.sh ${mode} '${image}' '${domain}' '${proxyImage}'`;
}
// Buildx's default `imagetools inspect` summary names the index digest on its own `Digest:` line.
export function imageDigest(inspectOutput) {
  const digest = inspectOutput.match(/^Digest:\s+(sha256:[a-f0-9]{64})\s*$/m)?.[1];
  if (!digest) throw new Error('Could not resolve immutable Caddy proxy digest');
  return digest;
}
export async function sendRelease(run, outputs, mode, image, proxyImage, config = runtime, sleep = ms => new Promise(r => setTimeout(r, ms))) {
  const dir = mkdtempSync(join(tmpdir(), 'goodparts-release-'));
  try {
    const path = join(dir, 'parameters.json');
    writeFileSync(path, JSON.stringify({ commands: [releaseCommand(mode, image, outputs.WorkerDomain, proxyImage, config)], executionTimeout: ["600"] }), { mode: 0o600 });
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
  // The committed runtime.json unless a test passes its own (a vault-off fixture, GOO-1166).
  const runtime = dependencies.runtime ?? committedRuntime;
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
    if (!options.prepare) console.log('Then: verify linked project; apply migrations; verify migrations; stop old AWS container; start replacement; check health.');
    if (vaultEnabled(runtime)) console.log('Vault on: require DecryptVolumeAlarm in the stack; add the project publishable key to the host runtime.');
    return;
  }
  assertAccount(run);
  const outputs = stackOutputs(run);
  // Both before anything is built or sent: a vault release without its alarm or key stops here.
  assertVaultAlarm(runtime, outputs);
  const config = releaseRuntime(run, runtime);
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
  const image = options.image ?? buildImage(run, outputs.RepositoryUri);
  assertImage(image, outputs.RepositoryUri);
  const proxyDigest = imageDigest(run('docker', ['buildx', 'imagetools', 'inspect', runtime.proxyImage]));
  const proxyImage = `caddy@${proxyDigest}`;
  await send(run, outputs, 'prepare', image, proxyImage, config);
  await health(outputs.WorkerDomain);
  if (!options.prepare) {
    // The Cloud Run worker and its webhook relay are deleted (GOO-947), so this host is the only
    // queue consumer; activation stops the old container before starting its replacement.
    migrationGate(run);
    await send(run, outputs, 'activate', image, proxyImage, config);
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
