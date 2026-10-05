#!/usr/bin/env node
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { command, deploy, migrationGate, verifyCloudRun, assertNoCloudRunConsumers } from './deploy.mjs';

export async function cutover(args, run = command, release = deploy) {
  if (args.length !== 2 || args[0] !== '--locked-ticket' || args[1] !== 'GOO-945') {
    throw new Error('Only after Nick locks GOO-945: node worker/aws/cutover.mjs --locked-ticket GOO-945');
  }
  // Preparation proves DNS/TLS/role credentials and does not start the AWS consumer.
  const prepared = await release({ prepare: true }, { run });
  migrationGate(run);
  const common = ['--project=goodparts-prod', '--region=us-central1'];
  console.log('Replacing the old HTTP ingress with a request-only webhook relay');
  run('gcloud', ['run', 'deploy', 'goodparts-worker', ...common,
    '--source=worker/aws/relay', '--min=0', '--min-instances=0', '--max=1', '--max-instances=1',
    '--cpu-throttling', '--cpu=1', '--memory=128Mi', '--concurrency=80', '--timeout=30',
    `--set-env-vars=RELAY_TARGET=https://${prepared.outputs.WorkerDomain}`, '--clear-secrets',
    '--command=node', '--args=/relay/index.mjs', '--update-labels=goodparts-mode=webhook-relay',
    '--allow-unauthenticated', '--quiet']);
  run('gcloud', ['run', 'services', 'update-traffic', 'goodparts-worker', ...common, '--to-latest', '--clear-tags', '--quiet']);
  const service = JSON.parse(run('gcloud', ['run', 'services', 'describe', 'goodparts-worker', ...common, '--format=json']));
  const relayRevision = service.status?.latestReadyRevisionName;
  if (!relayRevision) throw new Error('No ready relay revision; AWS remains inactive');
  const revisions = JSON.parse(run('gcloud', ['run', 'revisions', 'list', ...common, '--service=goodparts-worker', '--format=json']));
  // Prove the new revision is the relay before deleting a working old revision.
  const readyRelay = revisions.find(r => r.metadata?.name === relayRevision);
  if (!readyRelay) throw new Error("Ready relay revision could not be inspected");
  assertNoCloudRunConsumers([service], [readyRelay], prepared.outputs.WorkerDomain);
  for (const revision of revisions) {
    if (revision.metadata?.name === relayRevision) continue;
    if (!/^goodparts-worker-[a-z0-9-]+$/.test(revision.metadata?.name)) throw new Error('Unexpected revision name');
    console.log(`Stopping Cloud Run revision ${revision.metadata.name}`);
    run('gcloud', ['run', 'revisions', 'delete', revision.metadata.name, ...common, '--quiet']);
  }
  verifyCloudRun(run, prepared.outputs.WorkerDomain);
  // deploy repeats the migration and consumer gates before activation. Never bypass it.
  await release({ image: prepared.image }, { run });
  console.log('AWS is active. Update RevenueCat to the printed AWS webhook base; keep the relay for old callbacks/retries, then delete it.');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  cutover(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
