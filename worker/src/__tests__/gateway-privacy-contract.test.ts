import { EDGE_AUTH_HEADER, EDGE_AUTH_MAX_AGE_SECONDS, EDGE_SECRET_MIN_LENGTH } from "../llm-proxy/edge-auth.ts";
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Repo-wide contract for every LLM call site (GOO-415, broadened by GOO-426), and the guard that
 * keeps the Vercel AI Gateway route retired (GOO-887).
 *
 * Why a grep and not a unit test: the call path exists in several places across two
 * runtimes — a Node worker and Deno edge functions — with no shared module and no
 * shared test runner. Grepping source text is crude, and it is the only technique
 * that reaches all of them. For a property that must hold at EVERY call site, crude and
 * total beats careful and partial. Do not replace this with something narrower.
 *
 * The evidence for that choice is in the repo's own history: ZDR was the one invariant
 * with a test, and it is the one invariant that propagated to all three sites. The
 * three without a test — telemetry, truncation handling, retry — all drifted (GOO-425).
 *
 * Since GOO-873 the three synchronous edge functions call AWS Bedrock in us-east-1 directly,
 * held by the Bedrock edge contract below. Since GOO-872 the worker has a Bedrock adapter on its
 * shared engine (http-port.ts), and since GOO-887 that adapter is the worker's only route: the
 * gateway adapter, its key, base URL, ZDR/allowlist payload and model slugs are gone. This file
 * name is kept so the history of the gateway's privacy guarantees reads in one place; the
 * "gateway retired" block below is what now fails if any of it comes back.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");
const ROOTS = [join(REPO, "worker/src"), join(REPO, "supabase/functions")];

/** Production sources: tests (*.test.ts and __tests__/) are not shipped and are scanned by none of this. */
function sourceFiles(dir: string): string[] {
  let out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "__tests__" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out = out.concat(sourceFiles(path));
    else if (name.endsWith(".ts") && !name.includes(".test.")) out.push(path);
  }
  return out;
}

/** A call that reaches an OpenAI-compatible inference API — the two paths that carry user text. */
const LLM_CALL = /\/(chat\/completions|embeddings)\b/;
/** Chat sites additionally own the truncation invariant; embedding responses cannot truncate. */
const CHAT_CALL = /\/chat\/completions\b/;

/**
 * The request body of one call: the object literal passed to JSON.stringify in the fetch that
 * follows an endpoint mention. Asserted per body rather than per file, because a file can hold
 * more than one request (http-port.ts holds chat and the baseline embeddings), and a per-file
 * match is satisfied by one of the two.
 *
 * Brace matching is naive — a `{` or `}` inside a string literal in a request body
 * would break it. No body in this repo has one, and the floor assertion below fails
 * loudly if extraction ever stops finding bodies.
 */
function balancedObjectAt(source: string, openBrace: number): string | undefined {
  let depth = 0;
  for (let i = openBrace; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}" && --depth === 0) return source.slice(openBrace, i + 1);
  }
  return undefined;
}

/** How many endpoints a source references — the number of bodies to expect. */
function endpointCount(source: string): number {
  return source.match(new RegExp(LLM_CALL.source, "g"))?.length ?? 0;
}

function requestBodies(source: string): string[] {
  const out: string[] = [];
  const endpoints = new RegExp(LLM_CALL.source, "g");
  for (let m = endpoints.exec(source); m !== null; m = endpoints.exec(source)) {
    const stringify = source.indexOf("JSON.stringify(", m.index);
    if (stringify === -1) continue;
    const open = source.indexOf("{", stringify);
    if (open === -1) continue;
    const body = balancedObjectAt(source, open);
    if (body) out.push(body);
  }
  return out;
}

/**
 * The edge functions that call Bedrock (GOO-873), by the file that holds the model call.
 * Named, not discovered: each is a line in a diff. Every entry must pass the Bedrock edge
 * contract below, and its directory must hold the shared bedrock.ts copy.
 */
const BEDROCK_EDGE_SITES: Record<string, "chat" | "embed"> = {
  "supabase/functions/recall-answer/compose.ts": "chat",
  "supabase/functions/suggest-part-names/handler.ts": "chat",
  "supabase/functions/embed-query/handler.ts": "embed",
};

/**
 * The worker's LLM proxy (goodparts-2td): the edge sites' Bedrock calls arrive here and leave
 * signed with the instance role. It records no llm_calls row and retries nothing, by design: the
 * edge site behind each request does both, and its body is rebuilt from the edge's own fields.
 * Named here and held by the "LLM proxy" block below, not by the call-site invariants.
 */
const LLM_PROXY_SITE = "worker/src/llm-proxy/handler.ts";

const callSites = ROOTS.flatMap(sourceFiles)
  .map((path) => ({ path, source: readFileSync(path, "utf8") }))
  .filter(({ path }) => !(path.slice(REPO.length + 1) in BEDROCK_EDGE_SITES))
  .filter(({ path }) => path.slice(REPO.length + 1) !== LLM_PROXY_SITE)
  .filter(({ source }) => LLM_CALL.test(source))
  .map(({ path, source }) => ({
    relative: path.slice(REPO.length + 1),
    source,
    isChat: CHAT_CALL.test(source),
    bodies: requestBodies(source),
  }));

/** Every production source file under ROOTS, not just call sites (GOO-418). */
const allSources = ROOTS.flatMap(sourceFiles).map((path) => ({
  relative: path.slice(REPO.length + 1),
  source: readFileSync(path, "utf8"),
}));

/**
 * Worker bodies spread the adapter's privacy payload (GOO-418). Bedrock's is deliberately empty
 * (its guarantees are the host lock and the account's retention mode, checked in the adapter
 * table below), but the spread stays mandatory: an adapter added later inherits a body that
 * carries whatever payload it declares, rather than one that silently drops it.
 */
const PRIVACY_SPREAD = /\.\.\.\s*cfg\.privacyPayload\b/;

/**
 * The remaining three invariants, and the source evidence that a call site honours each.
 * These are module-level behaviours rather than payload fields, so they are asserted
 * per file.
 *
 * `retry` matches on the helper's NAME rather than on control flow, because control
 * flow is not greppable. A new call site that retries under a different name must be
 * added to the pattern — deliberately, so the choice is visible in a diff. Classifying
 * an error as transient is NOT retrying it.
 */
const INVARIANTS = {
  telemetry: {
    describe: "records an llm_calls row for the call",
    // Matches a CALL, not a mention: an earlier draft accepted the bare word `llm_calls`,
    // which a comment satisfied on its own. Every pattern here keys on a code construct.
    pattern: /recordLlmCall\(|from\(\s*['"`]llm_calls['"`]\s*\)/,
    appliesTo: () => true,
  },
  truncation: {
    describe: "inspects finish_reason rather than treating a truncated body as success",
    pattern: /finish_reason/,
    appliesTo: (site: { isChat: boolean }) => site.isChat,
  },
  retry: {
    describe: "retries transient failures rather than surfacing them on first attempt",
    pattern: /\bwithRetry\(|\bretryTransient\(/,
    appliesTo: () => true,
  },
} as const;

type InvariantName = keyof typeof INVARIANTS;

/**
 * Invariants a call site is known NOT to satisfy today (the GOO-425 drift, written down).
 *
 * Three rules:
 *   1. Do NOT add entries. A new call site gets no exemption and must comply.
 *   2. Each entry is asserted to still be accurate, so a stale exemption cannot outlive the
 *      gap it describes.
 *   3. An entry must name an invariant that actually applies to that site.
 */
// Empty since GOO-425.
const KNOWN_GAPS: Record<string, InvariantName[]> = {};

describe("LLM call-site contract", () => {
  it("finds the call sites at all", () => {
    // A hard floor against the whole suite passing vacuously because a directory moved.
    // The worker's engine is the one OpenAI-compatible caller outside the named edge sites.
    expect(callSites.map((c) => c.relative)).toEqual(["worker/src/llm/http-port.ts"]);
  });

  it("has no exemption for a call site that no longer exists", () => {
    const known = new Set(callSites.map((c) => c.relative));
    for (const site of Object.keys(KNOWN_GAPS)) {
      expect(known, `KNOWN_GAPS names ${site}, which is not a discovered call site`).toContain(site);
    }
  });

  it("has no exemption for an invariant that does not apply to that site", () => {
    for (const [relative, names] of Object.entries(KNOWN_GAPS)) {
      const site = callSites.find((c) => c.relative === relative);
      if (!site) continue; // reported by the test above
      for (const name of names) {
        expect(
          INVARIANTS[name].appliesTo(site),
          `KNOWN_GAPS exempts ${relative} from "${name}", which does not apply to it`,
        ).toBe(true);
      }
    }
  });

  it("extracts one request body per endpoint, at every call site", () => {
    for (const site of callSites) {
      expect(
        site.bodies.length,
        `${site.relative}: extracted ${site.bodies.length} request bodies for ` +
          `${endpointCount(site.source)} endpoint references`,
      ).toBe(endpointCount(site.source));
    }
  });

  it.each(callSites.flatMap((site) => site.bodies.map((body, i) => [site.relative, i, body])))(
    "%s request #%i spreads the adapter's privacy payload",
    (relative, _index, body) => {
      expect(body as string, `${relative as string} does not spread cfg.privacyPayload`).toMatch(PRIVACY_SPREAD);
    },
  );

  for (const [name, invariant] of Object.entries(INVARIANTS) as [
    InvariantName,
    (typeof INVARIANTS)[InvariantName],
  ][]) {
    const applicable = callSites.filter((site) => invariant.appliesTo(site));

    it.each(applicable.map((c) => c.relative))(`%s ${invariant.describe}`, (relative) => {
      const site = applicable.find((c) => c.relative === relative)!;
      const exempt = KNOWN_GAPS[relative]?.includes(name) ?? false;

      if (exempt) {
        expect(
          site.source,
          `${relative} now satisfies "${name}" — delete it from KNOWN_GAPS (GOO-425)`,
        ).not.toMatch(invariant.pattern);
        return;
      }

      expect(site.source).toMatch(invariant.pattern);
    });
  }

  /**
   * GOO-864: OpenRouter is gone. Not just call sites — every production source file under
   * worker/src and supabase/functions. Any mention at all is a regression (a comment included:
   * a stale one is how a rollback lever reads as live long after the cutover).
   */
  it.each(allSources.map((c) => c.relative))("%s does not reference OpenRouter", (relative) => {
    const file = allSources.find((c) => c.relative === relative)!;
    expect(file.source).not.toMatch(/openrouter/i);
    expect(file.source).not.toMatch(/OPENROUTER_/);
  });

  /**
   * Adapter totality (GOO-418): every AdapterConfig in worker/src/llm must carry a privacy
   * shape this suite knows. Discovery is by source scan, so an adapter added without updating
   * this table fails by existing.
   */
  const ADAPTER_PRIVACY: Record<string, RegExp[]> = {
    // GOO-872. Bedrock takes no privacy fields in the body, so its shape is the one-host lock:
    // the payload is bound to an empty object, every request is signed only for the us-east-1
    // runtime host, and the base URL is that host.
    "worker/src/llm/bedrock.ts": [
      /privacyPayload:\s*bedrockPrivacyPayload\b/,
      /export const bedrockPrivacyPayload: Record<string, never> = \{\};/,
      /export const BEDROCK_HOST = "bedrock-runtime\.us-east-1\.amazonaws\.com";/,
      /url\.protocol !== "https:" \|\| url\.host !== BEDROCK_HOST/,
      /signedHeaders: \(req\) => bedrockSignedHeaders\(req\)/,
      /baseUrl: \(\) => BEDROCK_OPENAI_BASE_URL/,
    ],
  };

  it("knows every adapter, and every adapter passes its privacy-shape checks", () => {
    const adapterDir = join(REPO, "worker/src/llm");
    const adapters = sourceFiles(adapterDir)
      .map((path) => ({ relative: path.slice(REPO.length + 1), source: readFileSync(path, "utf8") }))
      .filter(({ source }) => /AdapterConfig\s*=\s*{/.test(source));

    // Exactly one adapter since GOO-887: Bedrock. A second AdapterConfig is a second route and
    // needs a decision (005), a subprocessor disclosure and a privacy review, not just a privacy
    // shape added to the table above.
    expect(
      adapters.map((a) => a.relative),
      "the worker's only LLM adapter is Bedrock (GOO-887)",
    ).toEqual(["worker/src/llm/bedrock.ts"]);
    for (const { relative, source } of adapters) {
      const shapes = ADAPTER_PRIVACY[relative];
      expect(shapes, `${relative} declares an AdapterConfig this contract does not know — add its privacy shape`).toBeDefined();
      for (const shape of shapes!) {
        expect(source, `${relative} privacy payload lost ${shape}`).toMatch(shape);
      }
    }
  });
});

/**
 * GOO-887: the Vercel AI Gateway route is retired, everywhere a request could start from. The
 * worker's adapter, its key and base URL, the ZDR/allowlist payload and the LLM_PROVIDER value
 * are gone; the edge functions left it with GOO-873; the evals' gateway baseline went with the
 * worker's. A single env flip used to reach it (and through it providers we have no contract
 * with), so nothing that could reach it again may come back unreviewed: any mention of its host
 * or its key in shipped source or eval config fails here.
 */
describe("Vercel AI Gateway retired (GOO-887)", () => {
  const GATEWAY_HOST = /ai-gateway\.vercel\.sh/;
  const GATEWAY_SECRET = /AI_GATEWAY_/;
  const GATEWAY_SYMBOLS = /\bgateway(?:ZdrOptions|AllowedProviders|AdapterConfig|ReasoningOptions)\b|\bproviderOptions\b/;

  it("the gateway adapter module is gone", () => {
    expect(existsSync(join(REPO, "worker/src/llm/gateway.ts"))).toBe(false);
  });

  it("the scan reaches the worker, the edge functions and the engine", () => {
    const rel = allSources.map((s) => s.relative);
    expect(rel).toEqual(expect.arrayContaining(["worker/src/llm/http-port.ts", "worker/src/llm/factory.ts", "worker/src/config.ts"]));
    expect(rel.some((r) => r.startsWith("supabase/functions/"))).toBe(true);
  });

  it.each(allSources.map((c) => c.relative))("%s names no gateway host, key or payload", (relative) => {
    const { source } = allSources.find((c) => c.relative === relative)!;
    expect(source).not.toMatch(GATEWAY_HOST);
    expect(source).not.toMatch(GATEWAY_SECRET);
    expect(source).not.toMatch(GATEWAY_SYMBOLS);
  });

  it("the worker's Cloud Run service mounts no gateway key and pins Bedrock at 1024", () => {
    const service = readFileSync(join(REPO, "worker/service.yaml"), "utf8");
    expect(service).not.toMatch(GATEWAY_SECRET);
    expect(service).not.toMatch(GATEWAY_HOST);
    expect(service).toMatch(/- name: LLM_PROVIDER\n\s+value: "?bedrock"?\n/);
    expect(service).toMatch(/- name: EMBEDDING_DIMENSIONS\n\s+value: "1024"\n/);
  });

  it("no eval provider config calls the gateway", () => {
    const evalDir = join(REPO, "worker/evals");
    const configs: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name.startsWith(".")) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ya?ml|m?js|ts)$/.test(name)) configs.push(path);
      }
    };
    walk(evalDir);
    expect(configs.some((p) => p.endsWith("promptfooconfig.yaml"))).toBe(true);
    for (const path of configs) {
      const source = readFileSync(path, "utf8");
      expect(source, `${path.slice(REPO.length + 1)} calls the gateway`).not.toMatch(GATEWAY_HOST);
      expect(source, `${path.slice(REPO.length + 1)} reads the gateway key`).not.toMatch(GATEWAY_SECRET);
    }
  });

  it("the scan would catch the shapes it exists for", () => {
    expect('apiBaseUrl: https://ai-gateway.vercel.sh/v1').toMatch(GATEWAY_HOST);
    expect('required("AI_GATEWAY_API_KEY")').toMatch(GATEWAY_SECRET);
    expect("privacyPayload: gatewayZdrOptions,").toMatch(GATEWAY_SYMBOLS);
  });
});

/**
 * The Bedrock edge contract (GOO-873), agreed for the three synchronous edge functions.
 *
 * Bedrock carries no gateway routing options: the privacy property that replaces the
 * allowlist is WHERE the key and the text go — one host, us-east-1, asserted before any
 * request is built. That assertion lives in a per-function bedrock.ts (decision 010: no
 * shared module), so the copies are held byte-identical here, and the one copy's source
 * is checked for each half of the host check. Behaviour is tested in each function's own
 * Deno suite; this file is the part that reaches all three at once.
 */
/** The worker's Bedrock adapter (GOO-872): the one bedrock.ts outside supabase/functions. */
const WORKER_BEDROCK = "worker/src/llm/bedrock.ts";

describe("Bedrock edge contract", () => {
  const read = (relative: string) => readFileSync(join(REPO, relative), "utf8");
  const bedrockCopy = (site: string) => join(dirname(site), "bedrock.ts");
  const sites = Object.entries(BEDROCK_EDGE_SITES);
  const chatSites = sites.filter(([, kind]) => kind === "chat").map(([site]) => site);
  const embedSites = sites.filter(([, kind]) => kind === "embed").map(([site]) => site);

  /** The object literal JSON.stringify'd for the first request after `marker`. */
  function bodyAfter(source: string, marker: string): string | undefined {
    const at = source.indexOf(marker);
    if (at === -1) return undefined;
    const stringify = source.indexOf("JSON.stringify(", at);
    if (stringify === -1) return undefined;
    return balancedObjectAt(source, source.indexOf("{", stringify));
  }

  it("names three sites, one per function, each beside its own bedrock.ts", () => {
    expect(sites.length).toBe(3);
    for (const [site] of sites) {
      expect(existsSync(join(REPO, site)), `${site} is gone`).toBe(true);
      expect(existsSync(join(REPO, bedrockCopy(site))), `${bedrockCopy(site)} is missing`).toBe(true);
    }
  });

  it("keeps every bedrock.ts copy byte-identical", () => {
    const [first, ...rest] = sites.map(([site]) => bedrockCopy(site));
    for (const copy of rest) {
      expect(read(copy), `${copy} has drifted from ${first!}`).toBe(read(first!));
    }
  });

  it("knows every bedrock.ts and every file that reads the Bedrock key", () => {
    // Closed world, like KNOWN_GAPS: a fourth Bedrock caller, or a site reading the key
    // or base URL itself instead of through bedrock.ts, fails by existing. The worker's
    // adapter (GOO-872) is the one non-edge bedrock.ts, held by its own block below.
    const known = new Set([...sites.map(([site]) => bedrockCopy(site)), WORKER_BEDROCK]);
    for (const { relative, source } of allSources) {
      if (relative.endsWith("/bedrock.ts")) {
        expect(known, `${relative} is a Bedrock copy no site owns`).toContain(relative);
        continue;
      }
      expect(source, `${relative} reads the Bedrock key outside bedrock.ts`).not.toMatch(
        /['"`]BEDROCK_API_KEY['"`]/,
      );
      expect(source, `${relative} reads the Bedrock base URL outside bedrock.ts`).not.toMatch(
        /['"`]BEDROCK_BASE_URL['"`]/,
      );
      if (!relative.startsWith("supabase/functions/")) continue;
      if (relative in BEDROCK_EDGE_SITES) continue;
      expect(source, `${relative} calls Bedrock but is not a named site`).not.toMatch(
        /\/openai\/v1\/chat\/completions|\/model\/[^'"`]*\/invoke|bedrockEndpointFrom\(|invokeUrl\(/,
      );
    }
  });

  it("bedrock.ts sends the caller's token to the worker proxy only, and fails closed on anything else", () => {
    // goodparts-2td: no Bedrock key is held at the edge. The token is the caller's own Supabase
    // JWT, verified again by the proxy; the URL is pinned exactly, as the Bedrock host was.
    const source = read(bedrockCopy(sites[0]![0]));
    expect(source).toContain("export const WORKER_LLM_HOST = 'worker.goodparts.ai';");
    expect(source).toMatch(/export const WORKER_LLM_URL = `https:\/\/\$\{WORKER_LLM_HOST\}\/llm\/v1`;/);
    const assertion = source.slice(source.indexOf("export function assertWorkerLlmUrl"));
    for (const clause of [
      /new URL\(raw\)/,
      /url\.protocol === 'https:'/,
      /url\.hostname === WORKER_LLM_HOST/,
      /url\.username === ''/,
      /url\.password === ''/,
      /url\.port === ''/,
      /url\.search === ''/,
      /url\.hash === ''/,
      /url\.pathname === '\/llm\/v1' \|\| url\.pathname === '\/llm\/v1\/'/,
      /throw new BedrockConfigError/,
      // Requests are built from the canonical URL, never the raw env string.
      /return WORKER_LLM_URL;/,
    ]) {
      expect(assertion, `assertWorkerLlmUrl lost ${clause}`).toMatch(clause);
    }
    expect(source).toMatch(/baseUrl: assertWorkerLlmUrl\(env\('WORKER_LLM_URL'\) \?\? WORKER_LLM_URL\)/);
    expect(source).toMatch(/if \(!authorization \|\| !\/\^Bearer/);
    expect(source).toMatch(/return `\$\{endpoint\.baseUrl\}\/invoke\/\$\{encodeURIComponent\(model\)\}`;/);
    // No Bedrock key, no Bedrock host: both live in the worker now.
    expect(source).not.toMatch(/BEDROCK_API_KEY|BEDROCK_BASE_URL|amazonaws\.com/);
    // The edge's own authorization (review of #1207): the worker's header, message and key rules.
    expect(source).toContain(`export const EDGE_AUTH_HEADER = '${EDGE_AUTH_HEADER}';`);
    expect(source).toMatch(/env\('LLM_PROXY_EDGE_SECRET'\)/);
    expect(source).toContain(`const EDGE_SECRET_MIN_LENGTH = ${EDGE_SECRET_MIN_LENGTH};`);
    expect(source).toContain("{ name: 'HMAC', hash: 'SHA-256' }");
    expect(source).toContain("crypto.subtle.digest('SHA-256', encoder.encode(body))");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the edge's own source text, matched literally
    expect(source).toContain("encoder.encode(`v1.${sub}.${model}.${digest}.${expiry}`)");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the edge's own source text, matched literally
    expect(source).toContain("[EDGE_AUTH_HEADER]: `v1.${expiry}.${signature}`");
    const ttl = Number(/export const EDGE_AUTH_TTL_SECONDS = (\d+);/.exec(source)?.[1]);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThan(EDGE_AUTH_MAX_AGE_SECONDS);
    for (const type of [
      "ThrottlingException",
      "ServiceUnavailableException",
      "ModelNotReadyException",
      "InternalServerException",
      "ModelTimeoutException",
      "ModelErrorException",
      "ValidationException",
      "AccessDeniedException",
      "ResourceNotFoundException",
    ]) {
      expect(source, `bedrock.ts no longer classifies ${type}`).toContain(`'${type}'`);
    }
    expect(source).toMatch(/res\.headers\.get\('x-amzn-errortype'\)/);
    expect(source).toMatch(/return status === 429 \|\| status >= 500;/);
  });

  it.each(sites.map(([site]) => site))("%s leaves nothing of the gateway behind", (site) => {
    const source = read(site);
    expect(source).not.toMatch(/AI_GATEWAY_/);
    expect(source).not.toMatch(/ai-gateway\.vercel\.sh/);
    expect(source).not.toMatch(/providerOptions/);
    expect(source).not.toMatch(/servingProvider/);
    expect(source).not.toMatch(/\bMODEL_(ANALYZE|EMBEDDING|CLEANUP)\b/);
  });

  it.each(sites.map(([site]) => site))(
    "%s resolves its endpoint through bedrock.ts and classifies failures with it",
    (site) => {
      const source = read(site);
      expect(source).toMatch(/from '\.\/bedrock\.ts'/);
      expect(source).toMatch(/\bbedrockEndpointFrom\(/);
      expect(source).toMatch(/\bbedrockFailure\(/);
    },
  );

  it.each(sites.map(([site]) => site))(
    "%s records an llm_calls row as provider bedrock with no cost, and retries",
    (site) => {
      const source = read(site);
      expect(source).toMatch(INVARIANTS.telemetry.pattern);
      expect(source).toMatch(/provider: 'bedrock',/);
      expect(source).toMatch(/cost_usd: null,/);
      expect(source).toMatch(INVARIANTS.retry.pattern);
    },
  );

  it.each(chatSites)(
    "%s posts the agreed chat body to the OpenAI-compatible path, and handles truncation",
    (site) => {
      const source = read(site);
      expect(source).toMatch(/invokeUrl\(cfg, (cfg\.)?model\)/);
      // The caller's token and this edge's signature over exactly the body sent (review of #1207).
      expect(source).toMatch(/const auth = await proxyAuthHeaders\(cfg, (cfg\.)?model, body\);/);
      expect(source).toMatch(/headers: \{ \.\.\.auth, 'Content-Type': 'application\/json' \},/);
      expect(source).not.toMatch(/Authorization: (cfg\.)?authorization,/);
      expect(source).toContain("export const BEDROCK_CHAT_MODEL = 'deepseek.v3.2';");
      expect(source).toMatch(/env\('BEDROCK_CHAT_MODEL'\) \?\? BEDROCK_CHAT_MODEL/);
      expect(source).toMatch(INVARIANTS.truncation.pattern);

      const body = bodyAfter(source, "const body = JSON.stringify(");
      expect(body, `${site}: no request body found`).toBeDefined();
      const keys = [...body!.matchAll(/^\s{4}(\w+)[:,]/gm)].map((m) => m[1]);
      expect(keys, `${site}: the chat body carries more than the agreed fields`).toEqual([
        "model",
        "messages",
        "temperature",
        "max_tokens",
      ]);
      // Code only: the comments above the body explain why these fields are absent.
      const code = body!.replace(/\/\/.*$/gm, "");
      expect(code).not.toMatch(/\breasoning\b|response_format|providerOptions/);
    },
  );

  it.each(embedSites)("%s invokes Titan V2 at a pinned 1024 dimensions", (site) => {
    const source = read(site);
    expect(source).toContain("export const BEDROCK_EMBED_MODEL = 'amazon.titan-embed-text-v2:0';");
    expect(source).toContain("export const EMBED_DIMENSIONS = 1024;");
    // Constants, not settings: nothing in the file reads a model or width from env.
    expect(source).not.toMatch(/env(\.get)?\(\s*['"`](MODEL_|BEDROCK_EMBED|EMBED_)/);
    expect(source).toMatch(/invokeUrl\(endpoint, BEDROCK_EMBED_MODEL\)/);
    // The caller's token and this edge's signature over exactly the body sent (review of #1207).
    expect(source).toMatch(/\.\.\.\(await proxyAuthHeaders\(endpoint, BEDROCK_EMBED_MODEL, body\)\),/);
    expect(source).not.toMatch(/Authorization: endpoint\.authorization,/);
    expect(source).toMatch(/value\.length === EMBED_DIMENSIONS && value\.every\(Number\.isFinite\)/);
    const body = bodyAfter(source, "const body = JSON.stringify(");
    expect(body).toBe("{ inputText: query, dimensions: EMBED_DIMENSIONS, normalize: true }");
  });
});

/**
 * The worker's Bedrock adapter against the edge copies (GOO-872). Two runtimes, no shared
 * module, so the values that must agree (host, lineup, Titan width, error classes) are read
 * out of the edge sources and compared with what the worker exports. If one side moves, the
 * other has to move in the same diff.
 */
describe("Worker Bedrock adapter matches the edge", () => {
  const read = (relative: string) => readFileSync(join(REPO, relative), "utf8");
  const edgeCopies = Object.keys(BEDROCK_EDGE_SITES).map((site) => join(dirname(site), "bedrock.ts"));
  const chatSites = Object.entries(BEDROCK_EDGE_SITES).filter(([, k]) => k === "chat").map(([s]) => s);
  const embedSites = Object.entries(BEDROCK_EDGE_SITES).filter(([, k]) => k === "embed").map(([s]) => s);

  /** `export const NAME = 'value';` or `= 1024;` from an edge source. */
  function edgeConst(source: string, name: string): string | undefined {
    return new RegExp(`export const ${name} = '?([^';]+)'?;`).exec(source)?.[1];
  }

  /** The members of `const NAME = new Set([...])` in an edge bedrock.ts. */
  function edgeSet(source: string, name: string): string[] {
    const m = new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`).exec(source);
    expect(m, `edge bedrock.ts lost ${name}`).not.toBeNull();
    return [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!).sort();
  }

  it("every edge bedrock.ts names the worker's proxy, and the worker signs for the one Bedrock host", async () => {
    const { BEDROCK_HOST } = await import("../llm/bedrock.ts");
    expect(BEDROCK_HOST).toBe("bedrock-runtime.us-east-1.amazonaws.com");
    for (const copy of edgeCopies) {
      expect(edgeConst(read(copy), "WORKER_LLM_HOST"), copy).toBe("worker.goodparts.ai");
    }
  });

  it("the proxy allows exactly the edge sites' models", async () => {
    const { PROXY_MODELS } = await import("../llm-proxy/limits.ts");
    const models = new Set<string>();
    for (const site of chatSites) models.add(edgeConst(read(site), "BEDROCK_CHAT_MODEL")!);
    for (const site of embedSites) models.add(edgeConst(read(site), "BEDROCK_EMBED_MODEL")!);
    expect(Object.keys(PROXY_MODELS).sort()).toEqual([...models].sort());
  });

  it("every edge chat site uses the worker's BEDROCK_CHAT_MODEL", async () => {
    const { BEDROCK_CHAT_MODEL } = await import("../config.ts");
    expect(chatSites.length).toBeGreaterThan(0);
    for (const site of chatSites) {
      expect(edgeConst(read(site), "BEDROCK_CHAT_MODEL"), site).toBe(BEDROCK_CHAT_MODEL);
    }
  });

  it("the edge embed site uses the worker's BEDROCK_EMBED_MODEL and EMBED_DIMENSIONS", async () => {
    const { BEDROCK_EMBED_MODEL, EMBED_DIMENSIONS } = await import("../config.ts");
    expect(embedSites.length).toBeGreaterThan(0);
    for (const site of embedSites) {
      const source = read(site);
      expect(edgeConst(source, "BEDROCK_EMBED_MODEL"), site).toBe(BEDROCK_EMBED_MODEL);
      expect(Number(edgeConst(source, "EMBED_DIMENSIONS")), site).toBe(EMBED_DIMENSIONS);
    }
  });

  it("the worker and every edge copy classify the same Bedrock error types", async () => {
    const { BEDROCK_TRANSIENT_TYPES, BEDROCK_PERMANENT_TYPES } = await import("../llm/bedrock.ts");
    expect([...BEDROCK_TRANSIENT_TYPES]).toEqual(
      expect.arrayContaining(["ModelTimeoutException", "ModelErrorException"]),
    );
    for (const copy of edgeCopies) {
      const source = read(copy);
      expect(edgeSet(source, "TRANSIENT_TYPES"), `${copy} transient types`).toEqual(
        [...BEDROCK_TRANSIENT_TYPES].sort(),
      );
      expect(edgeSet(source, "PERMANENT_TYPES"), `${copy} permanent types`).toEqual(
        [...BEDROCK_PERMANENT_TYPES].sort(),
      );
    }
  });

  it("the worker adapter reads no Bedrock key: production SigV4 uses the native instance role", () => {
    const sources = ["worker/src/llm/bedrock.ts", "worker/src/llm/aws-credentials.ts", "worker/src/config.ts"].map(read);
    for (const source of sources) {
      expect(source).not.toMatch(/['"`]BEDROCK_API_KEY['"`]|AWS_BEARER_TOKEN_BEDROCK/);
    }
    // On AWS in production, environment keys never replace the native instance role.
    const creds = read("worker/src/llm/aws-credentials.ts");
    expect(creds).toMatch(/return env\.NODE_ENV === "production" \? instanceRoleSource\(\) : localSource\(env\);/);
    expect(creds).not.toMatch(/AssumeRoleWithWebIdentity|metadata\.google\.internal/);
  });
});

/**
 * The LLM proxy (goodparts-2td). It is the edge sites' only way to Bedrock now, so the property
 * that held at the edge has to hold here: one host, signed with the instance role, a body rebuilt
 * from the fields the edges send, and nothing of the content in a log or a row.
 */
describe("LLM proxy", () => {
  const read = (relative: string) => readFileSync(join(REPO, relative), "utf8");
  const handler = read(LLM_PROXY_SITE);
  const http = read("worker/src/llm-proxy/http.ts");
  /** Code only: the module comments name the key the proxy replaces. */
  const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

  it("signs only through bedrockSignedHeaders, which refuses any host but Bedrock's", () => {
    expect(http).toMatch(/bedrockSignedHeaders\(\{ url: req\.url, body: req\.body \}\)/);
    expect(handler).toMatch(/`\$\{BEDROCK_ORIGIN\}\/model\/\$\{encodeURIComponent\(modelId\)\}\/invoke`/);
    expect(handler).toMatch(/`\$\{BEDROCK_OPENAI_BASE_URL\}\/chat\/completions`/);
    expect(code(handler) + code(http)).not.toMatch(/BEDROCK_API_KEY|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY/);
  });

  it("rebuilds the chat body from the agreed fields only", () => {
    expect(handler).toContain('const CHAT_FIELDS = new Set(["model", "messages", "temperature", "max_tokens"]);');
    expect(handler).toContain('const EMBED_FIELDS = new Set(["inputText", "dimensions", "normalize"]);');
  });

  it("writes no llm_calls row and logs no content", () => {
    expect(code(handler) + code(http)).not.toMatch(INVARIANTS.telemetry.pattern);
    expect(code(handler)).not.toMatch(/console\./);
    expect(http).toMatch(/console\.log\(JSON\.stringify\(\{ severity: [^}]+, message: "llm proxy call", \.\.\.fields \}\)\)/);
  });
});
