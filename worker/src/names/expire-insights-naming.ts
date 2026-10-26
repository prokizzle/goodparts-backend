import { UNASSIGNED_IN_POSTGRES } from "./unassigned-in-postgres.ts";

/**
 * `public.expire_insights_naming` in TypeScript (GOO-1144 PR3): which of a user's insights a
 * departed part name takes down. SQL runs it from the parts rename and delete triggers today; the
 * asynchronous drain runs this once the switch moves part events off `applied_sync`. Held to
 * Postgres by `expire-naming-parity.integration.test.ts`, on the same PostgreSQL 17 with the ICU
 * provider (en-US) production runs.
 *
 * The SQL, for reference:
 *
 *     length(btrim(coalesce(p_name, ''))) > 0
 *     and (expires_at is null or expires_at > now())
 *     and (position(lower(p_name) in lower(title)) > 0
 *          or position(lower(p_name) in lower(body)) > 0
 *          or (title is null and title_enc is not null)
 *          or (body is null and body_enc is not null))
 *
 * The last two lines are GOO-1146 B3: a sealed-only insight has no plaintext to search, so any of
 * the user's goes with a departed name. They are kept exactly, so the move changes nothing: the
 * port matches what SQL can see, and expires what SQL could not.
 *
 * `lower()` under ICU is full Unicode lowercasing with context (final sigma, İ to i̇), which is what
 * JavaScript's toLowerCase does too, except for code points Postgres's Unicode does not assign yet:
 * Postgres leaves those as they are (unassigned-in-postgres.ts). `position` is a substring test, and
 * a substring of well-formed UTF-16 is a substring of code points, so `includes` is the same test.
 */

/** An insight as the expiry reads it: the plaintext, and whether each value is sealed-only. */
export interface ExpiryInsight {
  readonly title: string | null;
  readonly body: string | null;
  readonly titleSealed: boolean;
  readonly bodySealed: boolean;
}

function knownToPostgres(cp: number): boolean {
  return !UNASSIGNED_IN_POSTGRES.some(([from, to]) => cp >= from && cp <= to);
}

/** Postgres `lower()` under the ICU provider: JavaScript's, but blind to code points Postgres does not assign. */
export function pgLower(text: string): string {
  let out = "";
  let run = "";
  for (const ch of text) {
    if (knownToPostgres(ch.codePointAt(0)!)) {
      run += ch;
      continue;
    }
    // Lowered a run at a time, so context rules (final sigma) see the neighbours Postgres sees.
    out += run.toLowerCase() + ch;
    run = "";
  }
  return out + run.toLowerCase();
}

/** Whether `name` takes this insight down: the SQL predicate, row by row, expiry aside. */
export function insightNamesDeparted(name: string | null, insight: ExpiryInsight): boolean {
  if (name === null || name.replace(/^ +| +$/g, "") === "") return false;
  const needle = pgLower(name);
  const holds = (text: string | null) => text !== null && pgLower(text).includes(needle);
  return (
    holds(insight.title) ||
    holds(insight.body) ||
    (insight.title === null && insight.titleSealed) ||
    (insight.body === null && insight.bodySealed)
  );
}

/**
 * NAME_EXPIRY_MODE (GOO-1144 PR3): how the asynchronous drain expires insights for a departed
 * part name.
 *
 * - `exact` (the default, and any value but exactly "coarse"): the port above, which matches SQL.
 * - `coarse`: every unexpired insight of the user goes. The fallback should exact parity fail or
 *   its evidence gate slip; it needs no text. It applies to insight expiry only, never to prose.
 *
 * Read like PERSON_RECONCILE_MODE: an exact string from the environment aws/runtime.json gives the
 * container, so a change is a release. The env is injectable for tests.
 */
export type NameExpiryMode = "exact" | "coarse";

export function nameExpiryMode(env: Readonly<Record<string, string | undefined>> = process.env): NameExpiryMode {
  return env.NAME_EXPIRY_MODE === "coarse" ? "coarse" : "exact";
}
