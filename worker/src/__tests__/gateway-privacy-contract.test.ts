import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Repo-wide contract for every AI Gateway call site (GOO-415, broadened by GOO-426).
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
 * This file now asserts all four so the next one cannot drift silently.
 *
 * Since GOO-873 the three synchronous edge functions call AWS Bedrock in us-east-1
 * directly, not the gateway. They leave the gateway scope by name (BEDROCK_EDGE_SITES)
 * and are held instead to the Bedrock edge contract at the end of this file; the
 * worker is still the gateway's only caller.
 *
 * Since GOO-872 the worker has a second adapter, also Bedrock in us-east-1. It shares the
 * worker's engine (http-port.ts), so it is held by the adapter table below rather than as a
 * call site, and the "Worker Bedrock adapter" block at the end holds it equal to the edge.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../../..");
const ROOTS = [join(REPO, "worker/src"), join(REPO, "supabase/functions")];

function sourceFiles(dir: string): string[] {
  let out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out = out.concat(sourceFiles(path));
    else if (name.endsWith(".ts") && !name.includes(".test.")) out.push(path);
  }
  return out;
}

/** A call that reaches the OpenAI-compatible inference API — the two paths that carry user text. */
const GATEWAY_CALL = /\/(chat\/completions|embeddings)\b/;
/** Chat sites additionally own the truncation invariant; embedding responses cannot truncate. */
const CHAT_CALL = /\/chat\/completions\b/;
/** Name of the shared options helper that carries ZDR into a request body by spread. */
const ZDR_HELPER = "gatewayZdrOptions";

/**
 * The request body of one gateway call: the object literal passed to JSON.stringify
 * in the fetch that follows an endpoint mention.
 *
 * ZDR is asserted against these rather than against whole files, because a file can
 * hold more than one request — worker/src/llm.ts holds two, chat and embeddings. A
 * per-file match is satisfied by `gatewayZdrOptions` merely being DEFINED, or by one
 * of two requests spreading it, so deleting the spread from a single call leaves the
 * suite green while that call ships without ZDR. Per-body is the only granularity at
 * which "every request carries ZDR" is actually the thing being checked.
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

/** How many gateway endpoints a source references — the number of bodies to expect. */
function endpointCount(source: string): number {
  return source.match(new RegExp(GATEWAY_CALL.source, "g"))?.length ?? 0;
}

function requestBodies(source: string): string[] {
  const out: string[] = [];
  const endpoints = new RegExp(GATEWAY_CALL.source, "g");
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

/** The object literal a shared ZDR options helper is declared as, if this source declares one. */
function zdrHelperDeclaration(source: string): string | undefined {
  const decl = new RegExp(`\\b${ZDR_HELPER}\\s*(?::[^=]*)?=`).exec(source);
  if (!decl) return undefined;
  const open = source.indexOf("{", decl.index);
  return open === -1 ? undefined : balancedObjectAt(source, open);
}

/**
 * The edge functions that call Bedrock instead of the gateway (GOO-873), by the file that
 * holds the model call. Named, not discovered: leaving the gateway's ZDR and allowlist
 * checks is a reviewed decision, so each exit is a line in a diff. Every entry must pass
 * the Bedrock edge contract below, and its directory must hold the shared bedrock.ts copy.
 */
const BEDROCK_EDGE_SITES: Record<string, "chat" | "embed"> = {
  "supabase/functions/recall-answer/compose.ts": "chat",
  "supabase/functions/suggest-part-names/handler.ts": "chat",
  "supabase/functions/embed-query/handler.ts": "embed",
};

const callSites = ROOTS.flatMap(sourceFiles)
  .map((path) => ({ path, source: readFileSync(path, "utf8") }))
  .filter(({ path }) => !(path.slice(REPO.length + 1) in BEDROCK_EDGE_SITES))
  .filter(({ source }) => GATEWAY_CALL.test(source))
  .map(({ path, source }) => ({
    relative: path.slice(REPO.length + 1),
    source,
    isChat: CHAT_CALL.test(source),
    bodies: requestBodies(source),
  }));

/**
 * Every source file under ROOTS, not just call sites (GOO-418). Before the LlmPort
 * extraction, the worker's ZDR helper and its one call site lived in the same file, so
 * scoping the declaration search to `callSites` happened to see both. That stopped being
 * true once the engine moved to `http-port.ts` (a call site with no declaration) and the
 * declaration stayed in `gateway.ts` (a declaration with no call of its own — it hands
 * the payload to the engine via AdapterConfig). A search still scoped to `callSites`
 * would find zero declarations and pass vacuously; this is what the two declaration
 * checks below actually scan.
 */
const allSources = ROOTS.flatMap(sourceFiles).map((path) => ({
  relative: path.slice(REPO.length + 1),
  source: readFileSync(path, "utf8"),
}));

/**
 * ZDR takes two assertions, because it can be broken in two independent places.
 *
 * A body either writes the option inline (both edge functions) or spreads the active
 * adapter's privacy payload (the worker's two requests, via `cfg.privacyPayload` —
 * GOO-418 put the engine behind an AdapterConfig, so a worker body no longer names the
 * gateway helper directly; it spreads whatever payload the selected adapter carries).
 * Checking application alone is not enough: gutting the helper's declaration, or
 * unbinding the adapter's `privacyPayload` from it, drops ZDR from every request that
 * spreads it while each body still shows a spread. So the helper's declaration AND its
 * binding into the adapter are verified separately (below), and a body that relies on
 * the spread is only satisfied if that whole chain holds.
 */
const ZDR_INLINE = /zeroDataRetention:\s*true/;
/**
 * GOO-653. Implied by ZDR on the gateway, but asserted wherever ZDR is, so that the three
 * hand-written copies cannot drift apart on it the way the asymmetry with the retired
 * OpenRouter adapter once read as a missing guarantee.
 */
const TRAINING_INLINE = /disallowPromptTraining:\s*true/;
/** Worker bodies spread the active adapter's privacy payload, not the helper by name (GOO-418). */
const PRIVACY_SPREAD = /\.\.\.\s*cfg\.privacyPayload\b/;

/**
 * The remaining three invariants, and the source evidence that a call site honours each.
 * These are module-level behaviours rather than payload fields, so they are asserted
 * per file; ZDR is handled per request body above.
 *
 * `retry` matches on the helper's NAME rather than on control flow, because control
 * flow is not greppable. A new call site that retries under a different name must be
 * added to the pattern — deliberately, so the choice is visible in a diff. Classifying
 * an error as transient is NOT retrying it: both edge functions raise a transient error
 * and then surface it on the first attempt, which is exactly the gap GOO-425 records.
 */
const INVARIANTS = {
  telemetry: {
    describe: "records an llm_calls row for the call",
    // Matches a CALL, not a mention. An earlier draft accepted the bare word
    // `llm_calls`, which the explanatory comment above the recordLlmCall call in
    // llm/http-port.ts satisfied on its own — so deleting the actual call left
    // the suite green.
    // Every pattern here must key on a code construct for that reason.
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
 * Invariants a call site is known NOT to satisfy today.
 *
 * These are the GOO-425 drift, written down instead of left implicit. The guard is
 * broadened first and the call sites are fixed second, deliberately: widening the
 * guard while three implementations still exist is what makes it safe to later reduce
 * them to one.
 *
 * ZDR is deliberately not exemptible — it is the one invariant that never drifted, and
 * the one carrying the privacy claim. There is no mechanism here to excuse a call site
 * from it.
 *
 * Three rules:
 *   1. Do NOT add entries. A new call site gets no exemption and must comply.
 *   2. Each entry is asserted to still be accurate — when GOO-425 lands a fix, the
 *      exemption becomes false and this suite fails until the line is deleted. A stale
 *      exemption cannot outlive the gap it describes.
 *   3. An entry must name an invariant that actually applies to that site. Otherwise it
 *      is filtered out before any assertion runs, and rule 2 would never fire for it.
 */
// Empty since GOO-425. Every gap this recorded is closed, and the suite failed at each
// step until the corresponding line was deleted — the mechanism worked exactly as
// designed, with no judgement required about whether a fix had really landed.
const KNOWN_GAPS: Record<string, InvariantName[]> = {};

describe("AI Gateway privacy contract", () => {
  it("finds the call sites at all", () => {
    // A hard floor against the whole suite passing vacuously because a directory
    // moved. GOO-873 moved the three edge functions to Bedrock, which left the
    // worker's engine as the one gateway caller — named here, so moving or deleting
    // it is a guard-rewriting change rather than a refactor that happens to stay green.
    expect(callSites.map((c) => c.relative)).toContain("worker/src/llm/http-port.ts");
  });

  it("has no exemption for a call site that no longer exists", () => {
    const known = new Set(callSites.map((c) => c.relative));
    for (const site of Object.keys(KNOWN_GAPS)) {
      expect(known, `KNOWN_GAPS names ${site}, which is not a discovered call site`).toContain(
        site,
      );
    }
  });

  it("has no exemption for an invariant that does not apply to that site", () => {
    // Without this, an exemption naming a non-applicable invariant — say `truncation`
    // on an embeddings-only site — is filtered out before the inverted assertion runs,
    // so it survives untested and the "stale exemptions cannot persist" guarantee has a
    // hole in exactly the shape this file exists to close.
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
    // Counted rather than merely non-zero. worker/src/llm.ts issues two requests, so
    // "at least one body" would let extraction find the chat body, miss the embeddings
    // body, and leave that request asserted by nothing — the same one-guarded-one-
    // unguarded shape that motivated per-body ZDR in the first place.
    for (const site of callSites) {
      expect(
        site.bodies.length,
        `${site.relative}: extracted ${site.bodies.length} request bodies for ` +
          `${endpointCount(site.source)} endpoint references`,
      ).toBe(endpointCount(site.source));
    }
  });

  it(`the shared ${ZDR_HELPER} helper sets zeroDataRetention and disallowPromptTraining`, () => {
    // Asserted against the declaration's own object literal, so gutting the helper
    // fails here even though every request body still shows a spread of it. Scanned
    // across allSources (not callSites) — see the comment on allSources for why.
    const declarations = allSources
      .map((site) => ({ relative: site.relative, declared: zdrHelperDeclaration(site.source) }))
      .filter((d): d is { relative: string; declared: string } => d.declared !== undefined);

    expect(declarations.length, `no source declares ${ZDR_HELPER}`).toBeGreaterThan(0);
    for (const { relative, declared } of declarations) {
      expect(declared, `${relative} declares ${ZDR_HELPER} without ZDR`).toMatch(ZDR_INLINE);
      expect(declared, `${relative} declares ${ZDR_HELPER} without disallowPromptTraining`).toMatch(
        TRAINING_INLINE,
      );
      expect(declared, `${relative} declares ${ZDR_HELPER} without providerOptions.gateway`).toMatch(
        /providerOptions[\s\S]*gateway/,
      );
    }
  });

  /**
   * Adapter totality, ZDR half (GOO-418): PRIVACY_SPREAD alone only proves a worker body
   * spreads SOMETHING named `cfg.privacyPayload` — that field is opaque at the engine
   * level by design, so it can't by itself prove the spread carries ZDR. This closes the
   * gap by reading the gateway adapter's own source and checking the binding directly:
   * `privacyPayload` is wired to `gatewayZdrOptions`, and that declaration (verified
   * above) actually has the ZDR and allowlist shape.
   */
  it("gatewayAdapterConfig's privacyPayload is bound to the verified gatewayZdrOptions helper", () => {
    const gatewaySource = readFileSync(join(REPO, "worker/src/llm/gateway.ts"), "utf8");
    expect(
      gatewaySource,
      "gatewayAdapterConfig.privacyPayload is not bound to gatewayZdrOptions",
    ).toMatch(/privacyPayload:\s*gatewayZdrOptions\b/);

    const declared = zdrHelperDeclaration(gatewaySource);
    expect(declared, `worker/src/llm/gateway.ts does not declare ${ZDR_HELPER}`).toBeDefined();
    expect(declared, `worker/src/llm/gateway.ts's ${ZDR_HELPER} lost zeroDataRetention`).toMatch(
      ZDR_INLINE,
    );
    expect(
      declared,
      `worker/src/llm/gateway.ts's ${ZDR_HELPER} lost the provider allowlist`,
    ).toMatch(/only:\s*gatewayAllowedProviders\b/);
    expect(
      declared,
      `worker/src/llm/gateway.ts's ${ZDR_HELPER} lost disallowPromptTraining`,
    ).toMatch(TRAINING_INLINE);
  });

  it.each(callSites.flatMap((site) => site.bodies.map((body, i) => [site.relative, i, body])))(
    "%s request #%i applies zeroDataRetention",
    (relative, _index, body) => {
      const source = body as string;
      if (ZDR_INLINE.test(source)) return;
      // Relying on the spread is only acceptable because the tests above prove the
      // gateway adapter's privacyPayload is bound to a helper that actually carries ZDR.
      expect(
        source,
        `${relative as string} neither writes zeroDataRetention inline nor spreads cfg.privacyPayload`,
      ).toMatch(PRIVACY_SPREAD);
    },
  );

  it.each(callSites.flatMap((site) => site.bodies.map((body, i) => [site.relative, i, body])))(
    "%s request #%i applies disallowPromptTraining",
    (relative, _index, body) => {
      const source = body as string;
      if (TRAINING_INLINE.test(source)) return;
      // Same rule as ZDR: a spread is enough only because the helper it spreads is
      // verified above to carry the field.
      expect(
        source,
        `${relative as string} neither writes disallowPromptTraining inline nor spreads cfg.privacyPayload`,
      ).toMatch(PRIVACY_SPREAD);
    },
  );

  /**
   * Residency (GOO-390): ZDR is a retention constraint, not a residency one — the
   * gateway's ZDR pool still contained Alibaba, and the router preferred it for
   * flash. Every request must therefore also restrict providers via `only`.
   *
   * A Deno edge function that calls the gateway cannot import the worker's constant,
   * so its inline copy is hand-maintained — exactly the drift class GOO-432 closed for
   * the analyze prompt, and closed here the same way: each inline list is asserted
   * ELEMENT-EQUAL to the canonical `gatewayAllowedProviders`, not merely present. None
   * does since GOO-873; the check stays for the next one.
   */
  it(`the shared ${ZDR_HELPER} helper restricts providers to gatewayAllowedProviders`, () => {
    // Scanned across allSources (not callSites) — see the comment on allSources for why.
    const declarations = allSources
      .map((site) => ({ relative: site.relative, declared: zdrHelperDeclaration(site.source) }))
      .filter((d): d is { relative: string; declared: string } => d.declared !== undefined);
    expect(declarations.length, `no source declares ${ZDR_HELPER}`).toBeGreaterThan(0);
    for (const { relative, declared } of declarations) {
      expect(declared, `${relative} declares ${ZDR_HELPER} without an only: allowlist`).toMatch(
        /only:\s*gatewayAllowedProviders\b/,
      );
    }
  });

  it.each(callSites.flatMap((site) => site.bodies.map((body, i) => [site.relative, i, body])))(
    "%s request #%i restricts providers to the canonical allowlist",
    async (relative, _index, body) => {
      const source = body as string;
      // Import target is unchanged (../llm.ts), deliberately: the facade still re-exports
      // gatewayAllowedProviders (GOO-418), so this keeps testing what a real consumer
      // sees rather than reaching past the facade into ../llm/gateway.ts directly.
      const { gatewayAllowedProviders } = await import("../llm.ts");
      if (PRIVACY_SPREAD.test(source)) return; // helper verified above to carry only:
      const inline = /only:\s*\[([^\]]*)\]/.exec(source);
      expect(
        inline,
        `${relative as string} neither writes an only: allowlist inline nor spreads ${ZDR_HELPER}`,
      ).not.toBeNull();
      const listed = [...(inline as RegExpExecArray)[1]!.matchAll(/['"`]([^'"`]+)['"`]/g)].map(
        (m) => m[1],
      );
      expect(
        listed,
        `${relative as string} inline allowlist has drifted from gatewayAllowedProviders`,
      ).toEqual([...gatewayAllowedProviders]);

      // The routing preference travels with the allowlist (2026-08-14 incident:
      // suggest-part-names shipped without `order` and would have kept routing
      // to reasoning-ignoring providers after the worker was fixed).
      const { gatewayZdrOptions } = await import("../llm/gateway.ts");
      const orderInline = /order:\s*\[([^\]]*)\]/.exec(source);
      expect(
        orderInline,
        `${relative as string} writes an only: allowlist without an order: preference`,
      ).not.toBeNull();
      const orderListed = [
        ...(orderInline as RegExpExecArray)[1]!.matchAll(/['"`]([^'"`]+)['"`]/g),
      ].map((m) => m[1]);
      expect(
        orderListed,
        `${relative as string} inline order has drifted from gatewayZdrOptions`,
      ).toEqual([...gatewayZdrOptions.providerOptions.gateway.order]);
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
        // Inverted on purpose: the exemption is the assertion. If this starts matching,
        // the gap is closed and the KNOWN_GAPS entry must be deleted.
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
   * GOO-864: the gateway is the only route. Not just call sites — every production
   * source file under worker/src and supabase/functions. The OpenRouter adapter, its
   * key and base URL, the LLM_PROVIDER switch and its response-metadata parsing are
   * all gone, so any mention at all is a regression (a comment included: a stale one
   * is how the rollback lever read as live long after the cutover).
   */
  it.each(allSources.map((c) => c.relative))("%s does not reference OpenRouter", (relative) => {
    const file = allSources.find((c) => c.relative === relative)!;
    expect(file.source).not.toMatch(/openrouter/i);
    expect(file.source).not.toMatch(/OPENROUTER_/);
  });

  /**
   * Adapter totality (GOO-418): every AdapterConfig in worker/src/llm must carry
   * a privacy payload whose SHAPE this suite knows. Discovery is by source scan
   * so an adapter added without updating this table fails by existing — the
   * same closed-world trick as KNOWN_GAPS, pointed at adapters.
   */
  const ADAPTER_PRIVACY: Record<string, RegExp[]> = {
    "worker/src/llm/gateway.ts": [
      /zeroDataRetention:\s*true/,
      /disallowPromptTraining:\s*true/,
      /only:\s*gatewayAllowedProviders\b/,
    ],
    // GOO-872. Bedrock takes no privacy fields in the body (the gateway's would be rejected),
    // so its shape is the one-host lock instead: the payload is bound to an empty object, every
    // request is signed only for the us-east-1 runtime host, and the base URL is that host.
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

    // Exactly two adapters since GOO-872 (one since GOO-864): the gateway and Bedrock. A
    // third AdapterConfig is a third route and needs a decision (005) and a disclosure
    // review, not just a privacy shape added to the table above.
    expect(
      adapters.map((a) => a.relative).sort(),
      "the worker's LLM adapters are exactly the gateway and Bedrock (GOO-864, GOO-872)",
    ).toEqual(["worker/src/llm/bedrock.ts", "worker/src/llm/gateway.ts"]);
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
  const BEDROCK_HOST = "bedrock-runtime.us-east-1.amazonaws.com";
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
        /\/openai\/v1\/chat\/completions|\/model\/[^'"`]*\/invoke|bedrockEndpointFrom\(/,
      );
    }
  });

  it("bedrock.ts sends the key to one host and fails closed on anything else", () => {
    const source = read(bedrockCopy(sites[0]![0]));
    expect(source).toContain(`export const BEDROCK_HOST = '${BEDROCK_HOST}';`);
    expect(source).toMatch(/export const BEDROCK_DEFAULT_BASE_URL = `https:\/\/\$\{BEDROCK_HOST\}`;/);
    const assertion = source.slice(source.indexOf("export function assertBedrockBaseUrl"));
    for (const clause of [
      /new URL\(raw\)/,
      /url\.protocol === 'https:'/,
      /url\.hostname === BEDROCK_HOST/,
      /url\.username === ''/,
      /url\.password === ''/,
      /url\.port === ''/,
      /url\.search === ''/,
      /url\.hash === ''/,
      /url\.pathname === '' \|\| url\.pathname === '\/'/,
      /throw new BedrockConfigError/,
      // Requests are built from the canonical origin, never the raw env string.
      /return BEDROCK_DEFAULT_BASE_URL;/,
    ]) {
      expect(assertion, `assertBedrockBaseUrl lost ${clause}`).toMatch(clause);
    }
    expect(source).toMatch(/env\('BEDROCK_API_KEY'\)/);
    expect(source).toMatch(/if \(!apiKey\) throw new BedrockConfigError/);
    expect(source).toMatch(
      /baseUrl: assertBedrockBaseUrl\(env\('BEDROCK_BASE_URL'\) \?\? BEDROCK_DEFAULT_BASE_URL\)/,
    );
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
      expect(source).toMatch(/\$\{(cfg\.)?baseUrl\}\/openai\/v1\/chat\/completions/);
      expect(source).toMatch(/Authorization: `Bearer \$\{(cfg\.)?apiKey\}`/);
      expect(source).toContain("export const BEDROCK_CHAT_MODEL = 'deepseek.v3.2';");
      expect(source).toMatch(/env\('BEDROCK_CHAT_MODEL'\) \?\? BEDROCK_CHAT_MODEL/);
      expect(source).toMatch(INVARIANTS.truncation.pattern);

      const body = bodyAfter(source, "/openai/v1/chat/completions");
      expect(body, `${site}: no request body found`).toBeDefined();
      const keys = [...body!.matchAll(/^\s{8,10}(\w+)[:,]/gm)].map((m) => m[1]);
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
    expect(source).toMatch(/\$\{endpoint\.baseUrl\}\/model\/\$\{BEDROCK_EMBED_MODEL\}\/invoke/);
    expect(source).toMatch(/Authorization: `Bearer \$\{endpoint\.apiKey\}`/);
    expect(source).toMatch(/value\.length === EMBED_DIMENSIONS && value\.every\(Number\.isFinite\)/);
    const body = bodyAfter(source, "/invoke");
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

  it("every edge bedrock.ts names the worker's host", async () => {
    const { BEDROCK_HOST } = await import("../llm/bedrock.ts");
    expect(BEDROCK_HOST).toBe("bedrock-runtime.us-east-1.amazonaws.com");
    for (const copy of edgeCopies) {
      expect(edgeConst(read(copy), "BEDROCK_HOST"), copy).toBe(BEDROCK_HOST);
    }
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

  it("the worker adapter reads no Bedrock key: SigV4 from federated credentials only", () => {
    const sources = ["worker/src/llm/bedrock.ts", "worker/src/llm/aws-credentials.ts", "worker/src/config.ts"].map(read);
    for (const source of sources) {
      expect(source).not.toMatch(/['"`]BEDROCK_API_KEY['"`]|AWS_BEARER_TOKEN_BEDROCK/);
    }
    // On Cloud Run, environment keys are never a credential source.
    const creds = read("worker/src/llm/aws-credentials.ts");
    expect(creds).toMatch(/return env\.K_SERVICE \? webIdentitySource\(env\) : localSource\(env\);/);
  });
});
