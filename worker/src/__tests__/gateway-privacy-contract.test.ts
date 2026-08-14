import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Repo-wide contract for every AI Gateway call site (GOO-415, broadened by GOO-426).
 *
 * Why a grep and not a unit test: the call path exists in three places across two
 * runtimes — a Node worker and two Deno edge functions — with no shared module and
 * no shared test runner. Grepping source text is crude, and it is the only technique
 * that reaches all three. For a property that must hold at EVERY call site, crude and
 * total beats careful and partial. Do not replace this with something narrower.
 *
 * The evidence for that choice is in the repo's own history: ZDR was the one invariant
 * with a test, and it is the one invariant that propagated to all three sites. The
 * three without a test — telemetry, truncation handling, retry — all drifted (GOO-425).
 * This file now asserts all four so the next one cannot drift silently.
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

const callSites = ROOTS.flatMap(sourceFiles)
  .map((path) => ({ path, source: readFileSync(path, "utf8") }))
  .filter(({ source }) => GATEWAY_CALL.test(source))
  .map(({ path, source }) => ({
    relative: path.slice(REPO.length + 1),
    source,
    isChat: CHAT_CALL.test(source),
    bodies: requestBodies(source),
  }));

/**
 * ZDR takes two assertions, because it can be broken in two independent places.
 *
 * A body either writes the option inline (both edge functions) or spreads the shared
 * helper (the worker's two requests). Checking application alone is not enough: gutting
 * the helper's declaration drops ZDR from every request that spreads it while each body
 * still shows a spread. So the helper's declaration is verified separately, and a body
 * that relies on the spread is only satisfied if a verified declaration exists.
 */
const ZDR_INLINE = /zeroDataRetention:\s*true/;
const ZDR_SPREAD = new RegExp(`\\.\\.\\.\\s*${ZDR_HELPER}\\b`);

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
    // `llm_calls`, which the explanatory comment above recordLlmCall in llm.ts
    // satisfied on its own — so deleting the actual call left the suite green.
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
    // moved. Consolidating the three paths into one is therefore a deliberate,
    // guard-rewriting change rather than a refactor that happens to stay green.
    expect(callSites.length).toBeGreaterThanOrEqual(3);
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

  it(`the shared ${ZDR_HELPER} helper sets zeroDataRetention: true`, () => {
    // Asserted against the declaration's own object literal, so gutting the helper
    // fails here even though every request body still shows a spread of it.
    const declarations = callSites
      .map((site) => ({ relative: site.relative, declared: zdrHelperDeclaration(site.source) }))
      .filter((d): d is { relative: string; declared: string } => d.declared !== undefined);

    expect(declarations.length, `no source declares ${ZDR_HELPER}`).toBeGreaterThan(0);
    for (const { relative, declared } of declarations) {
      expect(declared, `${relative} declares ${ZDR_HELPER} without ZDR`).toMatch(ZDR_INLINE);
      expect(declared, `${relative} declares ${ZDR_HELPER} without providerOptions.gateway`).toMatch(
        /providerOptions[\s\S]*gateway/,
      );
    }
  });

  it.each(callSites.flatMap((site) => site.bodies.map((body, i) => [site.relative, i, body])))(
    "%s request #%i applies zeroDataRetention",
    (relative, _index, body) => {
      const source = body as string;
      if (ZDR_INLINE.test(source)) return;
      // Relying on the spread is only acceptable because the test above proves the
      // helper it spreads actually carries ZDR.
      expect(
        source,
        `${relative as string} neither writes zeroDataRetention inline nor spreads ${ZDR_HELPER}`,
      ).toMatch(ZDR_SPREAD);
    },
  );

  /**
   * Residency (GOO-390): ZDR is a retention constraint, not a residency one — the
   * gateway's ZDR pool still contained Alibaba, and the router preferred it for
   * flash. Every request must therefore also restrict providers via `only`.
   *
   * The two Deno edge functions cannot import the worker's constant, so their
   * inline copies are hand-maintained — exactly the drift class GOO-432 closed for
   * the analyze prompt, and closed here the same way: each inline list is asserted
   * ELEMENT-EQUAL to the canonical `gatewayAllowedProviders`, not merely present.
   */
  it(`the shared ${ZDR_HELPER} helper restricts providers to gatewayAllowedProviders`, () => {
    const declarations = callSites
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
      const { gatewayAllowedProviders } = await import("../llm.ts");
      if (ZDR_SPREAD.test(source)) return; // helper verified above to carry only:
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

  it.each(callSites.map((c) => c.relative))(
    "%s does not reference OpenRouter in the production request path",
    (relative) => {
      const site = callSites.find((c) => c.relative === relative)!;
      // Comments/docs about the migration may mention OpenRouter; request URLs and env
      // reads for OPENROUTER_* must be gone from call-site modules.
      expect(site.source).not.toMatch(/openrouter\.ai/i);
      expect(site.source).not.toMatch(/OPENROUTER_API_KEY/);
      expect(site.source).not.toMatch(/OPENROUTER_BASE_URL/);
    },
  );
});
