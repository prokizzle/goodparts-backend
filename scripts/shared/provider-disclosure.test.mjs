import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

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
 * So this reconciles the disclosure against the code, which is what GOO-633 asked for. It
 * compares the provider SET, not the prose around it.
 *
 * The allowlist is written out in three places — the worker's gateway adapter and the two edge
 * functions that call the gateway synchronously — so the drift risk is between those three as
 * much as between code and copy. All three are checked.
 */

const GATEWAY = new URL('../worker/src/llm/gateway.ts', import.meta.url);
const EDGE_FUNCTIONS = [
  new URL('../supabase/functions/embed-query/handler.ts', import.meta.url),
  new URL('../supabase/functions/suggest-part-names/handler.ts', import.meta.url),
];
const PRIVACY_PAGE = new URL('../../apps/goodparts-web/src/app/(marketing)/privacy/page.tsx', import.meta.url);

/**
 * Providers on the allowlist that are deliberately NOT named in the policy, with the reason.
 *
 * `openai` is on the allowlist but cannot receive anything while `zeroDataRetention: true` is
 * set: it is absent from Vercel's ZDR table, so the gateway filters it out of routing. The
 * worker records the same conclusion from observed routing at gateway.ts ("openai is skipped as
 * `zdr_not_supported`"). Naming it as a recipient would over-disclose — the opposite error, but
 * still an inaccurate policy.
 *
 * If ZDR is ever relaxed, openai becomes a real recipient and must be named. That is why this
 * is an explicit exclusion with a reason rather than a silent filter.
 */
const NOT_DISCLOSED = new Map([
  ['openai', 'filtered out of routing by zeroDataRetention — not on Vercel\'s ZDR table'],
]);

/** How each provider slug appears in prose. The policy is written for people, not for grep. */
const PROSE_NAME = new Map([
  ['fireworks', 'Fireworks'],
  ['baseten', 'Baseten'],
  ['togetherai', 'Together AI'],
  ['azure', 'Azure'],
  ['deepinfra', 'DeepInfra'],
  ['digitalocean', 'DigitalOcean'],
]);

const read = (url) => readFileSync(url, 'utf8');

/**
 * The disclosure is the THIRD_PARTY_SERVICES array, not the whole file.
 *
 * Reading the file wholesale matched the header comment that explains which names USED to be
 * published, so the first version of this test failed on its own explanation. Scope it to the
 * literal a reader of the page actually sees.
 */
export function disclosedServices(policySource) {
  const match = policySource.match(/THIRD_PARTY_SERVICES[^=]*=\s*\[([^\]]*)\]/);
  assert.ok(match, 'could not find THIRD_PARTY_SERVICES in the privacy page');
  return match[1];
}

/** Pull a string-array literal out of a source file by the name it is bound to. */
export function providerList(source, binding) {
  // Matches both `export const gatewayAllowedProviders = [...]` and an inline `only: [...]`.
  const pattern = new RegExp(`${binding}\\s*[=:]\\s*\\[([^\\]]*)\\]`);
  const match = source.match(pattern);
  assert.ok(match, `could not find the provider list bound to \`${binding}\``);
  return match[1]
    .split(',')
    .map((entry) => entry.trim().replace(/^["']|["'],?$/g, '').trim())
    .filter((entry) => entry.length > 0 && !entry.startsWith('//'));
}

test('the worker and both edge functions agree on the provider allowlist', () => {
  const expected = providerList(read(GATEWAY), 'gatewayAllowedProviders');
  assert.ok(expected.length > 0, 'the allowlist should not be empty');
  for (const fn of EDGE_FUNCTIONS) {
    assert.deepEqual(
      providerList(read(fn), 'only'),
      expected,
      `${fn.pathname} inlines a provider allowlist that has drifted from gateway.ts`,
    );
  }
});

test('the privacy policy names every provider that can receive journal text', () => {
  const policy = disclosedServices(read(PRIVACY_PAGE));
  const allowed = providerList(read(GATEWAY), 'gatewayAllowedProviders');

  for (const slug of allowed) {
    if (NOT_DISCLOSED.has(slug)) continue;
    const prose = PROSE_NAME.get(slug);
    assert.ok(prose, `no prose name recorded for provider \`${slug}\` — add one and name it in the policy`);
    assert.ok(
      policy.includes(prose),
      `the privacy policy does not name \`${prose}\`, which can receive journal text`,
    );
  }
});

test('the policy does not name a provider that cannot receive anything', () => {
  const policy = disclosedServices(read(PRIVACY_PAGE));
  const allowed = new Set(providerList(read(GATEWAY), 'gatewayAllowedProviders'));

  // The specific names that were published while being wrong. Kept as a regression list: each
  // was in the policy and in no allowlist, which is how the drift went unnoticed.
  for (const [slug, prose] of [['openrouter', 'OpenRouter'], ['gemini', 'Google Gemini']]) {
    if (allowed.has(slug)) continue;
    assert.ok(
      !policy.includes(prose),
      `the privacy policy names \`${prose}\`, which is not on the gateway allowlist`,
    );
  }

  for (const [slug, reason] of NOT_DISCLOSED) {
    assert.ok(allowed.has(slug), `\`${slug}\` is listed as a documented exclusion but is no longer on the allowlist — drop the entry (${reason})`);
  }
});
