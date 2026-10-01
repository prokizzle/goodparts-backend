import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * Recipient-entry claims that can be checked against code (GOO-868, from the GOO-666 processor
 * review, section 4).
 *
 * `provider-disclosure.test.mjs` reconciles the gateway allowlist and the Expo push payload. This
 * file holds the other entries in `subprocessors.json` to the code that feeds those recipients:
 * Sentry's sampling and identity, the direct APNs Live Activity push, the email handed to
 * RevenueCat Web Billing, AssemblyAI's EU endpoint and transcript deletion, and the backup window
 * the public pages state. A code change that makes an entry wrong fails here until the entry is
 * reviewed. Claims that only a dashboard or a contract can show (Supabase's AI opt-ins, the
 * AssemblyAI training opt-out, Sentry's server-side scrubbing) are not checked here.
 */

const ROOT = new URL('../../', import.meta.url);
const read = (path) => readFileSync(new URL(path, ROOT), 'utf8');
const WEB = 'apps/goodparts-web/src/';
const inventory = JSON.parse(read(`${WEB}lib/subprocessors.json`));
const entry = (pattern) => {
  const found = inventory.services.find(({ name }) => pattern.test(name));
  assert.ok(found, `subprocessors.json has no entry matching ${pattern}`);
  return { ...found, text: `${found.data} ${found.purpose}` };
};

test('the Sentry entry matches the app and worker SDK configuration', () => {
  const sentry = entry(/^Sentry$/);
  const layout = read('apps/goodparts/app/_layout.tsx');
  const appConfig = read('apps/goodparts/src/services/sentry.ts');
  const worker = read('backend/worker/src/sentry.ts');

  // The app tags every event with the Supabase uid, so the entry has to say so.
  assert.match(layout, /Sentry\.setUser\(\{ id: /);
  assert.match(sentry.data, /pseudonymous account ID/);

  // Traces are sampled, not off: the entry says "a sample", and replay is off in both modes.
  assert.match(appConfig, /^ {2}tracesSampleRate: 0\.05,$/m, 'trace sampling changed; review the Sentry entry');
  assert.match(appConfig, /^ {2}profilesSampleRate: 0\.05,$/m, 'profile sampling changed; review the Sentry entry');
  assert.match(appConfig, /^ {2}replaysSessionSampleRate: 0,$/m);
  assert.match(appConfig, /^ {2}replaysOnErrorSampleRate: 0,$/m);
  assert.doesNotMatch(appConfig, /^\s+(?:Sentry\.)?mobileReplayIntegration\(/m, 'replay is registered again');
  assert.match(layout, /attachScreenshot: false,/);
  assert.match(sentry.data, /performance traces and profiles from a sample of app sessions/);
  assert.match(sentry.purpose, /Session replay and screenshots are off/);

  // Both sides scrub before sending; the worker sends no transactions and captures no locals.
  assert.match(layout, /beforeSend\(event\) \{\n\s+return beforeSendEvent\(/);
  assert.match(layout, /beforeSendTransaction\(event\) \{\n\s+return beforeSendTransactionEvent\(/);
  assert.match(worker, /^\s+beforeSend,$/m);
  assert.match(worker, /stackFrameVariables: false,/);
  assert.match(worker, /tracesSampleRate: 0,/);
  assert.match(sentry.purpose, /the app and worker remove fields that can hold journal content/);
});

test('the Apple entry names the Live Activity push the worker sends to APNs directly', () => {
  const apple = entry(/Apple Push Notification service/);
  const apns = read('backend/worker/src/apns.ts');
  assert.match(apns, /export const APNS_HOST = "api\.push\.apple\.com";/);
  assert.match(apple.data, /Live Activity push token/);
  assert.match(apple.data, /directly to Apple/);

  // Every terminal label the push can carry is quoted, and nothing else rides in the card.
  const labels = [...apns.matchAll(/"(Your entr(?:y|ies) [^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(labels).size, 4, 'expected four terminal labels in terminalLabel');
  for (const label of labels) assert.ok(apple.data.includes(`"${label}"`), `the Apple entry should quote "${label}"`);
  assert.match(apns, /props: JSON\.stringify\(\{ label, progress \}\)/,
    'the Live Activity content state carries more than a label and progress; review the Apple entry');
});

test('the RevenueCat entry names the email and Stripe used by web billing', () => {
  const billing = entry(/RevenueCat/);
  const upgrade = read(`${WEB}app/(service)/upgrade/page.tsx`);
  assert.match(upgrade, /customerEmail: session\.user\.email,/);
  assert.match(billing.data, /email address/);
  assert.match(billing.name, /Stripe/);
  assert.match(billing.purpose, /RevenueCat Web Billing, with Stripe processing the payment/);
  assert.match(read(`${WEB}app/(marketing)/privacy/page.tsx`), /RevenueCat Web Billing, with Stripe as its payment processor/);
});

test('the AssemblyAI entry matches the endpoint and the deletion the code performs', () => {
  const assembly = entry(/^AssemblyAI/);
  const edge = read('backend/supabase/functions/transcribe/handler.ts');
  const worker = read('backend/worker/src/assemblyai.ts');
  for (const source of [edge, worker]) {
    assert.match(source, /ASSEMBLYAI_BASE = ['"]https:\/\/api\.eu\.assemblyai\.com['"];/, 'the EU endpoint changed');
    assert.ok(source.includes('/v2/transcript/'), 'the transcript endpoint moved');
    assert.match(source, /method: ['"]DELETE['"]/, 'transcript deletion is gone; review the AssemblyAI entry');
  }
  // "EU" is the endpoint, not the whole processing footprint; the name must not suggest otherwise.
  assert.doesNotMatch(assembly.name, /EU/);
  assert.match(assembly.purpose, /EU processing endpoint/);
  assert.match(assembly.purpose, /may be processed in the US/);
  // The edge function cannot delete audio whose transcript was never created (handler.ts header).
  assert.match(edge, /there's nothing to\n\/\/ DELETE/);
  assert.match(assembly.purpose, /best-effort/);
  assert.doesNotMatch(assembly.text, /do not permit training/);
});

test('the pages state the database backup window and keep the six-month ceiling', () => {
  const supabase = entry(/^Supabase$/);
  const privacy = read(`${WEB}app/(marketing)/privacy/page.tsx`).replace(/\s+/g, ' ');
  const health = read(`${WEB}app/(marketing)/consumer-health-privacy/page.tsx`).replace(/\s+/g, ' ');
  const help = read(`${WEB}app/(marketing)/help/account-and-devices/page.tsx`).replace(/\s+/g, ' ');
  assert.match(supabase.purpose, /daily database backups for 7 days/);
  assert.match(privacy, /keeps daily backups for 7 days/);
  assert.match(health, /daily backups are kept for 7 days/);
  // GOO-849's ceiling, stated the same way on all three pages.
  assert.match(privacy, /backup copies within six months/);
  assert.match(health, /no later than six months after authentication/);
  assert.match(help, /from backups within six months/);
  // Recipient deletion is not wired for every recipient (RevenueCat E8, Sentry), so the promise is qualified.
  assert.doesNotMatch(health, /notifying recipients to delete/);
  assert.match(health, /asking the recipients that hold the data to delete it, with these exceptions/);
});

test('account deletion reaches RevenueCat through the v2 customer delete, wired to a v2 key', () => {
  // GOO-883. RevenueCat no longer issues v1 secret keys and refuses a v2 key on v1 paths, so
  // the erasure the RevenueCat entry relies on must call the v2 endpoint with the v2 key, and
  // the deployment must mount that key and the project id the path needs.
  const erasure = read('backend/worker/src/revenuecat-erasure.ts');
  assert.match(erasure, /const REVENUECAT_API = "https:\/\/api\.revenuecat\.com";/, 'the RevenueCat host changed');
  assert.ok(
    erasure.includes('`${REVENUECAT_API}/v2/projects/${projectId}/customers/${customerId}`'),
    'the v2 customer delete path changed; review the RevenueCat entry and decision 032',
  );
  assert.match(erasure, /const customerId = encodeURIComponent\(appUserId\);/, 'the customer id must be encoded');
  assert.match(erasure, /method: "DELETE"/);
  assert.match(erasure, /authorization: `Bearer \$\{cfg\.secretApiKey\.trim\(\)\}`/);
  assert.doesNotMatch(erasure, /\/v1\/subscribers/, 'the v1 subscriber delete refuses v2 keys');
  // The response body is never read, so it can never be logged.
  assert.doesNotMatch(erasure, /\.json\(\)|\.text\(\)|readJsonBody/);

  const deployment = read('backend/worker/service.yaml');
  assert.match(deployment, /- name: REVENUECAT_V2_SECRET_API_KEY\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: REVENUECAT_V2_SECRET_API_KEY\n/);
  assert.doesNotMatch(deployment, /REVENUECAT_SECRET_API_KEY/, 'the retired v1 secret is still mounted');
  const projectId = deployment.match(/- name: REVENUECAT_PROJECT_ID\n\s+value:\s*"?([^"\n]+)"?\n/);
  assert.ok(projectId, 'service.yaml must set REVENUECAT_PROJECT_ID for the v2 path');
  assert.match(projectId[1].trim(), /^proj[0-9a-f]+$/);

  const config = read('backend/worker/src/config.ts');
  assert.match(config, /export const REVENUECAT_PROJECT_ID_PATTERN = \/\^proj\[0-9a-f\]\+\$\/;/);
  const preflight = read('backend/worker/deploy-config.sh');
  assert.ok(preflight.includes('[[ "$RC_PROJECT_ID" =~ ^proj[0-9a-f]+$ ]]'), 'deploy-config.sh must check the same project id rule');
});
