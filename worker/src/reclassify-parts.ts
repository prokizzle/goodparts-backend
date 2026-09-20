import { config } from "./config.ts";
import { sql } from "./db.ts";
import { chat, extractJsonObject } from "./llm.ts";
import { ROLE_CATEGORY_GUIDE } from "./stages/analyze.ts";

/**
 * One-off re-classification of stored `role_category` values (GOO-364).
 *
 * ## Why the stored value cannot fix itself
 *
 * `buildAnalyzeUser` seeds EXISTING PARTS with each part's stored category, and the model
 * copies it. That is measured, not assumed: against the real row `The People-Pleaser
 * (PROTECTOR)` and a synthetic entry describing textbook proactive managing, the analysis
 * prompt returned PROTECTOR before #97 added functional definitions and MANAGER after.
 * #97 fixes new detections. It cannot fix what is already stored, and what is already
 * stored is what gets fed back in — so a wrong category re-confirms itself forever.
 *
 * ## The one design decision that matters
 *
 * **The prompt below never shows the model the current category.** Including it would
 * reproduce the exact propagation this exists to break: the model would read the stored
 * label and agree with it, and the pass would launder 32 wrong answers into 32
 * freshly-confirmed wrong answers. The classification is made from the part's own name,
 * description, cumulative summary and quotes — the evidence — and compared to the stored
 * value only afterwards, here in code.
 *
 * Bounded, resumable and idempotent like the sibling admin backfills, via
 * `parts.role_category_reviewed_at`.
 */

/** The four functional categories. UNKNOWN is storable but never a valid ANSWER. */
export const CATEGORIES = ["MANAGER", "FIREFIGHTER", "EXILE", "PROTECTOR"] as const;
export type RoleCategory = (typeof CATEGORIES)[number];

/**
 * How sure the model must be before a stored category is overwritten.
 *
 * Deliberately high. The ticket's constraint is that a wrong correction is worse than the
 * wrong label already there, because it looks freshly considered — a reviewer seeing
 * `role_category_reviewed_at` set will trust it more, not less. Leaving a bad label
 * untouched keeps it visibly unexamined.
 */
export const MIN_CONFIDENCE = 0.7;

const SYSTEM = `You are an Internal Family Systems (IFS) analyst classifying ONE of a user's
parts into its functional role, from evidence about how that part behaves.

${ROLE_CATEGORY_GUIDE}

Judge only from the evidence given. If the evidence does not clearly show whether the part
acts ahead of a burden or in response to one, say PROTECTOR and lower your confidence
rather than guessing between MANAGER and FIREFIGHTER.

Return ONLY JSON of this shape:
{ "roleCategory": "MANAGER|FIREFIGHTER|EXILE|PROTECTOR",
  "confidence": 0.0-1.0,
  "reason": "one short sentence citing what in the evidence decided it" }`;

/** Cap the evidence per part; the newest appearances carry the most signal. */
const MAX_QUOTES = 12;

export interface ReclassifyInput {
  name: string;
  description: string | null;
  summary: string | null;
  quotes: string[];
}

/**
 * Build the user message for one part.
 *
 * Note what is absent: the stored `role_category`. See the module header — that omission
 * is the whole point, and there is a test asserting it stays absent.
 */
export function buildReclassifyPrompt(input: ReclassifyInput): string {
  const quotes = input.quotes
    .filter((q) => q.trim().length > 0)
    .slice(0, MAX_QUOTES)
    .map((q, i) => `${i + 1}. "${q.trim()}"`);
  return [
    `PART: ${input.name}`,
    input.summary ? `PROFILE: ${input.summary}` : "",
    input.description ? `LATEST NOTE: ${input.description}` : "",
    "",
    "WHAT THE USER SAID (newest first):",
    quotes.length > 0 ? quotes.join("\n") : "(no quoted appearances)",
  ]
    .filter((l) => l.length > 0)
    .join("\n");
}

export interface Verdict {
  category: RoleCategory | null;
  confidence: number;
  reason: string;
}

function isCategory(v: unknown): v is RoleCategory {
  return typeof v === "string" && (CATEGORIES as readonly string[]).includes(v);
}

/**
 * Read the model's answer. Anything unrecognisable becomes a null category, which the
 * decision below treats as "leave it alone" — the safe direction throughout this module.
 */
export function parseVerdict(raw: string): Verdict {
  try {
    const obj = extractJsonObject(raw) as Record<string, unknown>;
    const category = isCategory(obj.roleCategory) ? obj.roleCategory : null;
    const n = Number(obj.confidence);
    return {
      category,
      // An unparseable confidence is treated as none, not as certainty.
      confidence: Number.isFinite(n) ? Math.min(Math.max(n, 0), 1) : 0,
      reason: String(obj.reason ?? "").trim().slice(0, 300),
    };
  } catch {
    return { category: null, confidence: 0, reason: "" };
  }
}

export interface Decision {
  change: boolean;
  to: RoleCategory | null;
  why: string;
}

/**
 * Whether to overwrite the stored category.
 *
 * Every uncertain path resolves to "keep". The asymmetry is deliberate and is the
 * ticket's constraint: the cost of leaving a wrong label is that it stays visibly
 * unexamined, and the cost of writing a wrong one is that it looks decided.
 */
export function decideReclassification(current: string | null, verdict: Verdict): Decision {
  if (verdict.category === null) return { change: false, to: null, why: "unparseable verdict" };
  if (verdict.category === current) return { change: false, to: null, why: "already correct" };
  if (verdict.confidence < MIN_CONFIDENCE) {
    return { change: false, to: null, why: `low confidence ${verdict.confidence.toFixed(2)}` };
  }
  return { change: true, to: verdict.category, why: verdict.reason || "reclassified" };
}

interface PartRow {
  id: string;
  name: string;
  role_category: string;
  description: string | null;
  summary: string | null;
}

/** Reviewable = not yet looked at, and with something to judge from. */
const REVIEWABLE = sql`
  p.role_category_reviewed_at is null and p.role_category_set_by = 'model'
  and (p.description is not null
       or p.summary is not null
       or exists (select 1 from public.entry_parts ep where ep.part_id = p.id and ep.quote is not null))
`;

export interface ReclassifyResult {
  reviewed: number;
  changed: number;
  remaining: number;
  /** Before/after per changed part, so the effect is measurable rather than asserted. */
  changes: { name: string; from: string; to: string; why: string }[];
}

/**
 * Review up to `limit` parts. Call until `remaining` is 0.
 *
 * A part is marked reviewed whether or not its category changed — "we looked and it was
 * already right" is a completed review, and not marking it would make the pass loop on
 * the parts it agrees with.
 */
export async function reclassifyParts(limit: number): Promise<ReclassifyResult> {
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 25;
  const parts = await sql<PartRow[]>`
    select p.id, p.name, p.role_category, p.description, p.summary
    from public.parts p
    where ${REVIEWABLE}
    order by p.frequency desc
    limit ${n}
  `;

  let reviewed = 0;
  let changed = 0;
  const changes: ReclassifyResult["changes"] = [];

  for (const part of parts) {
    const quoteRows = await sql<{ quote: string | null }[]>`
      select ep.quote from public.entry_parts ep
      where ep.part_id = ${part.id} and ep.quote is not null
      order by ep.created_at desc
      limit ${MAX_QUOTES}
    `;

    const raw = await chat({
      model: config.models.analyze,
      system: SYSTEM,
      user: buildReclassifyPrompt({
        name: part.name,
        description: part.description,
        summary: part.summary,
        quotes: quoteRows.map((r) => String(r.quote)),
      }),
      temperature: 0.2,
      maxTokens: 256,
      json: true,
    });

    const decision = decideReclassification(part.role_category, parseVerdict(raw));
    let applied = false;
    if (decision.change && decision.to) {
      // Category ONLY. The name is the user's word for their own part and is never
      // touched here — the same boundary GOO-333 and GOO-363 hold.
      // `returning id` because the ownership predicate can match zero rows: the user may
      // have claimed this category while chat() was in flight. Counting the write
      // unconditionally would report a reclassification that never happened, and this
      // result is what the admin endpoint shows -- a wrong number here reads as evidence
      // that the pass worked (review catch on #482).
      const written = await sql<{ id: string }[]>`
        update public.parts
        set role_category = ${decision.to}::role_category,
            role_category_reviewed_at = now(),
            updated_at = now()
        where id = ${part.id} and role_category_set_by = 'model'
        returning id
      `;
      applied = written.length > 0;
      if (applied) {
        changed++;
        changes.push({ name: part.name, from: part.role_category, to: decision.to, why: decision.why });
      }
    }
    if (!applied) {
      // Same ownership recheck as the change branch, and for the same race: the user can
      // set an override while the chat() above is in flight. Stamping a part the user now
      // owns is wrong on its own terms — the pass did not review THIS category, it reviewed
      // the one the user just replaced — and losing the stamp only costs one re-review,
      // which is the cheap direction. (set_part_overrides clears the stamp when the user
      // hands the field back, so a stray stamp is no longer permanent; it would still make
      // the part skip one review it was owed.)
      await sql`
        update public.parts set role_category_reviewed_at = now()
        where id = ${part.id} and role_category_set_by = 'model'
      `;
    }
    reviewed++;
  }

  const rem = await sql<{ n: number }[]>`select count(*)::int as n from public.parts p where ${REVIEWABLE}`;
  return { reviewed, changed, remaining: rem[0]?.n ?? 0, changes };
}
