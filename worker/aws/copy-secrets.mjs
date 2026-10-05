#!/usr/bin/env node
// Copy the EFFECTIVE running environment: a similarly named GCP secret can be stale.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { command, assertAccount, runtime } from './deploy.mjs';

export function secretSource(environment, name) {
  const entry = environment.find(e => e.name === name);
  if (typeof entry?.value === 'string' && entry.value) return { kind: 'environment', value: entry.value };
  const reference = entry?.valueFrom?.secretKeyRef;
  if (reference?.name && reference?.key) return { kind: 'secret', name: reference.name, version: reference.key };
  throw new Error(`Running Cloud Run revision has no effective value for ${name}`);
}
export function copySecrets(apply = false, run = command) {
  assertAccount(run);
  const service = JSON.parse(run('gcloud', ['run', 'services', 'describe', 'goodparts-worker',
    '--project=goodparts-prod', '--region=us-central1', '--format=json']));
  // Read the traffic-serving revision, not a possibly unpromoted latest template.
  const traffic = service.status?.traffic;
  if (!Array.isArray(traffic) || traffic.filter(t => t.percent > 0).length !== 1) {
    throw new Error('Expected one traffic-serving worker revision before secret migration');
  }
  const serving = traffic.find(t => t.percent > 0).revisionName;
  if (!/^goodparts-worker-[a-z0-9-]+$/.test(serving)) throw new Error('Serving revision could not be verified');
  const revision = JSON.parse(run('gcloud', ['run', 'revisions', 'describe', serving,
    '--project=goodparts-prod', '--region=us-central1', '--format=json']));
  const environment = revision.spec?.containers?.[0]?.env;
  if (!Array.isArray(environment)) throw new Error('Running environment could not be read');
  const sources = runtime.secrets.map(name => [name, secretSource(environment, name)]);
  const dir = mkdtempSync(join(tmpdir(), 'goodparts-secret-transfer-'));
  try {
    for (const [name, source] of sources) {
      console.log(`${apply ? 'Copying' : 'Would copy'} ${name} from ${source.kind === 'secret' ? 'Secret Manager' : 'running environment'}`);
      if (!apply) continue;
      try {
        const value = source.kind === 'secret'
          ? run('gcloud', ['secrets', 'versions', 'access', source.version, '--secret', source.name, '--project=goodparts-prod'])
          : source.value;
        if (!value || Buffer.byteLength(value) > 4096) throw new Error('Invalid standard parameter value');
        const path = join(dir, 'parameter.json');
        writeFileSync(path, JSON.stringify({ Name: `${runtime.parameterPath}${name}`, Value: value,
          Type: 'SecureString', Tier: 'Standard', Overwrite: true }), { mode: 0o600 });
        run('aws', ['ssm', 'put-parameter', '--region', runtime.region, '--cli-input-json', `file://${path}`]);
        rmSync(path);
      } catch {
        // CLI errors may include response data; keep the error limited to the parameter name.
        throw new Error(`Could not copy ${name}; check source access, SSM permissions and parameter size`);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.slice(2).some(a => a !== '--apply')) throw new Error('Usage: node worker/aws/copy-secrets.mjs [--apply]');
    copySecrets(process.argv.includes('--apply'));
  } catch (error) { console.error('Secret transfer failed:', error.message); process.exitCode = 1; }
}
