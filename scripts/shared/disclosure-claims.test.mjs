import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { appUrl, repoUrl, skipUnlessApps } from './paths.mjs';

/**
 * Recipient-entry claims that can be checked against code (GOO-868, from the GOO-666 processor
 * review, section 4).
 *
 * `provider-disclosure.test.mjs` reconciles the LLM routes and the Expo push payload. This
 * file holds the other entries in `subprocessors.json` to the code that feeds those recipients:
 * Sentry's sampling and identity, the direct APNs Live Activity push, the email handed to
 * RevenueCat Web Billing, AssemblyAI's EU endpoint and transcript deletion, and the backup window
 * the public pages state. A code change that makes an entry wrong fails here until the entry is
 * reviewed. Claims that only a dashboard or a contract can show (Supabase's AI opt-ins, the
 * AssemblyAI training opt-out, Sentry's server-side scrubbing) are not checked here.
 */

// Paths keep their monorepo spelling: backend/<x> is this repository, apps/<app>/<x> a sibling
// app checkout (paths.mjs). A test that reads an app that is not checked out skips.
const resolve = (path) => {
  if (path.startsWith('backend/')) return repoUrl(path.slice('backend/'.length));
  const app = /^apps\/([^/]+)\/(.*)$/.exec(path);
  assert.ok(app, `unexpected path ${path}`);
  return appUrl(app[1], app[2]);
};
const read = (path) => readFileSync(resolve(path), 'utf8');
const WEB = 'apps/goodparts-web/src/';
let inventoryCache;
const inventory = () => {
  inventoryCache ??= JSON.parse(read(`${WEB}lib/subprocessors.json`));
  return inventoryCache;
};
const entry = (pattern) => {
  const found = inventory().services.find(({ name }) => pattern.test(name));
  assert.ok(found, `subprocessors.json has no entry matching ${pattern}`);
  return { ...found, text: `${found.data} ${found.purpose}` };
};

test('the Sentry entry matches the app and worker SDK configuration', { skip: skipUnlessApps('goodparts', 'goodparts-web') }, () => {
  const sentry = entry(/^Sentry$/);
  const layout = read('apps/goodparts/app/_layout.tsx');
  const appConfig = read('apps/goodparts/src/services/sentry.ts');
  const worker = read('backend/worker/src/sentry.ts');

  // GOO-1016: the app never sets the Supabase uid as the Sentry user. It sets a random id minted
  // on the device for GoodParts alone, so the entry says that for the app. The worker still tags
  // its reports with the owner's account id, so the entry keeps saying that for the worker until
  // the worker changes too.
  const sentryUser = read('apps/goodparts/src/services/sentryUser.ts');
  const pipeline = read('backend/worker/src/pipeline.ts');
  assert.doesNotMatch(layout, /Sentry\.setUser\(/);
  assert.match(layout, /bindAppSentryUser\(useJournalStore, Sentry\.setUser\)/);
  assert.match(sentryUser, /const ID_PREFIX = 'gp-';/);
  assert.match(sentry.data, /The app's reports carry a random ID created on your device for this app only, never your account ID/);
  // The rotation promise is qualified: with no user set (signed out, and every cold launch until the
  // app-scoped id resolves) the native SDKs put their per-install installation id on crash reports,
  // and native release-health sessions always carry it as `did`, whatever user is set. Session
  // tracking is on, so the entry has to name session-health records too.
  assert.match(layout, /enableAutoSessionTracking: true,/);
  assert.match(sentry.data, /crash reports sent while no account is signed in, including the first moments of each launch, and the app's session-health records/);
  assert.match(sentry.data, /it stays the same for every account used on that device/);
  assert.match(pipeline, /captureError\([^)]*userId: owner/);
  assert.match(sentry.data, /Reports from our processing worker can carry your pseudonymous account ID/);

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

test('the Apple entry names the Live Activity push the worker sends to APNs directly', { skip: skipUnlessApps('goodparts-web') }, () => {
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

test('the RevenueCat entry names the email and Stripe used by web billing', { skip: skipUnlessApps('goodparts-web') }, () => {
  const billing = entry(/RevenueCat/);
  // The /upgrade page that sent the email went with the closed site (goodparts-suaz); the policy
  // keeps describing what applied.
  assert.match(billing.data, /email address/);
  assert.match(billing.name, /Stripe/);
  assert.match(billing.purpose, /RevenueCat Web Billing, with Stripe processing the payment/);
  assert.match(read(`${WEB}app/(marketing)/privacy/page.tsx`), /RevenueCat Web Billing, with Stripe as its payment processor/);
});

test('the AssemblyAI entry matches the endpoint and the deletion the code performs', { skip: skipUnlessApps('goodparts-web') }, () => {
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

test('the pages state the database backup window and keep the six-month ceiling', { skip: skipUnlessApps('goodparts-web') }, () => {
  const supabase = entry(/^Supabase$/);
  const privacy = read(`${WEB}app/(marketing)/privacy/page.tsx`).replace(/\s+/g, ' ');
  const health = read(`${WEB}app/(marketing)/consumer-health-privacy/page.tsx`).replace(/\s+/g, ' ');
  assert.match(supabase.purpose, /daily database backups for 7 days/);
  assert.match(privacy, /keeps daily backups for 7 days/);
  assert.match(health, /daily backups are kept for 7 days/);
  // GOO-849's ceiling, stated the same way on both policy pages (the help article went with goodparts-suaz).
  assert.match(privacy, /backup copies within six months/);
  assert.match(health, /no later than six months after authentication/);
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

  const deployment = JSON.parse(read('backend/worker/aws/runtime.json'));
  assert.ok(deployment.secrets.includes('REVENUECAT_V2_SECRET_API_KEY'));
  assert.ok(!deployment.secrets.includes('REVENUECAT_SECRET_API_KEY'), 'the retired v1 secret is still mounted');
  assert.match(deployment.environment.REVENUECAT_PROJECT_ID, /^proj[0-9a-f]+$/);

  const config = read('backend/worker/src/config.ts');
  assert.match(config, /export const REVENUECAT_PROJECT_ID_PATTERN = \/\^proj\[0-9a-f\]\+\$\/;/);
  const preflight = read('backend/worker/aws/deploy.mjs');
  assert.ok(preflight.includes('/^proj[0-9a-f]+$/'), 'AWS deployment must check the same project id rule');
});

test('the Supabase entry no longer describes AI assistant opt-ins that are off', { skip: skipUnlessApps('goodparts-web') }, () => {
  // GOO-862 gate, item 5: get_organization returned opt_in_tags [] on 2026-10-01, so the
  // sentence saying the dashboard AI assistant was enabled over-disclosed. Re-enabling an opt-in
  // needs this entry to say so again.
  const supabase = entry(/^Supabase$/);
  assert.doesNotMatch(supabase.text, /AI assistant|to OpenAI/);
});

test('the RevenueCat retention wording matches the customer delete on account deletion', { skip: skipUnlessApps('goodparts-web') }, () => {
  // GOO-883 deletes the RevenueCat customer through the v2 API (asserted above), so no page may
  // say RevenueCat keeps the subscription records; Stripe and the stores still keep theirs.
  const billing = entry(/RevenueCat/);
  assert.match(billing.purpose, /our server deletes your RevenueCat customer record/);
  assert.match(billing.purpose, /Stripe, Apple and Google keep their own payment and purchase records/);
  // The customer delete cancels a RevenueCat Billing (web) subscription at once
  // (revenuecat-erasure.ts); only the store subscriptions outlive the account.
  assert.match(billing.purpose, /does not cancel an App Store or Google Play subscription/);
  assert.match(billing.purpose, /a web subscription is cancelled when the RevenueCat customer is deleted/);
  assert.doesNotMatch(billing.purpose, /does not cancel a subscription/);
  const privacy = read(`${WEB}app/(marketing)/privacy/page.tsx`).replace(/\s+/g, ' ');
  const health = read(`${WEB}app/(marketing)/consumer-health-privacy/page.tsx`).replace(/\s+/g, ' ');
  for (const page of [privacy, health]) {
    assert.doesNotMatch(page, /records (?:stay with|held by) RevenueCat/, 'a page still says RevenueCat keeps the records');
  }
  assert.match(privacy, /we delete your RevenueCat customer record/);
  assert.match(privacy, /a web subscription is cancelled when we delete your RevenueCat customer record/);
  assert.match(health, /we delete the RevenueCat customer record/);
});

test('the PostHog entry matches decision 032 and what reaches PostHog today', { skip: skipUnlessApps('goodparts', 'goodparts-web') }, () => {
  // GOO-862 gate, item 6b: the worker sends PostHog person deletions, so PostHog is a recipient
  // and must be named. Each claim in the entry is held to the code that makes it true.
  const posthog = entry(/^PostHog$/);
  const erasure = read('backend/worker/src/posthog-erasure.ts');
  const appConfig = read('apps/goodparts/src/services/posthogConfig.ts');
  const deployment = JSON.parse(read('backend/worker/aws/runtime.json'));

  // Keyed by the random analytics id, never the uid (decision 032 §1).
  assert.match(posthog.data, /pseudonymous analytics ID/);
  assert.match(posthog.data, /not derived from your account ID or email/);
  assert.match(erasure, /The ref is a profiles\.analytics_id/);
  // Person and events deleted on account deletion, and PostHog deletes asynchronously.
  assert.match(erasure, /delete_events: true,/);
  assert.match(erasure, /\/persons\/bulk_delete\//);
  assert.ok(deployment.secrets.includes('POSTHOG_PERSONAL_API_KEY'), 'the worker no longer erases PostHog persons; review the entry');
  assert.match(posthog.purpose, /asks PostHog to delete the person and events recorded under your analytics ID/);
  assert.match(posthog.purpose, /on its own schedule/);
  // No content, no recordings, no replays; GeoIP is off in the app's options.
  assert.match(posthog.data, /Never journal content, recordings, transcripts, names, prices or session replays/);
  assert.match(appConfig, /disableGeoip: true as const,/);
  assert.match(appConfig, /enableSessionReplay: false as const,/);
  assert.match(posthog.purpose, /turns off PostHog's IP-based location lookup/);

  // Since GOO-969 the app sends analytics, but only after an analytics grant. The entry says so,
  // and its event list and opt-in wording follow the signed in-app disclosure.
  const disclosure = read('apps/goodparts/src/services/analyticsDisclosure.ts');
  assert.match(posthog.data, /^Only if you allow usage analytics in the app/);
  assert.match(posthog.purpose, /Off unless you allow it/);
  assert.doesNotMatch(posthog.data, /no released version of the app sends analytics/);
  for (const event of ['app opened', 'onboarding completed', 'first session started and completed',
    'paywall viewed', 'purchase started, completed or restored',
    // GOO-1102: the onboarding step events (decision 039).
    'each onboarding step viewed, completed or skipped',
    'each answer to a permission asked during onboarding (microphone, notifications, app lock)',
    'leaving the app during onboarding']) {
    assert.ok(posthog.data.includes(event), `the PostHog entry no longer lists "${event}"`);
    assert.ok(disclosure.includes(event), `the signed disclosure no longer lists "${event}"`);
  }
  // A DPA is claimed only once one is filed (GOO-862 gate); none is evidenced yet.
  assert.doesNotMatch(posthog.text, /\bDPA\b|data processing (?:agreement|addendum)/i);
});

test('while the ChatGPT connector is off, the inventory and pages say so and its routes are gone', { skip: skipUnlessApps('goodparts-web') }, () => {
  // GOO-862 gate: Vercel's terms prohibit sensitive data in Customer Data, so the connector is
  // dark (MCP_CONNECTOR_ENABLED unset) and nothing published may say journal data flows through
  // Vercel. The disclosure and the default-off gate are held together.
  const vercel = entry(/^Vercel$/);
  assert.doesNotMatch(vercel.text, /journal results|search phrases|reflection text|AI Gateway/);
  assert.match(vercel.data, /No journal content passes through Vercel while the ChatGPT connector is unavailable/);
  assert.match(vercel.purpose, /currently unavailable/);
  assert.match(entry(/^OpenAI ChatGPT$/).data, /^Nothing while the ChatGPT connector is unavailable\./);

  // goodparts-suaz removed the connector: no /mcp or OAuth metadata route is left to serve it.
  assert.ok(!existsSync(resolve(`${WEB}app/mcp/route.ts`)), 'the MCP route is back; restore the connector gate checks');
  assert.ok(!existsSync(resolve(`${WEB}app/.well-known/oauth-protected-resource/route.ts`)), 'the OAuth metadata route is back');

  const privacy = read(`${WEB}app/(marketing)/privacy/page.tsx`).replace(/\s+/g, ' ');
  const health = read(`${WEB}app/(marketing)/consumer-health-privacy/page.tsx`).replace(/\s+/g, ' ');
  assert.match(privacy, /Connecting \{APP_NAME\} to ChatGPT is currently unavailable/);
  assert.match(health, /The optional ChatGPT connector is currently unavailable/);
  for (const page of [privacy, health]) {
    assert.doesNotMatch(page, /authorizes OpenAI to receive|Allowing this optional connection/,
      'a page still describes the connector as available');
  }
});
