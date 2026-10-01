import type { ReembedTarget } from "./reembed.ts";

/**
 * Whether the public recipient inventory covers what a 1024 backfill sends to Bedrock (GOO-874).
 *
 * scripts/reembed-1024.ts sends stored user text to Amazon Bedrock: whole cleaned transcripts,
 * part names and descriptions, person names and relationships. The inventory
 * (apps/goodparts-web/src/lib/subprocessors.json, rendered on /privacy) has to name that content
 * for the Bedrock entry before any of it is sent. Being the disclosed recipient for other content
 * is not enough. The script refuses `--confirm` for any target listed here.
 *
 * The match is deliberately literal and strict:
 *   - each target needs its COMPLETE description, every required term inside ONE list item of the
 *     entry's wording (items split on `,`), so "part names" alone does not cover descriptions and
 *     the parts item's "names" cannot stand in for the people item's;
 *   - a sentence (split on `;`, `.` or a newline) that carries any negation ("never", "not",
 *     "except", ...) discloses nothing at all, so "we never send transcripts" cannot pass.
 * A false refusal costs an edit to the inventory; a false pass sends undisclosed content.
 * The shared corpus holds no user data and is never gated.
 */

const BEDROCK = /Amazon Bedrock/;

/** Every pattern must match the same list item for the target to count as disclosed. */
const REQUIRED_TERMS: Readonly<Record<ReembedTarget, readonly RegExp[] | null>> = {
  entries: [/\b(whole|full|complete|entire|cleaned)\b/i, /\bjournal\b/i, /\btranscripts?\b/i],
  corpus: null,
  parts: [/\bparts?\b/i, /\bnames\b/i, /\bdescriptions\b/i],
  persons: [/\b(people|persons?)\b/i, /\bnames\b/i, /\brelationships\b/i],
};

const NEGATION =
  /\b(no|not|never|none|neither|nor|without|except|excluding|excludes?|unless|other than)\b|n['’]t\b/i;

type InventoryService = { name?: unknown; data?: unknown; purpose?: unknown };

function bedrockWording(inventory: unknown): string {
  const services = (inventory as { services?: unknown } | null)?.services;
  if (!Array.isArray(services)) return "";
  const entry = (services as InventoryService[]).find((s) => typeof s?.name === "string" && BEDROCK.test(s.name));
  if (!entry) return "";
  // Joined as separate sentences so a negation in one field never reaches into the other.
  return [entry.data, entry.purpose].filter((v): v is string => typeof v === "string").join(".\n");
}

/** The list items of every sentence that does not negate anything. */
function affirmedItems(wording: string): string[] {
  return wording
    .split(/[;.\n]/)
    .filter((sentence) => !NEGATION.test(sentence))
    .flatMap((sentence) => sentence.split(","));
}

/** The requested targets whose content the inventory's Bedrock entry does not name. */
export function undisclosedReembedTargets(inventory: unknown, targets: readonly ReembedTarget[]): ReembedTarget[] {
  const items = affirmedItems(bedrockWording(inventory));
  return targets.filter((target) => {
    const required = REQUIRED_TERMS[target];
    if (required === null) return false;
    return !items.some((item) => required.every((term) => term.test(item)));
  });
}
