import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { appUrl, skipUnlessApps } from './paths.mjs';

/**
 * The published privacy policy must name the processors that actually receive journal text.
 *
 * It did not. Until GOO-654 the policy named OpenRouter, OpenAI and Google Gemini as the AI
 * providers; production has routed through Vercel AI Gateway to a different set for months.
 * Nothing caught it because the two live in different surfaces and agreement was kept by
 * memory. That is the same defect the FTC charged Monument and Healthline for, and under
 * Washington's My Health My Data Act naming actual recipients is an obligation rather than a
 * courtesy — see apps/goodparts-web/context/decisions/009-regulated-data-classification.md.
 *
 * So this reconciles the disclosure against the code, which is what GOO-633 asked for.
 *
 * The three synchronous edge functions call AWS Bedrock in us-east-1 directly (GOO-873), and the
 * worker does too (GOO-872, GOO-875). The Vercel AI Gateway route, with its allowlist of seven
 * inference providers, was retired on 2026-10-01 (GOO-887): its adapter, key mount and
 * disclosure section are gone, and the tests below fail if any of them comes back without the
 * other, so the inventory and the routes cannot drift apart again.
 */

const GATEWAY = new URL('../../worker/src/llm/gateway.ts', import.meta.url);
const CONSUMER_HEALTH_PAGE = appUrl('goodparts-web', 'src/app/(marketing)/consumer-health-privacy/page.tsx');
/** The edge functions that call Bedrock (GOO-873), by the file holding the model call. */
const BEDROCK_EDGE_FUNCTIONS = [
  new URL('../../supabase/functions/embed-query/handler.ts', import.meta.url),
  new URL('../../supabase/functions/suggest-part-names/handler.ts', import.meta.url),
  // recall-answer (GOO-788) keeps its model call in compose.ts, beside its handler.
  new URL('../../supabase/functions/recall-answer/compose.ts', import.meta.url),
];
const BEDROCK_HOST = 'bedrock-runtime.us-east-1.amazonaws.com';
/** Since goodparts-2td the edges hand their model calls to the worker's LLM proxy, our own host. */
const WORKER_LLM_HOST = 'worker.goodparts.ai';
const LLM_PROXY = new URL('../../worker/src/llm-proxy/handler.ts', import.meta.url);
const PRIVACY_PAGE = appUrl('goodparts-web', 'src/app/(marketing)/privacy/page.tsx');

const INVENTORY = appUrl('goodparts-web', 'src/lib/subprocessors.json');
const read = (url) => readFileSync(url, 'utf8');
// The inventory and the privacy pages live in the goodparts-web repo (paths.mjs). Without that
// checkout the tests that read them skip, and the worker and edge checks still run.
const SKIP_WEB = skipUnlessApps('goodparts-web');
const inventory = SKIP_WEB ? {} : JSON.parse(read(INVENTORY));

test('the worker has no gateway adapter, so no gateway provider allowlist exists to disclose', () => {
  // GOO-887. The allowlist lived in the gateway adapter; with the adapter gone there is no
  // provider set to reconcile, and the inventory must not keep publishing one.
  assert.equal(existsSync(GATEWAY), false, 'worker/src/llm/gateway.ts is back; it needs decision 005 and a disclosure review');
  // The inventory half needs the goodparts-web checkout; `inventory` is empty without it.
  for (const key of ['gatewayProviders', 'gatewayData', 'gatewayRouting']) {
    assert.equal(key in inventory, false, `subprocessors.json still publishes ${key}`);
  }
});

test('the edge functions reach Bedrock in us-east-1, through the worker, and nothing else', () => {
  // GOO-873, goodparts-2td. Each function's bedrock.ts is its only route: the worker's LLM proxy,
  // our own host, asserted before any request is built. The proxy sends on to Bedrock in
  // us-east-1 alone (below), so the recipient the inventory names is unchanged.
  for (const fn of BEDROCK_EDGE_FUNCTIONS) {
    const source = read(fn);
    assert.doesNotMatch(source, /\bonly:\s*\[/, `${fn.pathname} still inlines a gateway allowlist`);
    assert.doesNotMatch(source, /ai-gateway\.vercel\.sh|AI_GATEWAY_/, `${fn.pathname} still reaches the gateway`);
    assert.match(source, /from '\.\/bedrock\.ts'/, `${fn.pathname} does not route through its bedrock.ts`);
    const bedrock = read(new URL('./bedrock.ts', fn));
    assert.ok(bedrock.includes(`export const WORKER_LLM_HOST = '${WORKER_LLM_HOST}';`), `${fn.pathname}: bedrock.ts host`);
    assert.match(bedrock, /url\.hostname === WORKER_LLM_HOST/, `${fn.pathname}: bedrock.ts no longer pins the host`);
    // Every URL literal in the function and its bedrock.ts is the worker. The one other
    // host is the x-amzn-errortype example in a comment, matched exactly so a lookalike
    // (internal.amazon.com.evil.test) is still a new recipient.
    for (const text of [source, bedrock]) {
      for (const [url] of text.matchAll(/https?:\/\/[\w.-]+/g)) {
        assert.ok(
          url === `https://${WORKER_LLM_HOST}` || url === 'http://internal.amazon.com',
          `${fn.pathname} names ${url}; a new recipient needs a disclosure review`,
        );
      }
    }
  }
});

test('the worker\'s LLM proxy sends the edges\' calls to Bedrock in us-east-1 and nowhere else', () => {
  // goodparts-2td. The proxy builds every upstream URL from the worker's Bedrock adapter, whose
  // signing refuses any other host, and names no URL of its own.
  const proxy = read(LLM_PROXY);
  assert.match(proxy, /import \{ BEDROCK_OPENAI_BASE_URL, BEDROCK_ORIGIN \} from "\.\.\/llm\/bedrock\.ts";/);
  assert.equal([...proxy.matchAll(/https?:\/\/[\w.-]+/g)].length, 0, 'the proxy names a URL of its own');
  const adapter = read(new URL('../../worker/src/llm/bedrock.ts', import.meta.url));
  assert.ok(adapter.includes(`export const BEDROCK_HOST = "${BEDROCK_HOST}";`));
});

test('the published inventory names Amazon Bedrock for what the edge functions send it', { skip: SKIP_WEB }, () => {
  // GOO-873. Journal-derived text (part quotes, recall evidence) and search phrases reach
  // Amazon Bedrock from the three edge functions, not AI Gateway. The inventory has to name
  // that recipient and stop attributing search phrases to the gateway's providers.
  const bedrock = inventory.services.find(({ name }) => /Amazon Bedrock/.test(name));
  assert.ok(bedrock, 'subprocessors.json must name Amazon Bedrock as a recipient');
  for (const category of [/search phrases/i, /part/i, /recall/i]) {
    assert.match(`${bedrock.data} ${bedrock.purpose}`, category, `the Bedrock entry must cover ${category}`);
  }
  const vercel = inventory.services.find(({ name }) => name === 'Vercel');
  assert.doesNotMatch(vercel.data, /search phrases sent through AI Gateway/i);
});

test('no inventory entry describes AI Gateway as a route or a fallback for our AI processing', { skip: SKIP_WEB }, () => {
  // GOO-887. The key is revoked and unmounted, so a sentence offering AI Gateway as a fallback
  // (or as where inference runs) would publish a recipient that no longer exists. GOO-862
  // rewrote the Vercel entry, so it is no longer excluded.
  for (const service of inventory.services) {
    assert.doesNotMatch(`${service.data} ${service.purpose}`, /AI Gateway/,
      `${service.name} still mentions AI Gateway`);
  }
});

test('the recipient inventory has a review date and describes data and purposes', { skip: SKIP_WEB }, () => {
  assert.match(inventory.lastReviewed, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(inventory.lastReviewed).toISOString().slice(0, 10), inventory.lastReviewed);
  assert.ok(inventory.services.length > 0);
  for (const service of inventory.services) {
    for (const field of ['name', 'data', 'purpose']) {
      assert.equal(typeof service[field], 'string');
      assert.ok(service[field].trim(), `${service.name} is missing ${field}`);
    }
  }
});

test('the privacy page renders the maintained inventory and review date', { skip: SKIP_WEB }, () => {
  const page = read(PRIVACY_PAGE);
  assert.match(page, /import subprocessors from "@\/lib\/subprocessors\.json"/);
  for (const expression of [
    'subprocessors.lastReviewed', 'subprocessors.services.map',
    'service.name', 'service.data', 'service.purpose',
  ]) assert.ok(page.includes(expression), `privacy page stopped rendering ${expression}`);
});

test('neither privacy page renders an AI Gateway provider section any more', { skip: SKIP_WEB }, () => {
  // GOO-887. The "AI Gateway Inference Providers (Fallback Only)" list and its two paragraphs
  // went with the inventory keys they rendered.
  for (const url of [PRIVACY_PAGE, CONSUMER_HEALTH_PAGE]) {
    const page = read(url);
    assert.match(page, /subprocessors\.services\.map/, `${url.pathname} stopped rendering the inventory`);
    assert.doesNotMatch(page, /gatewayProviders|gatewayData|gatewayRouting|AI Gateway Inference Providers/,
      `${url.pathname} still renders the AI Gateway section`);
    assert.doesNotMatch(page, /AI Gateway/, `${url.pathname} still names AI Gateway`);
  }
});

test('the worker can be configured for exactly one route: Bedrock', () => {
  // GOO-864 removed OpenRouter, GOO-872 added Bedrock in us-east-1, and GOO-887 retired the
  // gateway. A route added needs a disclosure review first, and this is where that shows up.
  const deployment = JSON.parse(read(new URL('../../worker/aws/runtime.json', import.meta.url)));
  assert.equal(deployment.environment.LLM_PROVIDER, 'bedrock', 'AWS runtime must use only Bedrock');
  assert.doesNotMatch(JSON.stringify(deployment), /OPENROUTER|AI_GATEWAY_|ai-gateway\.vercel\.sh/i,
    'a new provider credential requires recipient-inventory review');
  assert.equal(existsSync(new URL('../../worker/src/llm/openrouter.ts', import.meta.url)), false,
    'a second LLM adapter needs a disclosure review (decision 005)');
  assert.equal(existsSync(GATEWAY), false, 'a second LLM adapter needs a disclosure review (decision 005)');
  const factory = read(new URL('../../worker/src/llm/factory.ts', import.meta.url));
  assert.match(factory, /return createHttpLlmPort\(bedrockAdapterConfig\);/);
  assert.equal((factory.match(/createHttpLlmPort\(/g) ?? []).length, 1,
    'the factory builds exactly one adapter: Bedrock');
  assert.doesNotMatch(factory, /gatewayAdapterConfig|ai-gateway/);
});

test('the worker\'s Bedrock adapter reaches Bedrock in us-east-1 and nothing else', () => {
  // GOO-945. Journal text leaves the worker for one AWS host. The instance-role
  // metadata service carries credentials, never journal text.
  const adapter = read(new URL('../../worker/src/llm/bedrock.ts', import.meta.url));
  assert.ok(adapter.includes(`export const BEDROCK_HOST = "${BEDROCK_HOST}";`), 'worker bedrock.ts host');
  assert.match(adapter, /url\.host !== BEDROCK_HOST/, 'worker bedrock.ts no longer pins the signing host');
  const allowed = new Set([
    'http://169.254.169.254',
    'http://internal.amazon.com',
  ]);
  for (const file of ['bedrock.ts', 'aws-credentials.ts', 'aws-sigv4.ts']) {
    const text = read(new URL(`../../worker/src/llm/${file}`, import.meta.url));
    for (const [url] of text.matchAll(/https?:\/\/[\w.-]+/g)) {
      assert.ok(allowed.has(url), `worker/src/llm/${file} names ${url}; a new recipient needs a disclosure review`);
    }
  }
});

/** Whether a deployment routes the worker's LLM calls to Bedrock (an uncommented LLM_PROVIDER). */
export function routesWorkerToBedrock(deployment) {
  return /^\s*- name: LLM_PROVIDER\s*\n\s*value:\s*"?bedrock"?/m.test(deployment);
}

/** service.yaml as the GOO-875 cut-over leaves it: the commented LLM_PROVIDER block uncommented. */
export function simulateBedrockCutOver(deployment) {
  return deployment.replace(
    /^(\s*)# (- name: LLM_PROVIDER)\n(\s*)# ( +value: bedrock)$/m,
    (_match, indent, name, valueIndent, value) => `${indent}${name}\n${valueIndent}${value}`,
  );
}

/** service.yaml after the cut-over: unchanged once it already routes to Bedrock, simulated before. */
export function cutOverDeployment(deployment) {
  return routesWorkerToBedrock(deployment) ? deployment : simulateBedrockCutOver(deployment);
}

/** The interim "moving from AI Gateway" wording, which has to go once the worker routes to Bedrock. */
export function staleCutOverWording(deployment, inventoryJson) {
  if (!routesWorkerToBedrock(deployment)) return [];
  const bedrock = inventoryJson.services.find(({ name }) => /Amazon Bedrock/.test(name));
  return [bedrock?.data, bedrock?.purpose]
    .filter((field) => typeof field === 'string')
    .flatMap((field) => field.split(/(?<=\.)\s+/))
    .filter((sentence) => /moving from AI Gateway|either route/i.test(sentence));
}

/** A negated sentence discloses nothing. */
const NEGATION =
  /\b(no|not|never|none|neither|nor|without|except|excluding|excludes?|unless|other than)\b|n['’]t\b/i;

/** The sentences of an entry's data and purpose that do not negate anything. */
function affirmedSentences({ data, purpose }) {
  return [data, purpose].join('.\n').split(/[;.\n]/).filter((sentence) => !NEGATION.test(sentence));
}

/**
 * What a deployment that routes the worker to Bedrock needs the Amazon Bedrock entry to name:
 * background journal analysis on journal text, and the embeddings the worker writes, each in an
 * affirmative sentence. Returns the missing categories; empty when the deployment keeps the
 * gateway or the entry covers them.
 */
export function bedrockRouteDisclosureGaps(deployment, inventoryJson) {
  if (!routesWorkerToBedrock(deployment)) return [];
  const bedrock = inventoryJson.services.find(({ name }) => /Amazon Bedrock/.test(name));
  if (!bedrock) return ['an Amazon Bedrock entry'];
  const sentences = affirmedSentences(bedrock);
  return [
    [/journal (text|entries)/i, 'journal text'],
    [/background journal analysis/i, 'background journal analysis'],
    [/embeddings?/i, 'embeddings'],
  ].filter(([pattern]) => !sentences.some((sentence) => pattern.test(sentence))).map(([, label]) => label);
}

test('switching the worker to Bedrock needs the inventory to cover journal analysis there', { skip: SKIP_WEB }, () => {
  // GOO-875 flips LLM_PROVIDER. Until the Amazon Bedrock entry names background journal
  // analysis and embeddings, that flip fails here, so the disclosure cannot trail the routing.
  const deployment = read(new URL('../../worker/service.yaml', import.meta.url));
  assert.deepEqual(bedrockRouteDisclosureGaps(deployment, inventory), [],
    'the Bedrock entry must cover journal text, background analysis and embeddings before the worker routes to it');
});

test('the published inventory already covers the GOO-875 cut-over (simulated flip)', { skip: SKIP_WEB }, () => {
  // GOO-885. The cut-over must not wait on a disclosure edit, so the flip is simulated here
  // against the real inventory without touching service.yaml.
  const deployment = read(new URL('../../worker/service.yaml', import.meta.url));
  const flipped = cutOverDeployment(deployment);
  if (!routesWorkerToBedrock(deployment)) {
    assert.notEqual(flipped, deployment, 'service.yaml no longer carries the commented cut-over block to simulate');
  }
  assert.ok(routesWorkerToBedrock(flipped), 'the simulated flip should route the worker to Bedrock');
  assert.deepEqual(bedrockRouteDisclosureGaps(flipped, inventory), []);
});

test('the simulated flip is a no-op once service.yaml really routes to Bedrock', { skip: SKIP_WEB }, () => {
  // GOO-875 uncomments the block itself; the simulated-flip test must keep passing then.
  const live = read(new URL('../../worker/service.yaml', import.meta.url));
  const reallyFlipped = simulateBedrockCutOver(live);
  assert.ok(routesWorkerToBedrock(reallyFlipped));
  assert.equal(cutOverDeployment(reallyFlipped), reallyFlipped);
  assert.deepEqual(bedrockRouteDisclosureGaps(cutOverDeployment(reallyFlipped), inventory), []);
});

test('the interim "either route" wording goes when the worker routes to Bedrock', { skip: SKIP_WEB }, () => {
  // GOO-885 review. The purpose says the move is under way; once service.yaml flips, that
  // sentence is stale and this fails until it is edited with the flip.
  const live = read(new URL('../../worker/service.yaml', import.meta.url));
  assert.deepEqual(staleCutOverWording(live, inventory), []);
  // GOO-875 flipped service.yaml and removed the sentence, so the live inventory no longer shows
  // the guard biting. The pre-flip wording, held as a fixture, still has to be refused.
  const interim = {
    services: [{
      name: 'Amazon Web Services (Amazon Bedrock, US East)',
      data: 'Journal text you record or save.',
      purpose: 'Background journal analysis and embeddings are moving from AI Gateway to Amazon Bedrock; while that move is under way, either route may handle them.',
    }],
  };
  assert.equal(staleCutOverWording(cutOverDeployment(live), interim).length, 1,
    'the guard should bite on the interim wording once the worker routes to Bedrock');
});

test('the gateway key is unmounted, so the inventory carries no AI Gateway fallback', { skip: SKIP_WEB }, () => {
  // GOO-875 kept the key mounted for a two-week rollback and published the fallback; GOO-887
  // revoked it, unmounted it and removed that disclosure. Both halves are held together: a key
  // mounted again fails above, and a fallback sentence published again fails here.
  const live = read(new URL('../../worker/service.yaml', import.meta.url));
  assert.ok(routesWorkerToBedrock(live));
  assert.doesNotMatch(live, /- name: AI_GATEWAY_API_KEY\n/);
  const bedrock = inventory.services.find(({ name }) => /Amazon Bedrock/.test(name));
  assert.doesNotMatch(`${bedrock.data} ${bedrock.purpose}`, /fallback|AI Gateway/i,
    'the Bedrock entry still describes an AI Gateway fallback');
  assert.match(bedrock.purpose, /go to Amazon Bedrock directly/);
});

test('a simulated flip fails while the Bedrock entry names only the edge functions\' traffic', () => {
  // The guard has to bite: the pre-GOO-885 wording (edge-function traffic only) is refused.
  const flipped = simulateBedrockCutOver(read(new URL('../../worker/service.yaml', import.meta.url)));
  const narrow = {
    services: [{
      name: 'Amazon Web Services (Amazon Bedrock, US East)',
      data: 'Search phrases from the ChatGPT connector; part quotes used to suggest part names; recall questions you ask and the journal excerpts used to answer them.',
      purpose: 'Run AI models for search (Amazon Titan Text Embeddings), part-name suggestions and recall answers.',
    }],
  };
  assert.deepEqual(bedrockRouteDisclosureGaps(flipped, narrow), ['journal text', 'background journal analysis']);
  assert.deepEqual(bedrockRouteDisclosureGaps(flipped, { services: [] }), ['an Amazon Bedrock entry']);
  // A sentence that denies the transfer discloses nothing.
  const denied = {
    services: [{
      name: 'Amazon Web Services (Amazon Bedrock, US East)',
      data: 'Journal text is not used for background journal analysis or embeddings.',
      purpose: 'Run AI models.',
    }],
  };
  assert.deepEqual(bedrockRouteDisclosureGaps(flipped, denied), ['journal text', 'background journal analysis', 'embeddings']);
});

test('the Amazon Bedrock entry states the reviewed account controls and the models in use', { skip: SKIP_WEB }, () => {
  // GOO-885. Region, retention, logging and training are account facts (verified read-only
  // against the AWS account on 2026-10-01); the model list is held to the code here.
  const bedrock = inventory.services.find(({ name }) => /Amazon Bedrock/.test(name));
  const text = `${bedrock.data} ${bedrock.purpose}`;
  assert.match(text, /us-east-1/);
  assert.match(text, /data retention mode to none/);
  assert.match(text, /model invocation logging is off/i);
  assert.match(text, /does not use prompts or outputs to train models/);
  // GOO-885 review: analysis also sends context derived from the journal (rosters, summaries),
  // and embeddings use the raw transcript when cleaning did not run.
  assert.match(bedrock.data, /context derived from your journal/);
  assert.match(bedrock.data, /whole journal transcripts \(cleaned where available\)/);
  const config = read(new URL('../../worker/src/config.ts', import.meta.url));
  const models = {
    'deepseek.v3.2': 'DeepSeek V3.2',
    'qwen.qwen3-next-80b-a3b': 'Qwen3 Next',
    'zai.glm-5': 'GLM-5',
    'amazon.titan-embed-text-v2:0': 'Amazon Titan Text Embeddings V2',
  };
  const configured = [...config.matchAll(/^export const BEDROCK_\w+_MODEL = "([^"]+)";$/gm)].map((m) => m[1]);
  assert.deepEqual(configured.toSorted(), Object.keys(models).toSorted(),
    'the worker\'s Bedrock lineup changed; review the models the Amazon Bedrock entry names');
  for (const name of Object.values(models)) assert.ok(text.includes(name), `the Bedrock entry should name ${name}`);
});

test('the Expo entry says what a completion push actually carries', { skip: SKIP_WEB }, () => {
  // GOO-876. Every completion push is relayed through exp.host, and since GOO-866 its data
  // is the outcome alone. The inventory has to name the generic copy the worker sends, and
  // must not claim (or, after a regression, quietly omit) more than that: if push.ts starts
  // sending an entry reference again, this fails until the disclosure is reviewed.
  const push = read(new URL('../../worker/src/push.ts', import.meta.url));
  const expo = inventory.services.find(({ name }) => name === 'Expo');
  assert.ok(expo, 'Expo relays every completion push and must be listed as a recipient');

  // Every PUSH_COPY string, the security notice's included (GOO-920): a changed title or body
  // must be reviewed against the entry.
  const copy = [...push.matchAll(/^ {4}title: (['"])(.+?)\1,\n {4}body: (['"])(.+?)\3,$/gm)]
    .map((match) => ({ title: match[2], body: match[4] }));
  assert.equal(copy.length, 4, 'expected the completed, failed, notice and look-back title and body in PUSH_COPY');
  for (const { title, body } of copy) {
    assert.ok(expo.data.includes(`"${title}. ${body}"`),
      `the Expo entry should quote "${title}. ${body}"`);
  }
  assert.match(expo.data, /push token/);
  assert.match(expo.data, /installation identifier/);
  assert.match(expo.purpose, /app updates/);
  assert.match(expo.data, /no journal content or entry identifiers/);

  assert.match(push, /^export interface EntryPushData \{\n {2}outcome: PushOutcome;\n\}$/m,
    'the entry push data type widened; review the Expo disclosure before sending more');
  assert.match(push, /^export interface NoticePushData \{\n {2}kind: 'security_notice';\n\}$/m,
    'the security notice push data type widened; review the Expo disclosure before sending more');
  assert.match(expo.data, /security notice/);
  // GOO-603: the opt-in look-back push names no part either.
  assert.match(push, /^export interface LookBackPushData \{\n {2}kind: 'look_back';\n\}$/m,
    'the look-back push data type widened; review the Expo disclosure before sending more');
  assert.match(push, /^ {4}data: \{ kind: 'look_back' \},$/m,
    'buildLookBackMessages sends more than its kind; review the Expo disclosure');
  assert.match(expo.data, /look back/);
  assert.match(push, /^ {4}data: \{ outcome \},$/m,
    'buildMessages sends more than the outcome; review the Expo disclosure');
  assert.doesNotMatch(push, /^\s*entryId\s*[:,]/m,
    'an entry id reaches Expo again; review the Expo disclosure');
});
