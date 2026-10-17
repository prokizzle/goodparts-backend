import { config } from "./config.ts";
import { sql } from "./db.ts";
import { chat, extractJsonObject } from "./llm.ts";
import { llmContext } from "./observability.ts";
import { openRows } from "./sealing/open-rows.ts";
import type { OpenerDeps } from "./sealing/opener.ts";
import { ROLE_CATEGORY_GUIDE } from "./stages/analyze.ts";
import { DeleteBegunError } from "./stages/entry-alive-fence.ts";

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
  user_id: string;
  name: string;
  role_category: string;
  description: string | null;
  summary: string | null;
}

/**
 * Reviewable = not yet looked at, and with something to judge from. GOO-1040: never a part of an
 * account with a begun delete, for which no model work runs until the delete is finished or
 * cancelled (account-delete-gate.ts).
 */
const REVIEWABLE = sql`
  p.role_category_reviewed_at is null and p.role_category_set_by = 'model'
  and not exists (select 1 from public.entries d where d.user_id = p.user_id and d.deleting_at is not null)
  and ((p.description is not null or p.description_enc is not null)
       or (p.summary is not null or p.summary_enc is not null)
       or exists (select 1 from public.entry_parts ep
                    join public.entries e on e.id = ep.entry_id and e.deleting_at is null
                   where ep.part_id = p.id and (ep.quote is not null or ep.quote_enc is not null)))
`;

/** The part's sealed text (decision 031 step 9b, GOO-1120): the sealed copy when it opens. */
const PART_TEXT = {
  name: { table: "parts", column: "name" },
  description: { table: "parts", column: "description" },
  summary: { table: "parts", column: "summary" },
} as const;

const QUOTE = { quote: { table: "entry_parts", column: "quote" } } as const;

export interface ReviewEvidence {
  part: PartRow;
  /** The part's newest quotes, opened, at most MAX_QUOTES. */
  quotes: string[];
}

/**
 * One part to review, re-read fresh, with its quotes; null when it is no longer reviewable.
 * Its text is opened through the owner's keys, the sealed copy when it opens, else the plaintext
 * until step 15. Exported for the tests.
 */
export async function loadReviewEvidence(partId: string, openerDeps: OpenerDeps = {}): Promise<ReviewEvidence | null> {
  // GOO-1040: re-read now, not trusted from the batch: a delete begun on the account since the
  // batch was read (REVIEWABLE's account check) skips the part, and its text is read fresh.
  const [row] = await sql<PartRow[]>`
    select p.id, p.user_id, p.name, p.name_enc, p.role_category, p.description, p.description_enc,
           p.summary, p.summary_enc
    from public.parts p
    where p.id = ${partId} and ${REVIEWABLE}
  `;
  if (row === undefined) return null;
  // GOO-1040: never a quote from an entry under a begun delete (deleting_at); nothing sends
  // a deleting entry to a model.
  const quoteRows = await sql<{ quote: string | null }[]>`
    select ep.quote, ep.quote_enc from public.entry_parts ep
    join public.entries e on e.id = ep.entry_id and e.deleting_at is null
    where ep.part_id = ${row.id} and (ep.quote is not null or ep.quote_enc is not null)
    order by ep.created_at desc
    limit ${MAX_QUOTES}
  `;
  const [part] = (await openRows(row.user_id, [row], PART_TEXT, openerDeps)).rows;
  const quotes = (await openRows(row.user_id, quoteRows, QUOTE, openerDeps)).rows;
  if (part === undefined) return null;
  // A sealed quote that did not open, with no plaintext left, has nothing to show the model.
  return { part, quotes: quotes.flatMap((r) => (r.quote === null ? [] : [String(r.quote)])) };
}

/**
 * GOO-1040: run `write` in a transaction that holds the account's write lock, and only when no
 * delete is begun on the account; null when one is. begin_entry_delete takes the same lock, so a
 * begin that has stamped an entry but not committed is waited out and then seen: a NOT EXISTS
 * predicate on the UPDATE alone would read past it. A begin that commits during the model call
 * leaves the part as it was, unreviewed.
 */
async function writeUnlessDeleteBegun<T>(userId: string, write: (tx: any) => Promise<T>): Promise<T | null> {
  return sql.begin(async (tx: any) => {
    await tx`select public.lock_account_for_write(${userId}::uuid)`;
    const [row] = await tx`
      select exists (select 1 from public.entries
                      where user_id = ${userId}::uuid and deleting_at is not null) as delete_begun
    `;
    if (row?.delete_begun === true) return null;
    return write(tx);
  }) as Promise<T | null>;
}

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
export async function reclassifyParts(limit: number, openerDeps: OpenerDeps = {}): Promise<ReclassifyResult> {
  const n = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 25;
  // Ids only: each part's text is read fresh, and opened, when its turn comes.
  const parts = await sql<{ id: string }[]>`
    select p.id
    from public.parts p
    where ${REVIEWABLE}
    order by p.frequency desc
    limit ${n}
  `;

  let reviewed = 0;
  let changed = 0;
  const changes: ReclassifyResult["changes"] = [];

  for (const batched of parts) {
    const evidence = await loadReviewEvidence(batched.id, openerDeps);
    if (evidence === null) continue;
    const { part, quotes } = evidence;

    // Attributed to the part's account, so the model call re-checks it for a begun delete (model-gate.ts).
    const job = llmContext.getStore();
    let raw: string;
    try {
      raw = await llmContext.run({ stage: job?.stage ?? "reclassify", origin: job?.origin, userId: part.user_id }, () => chat({
        model: config.models.analyze,
        system: SYSTEM,
        user: buildReclassifyPrompt({
          name: part.name,
          description: part.description,
          summary: part.summary,
          quotes,
        }),
        temperature: 0.2,
        maxTokens: 256,
        json: true,
      }));
    } catch (err) {
      // GOO-1040: a delete begun on this part's account since the re-read above. The part is left
      // unreviewed for a later pass; the other accounts' parts carry on.
      if (err instanceof DeleteBegunError) continue;
      throw err;
    }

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
      const to = decision.to;
      const written = await writeUnlessDeleteBegun(part.user_id, (tx) => tx`
        update public.parts
        set role_category = ${to}::role_category,
            role_category_reviewed_at = now(),
            updated_at = now()
        where id = ${part.id} and role_category_set_by = 'model'
        returning id
      ` as Promise<{ id: string }[]>);
      if (written === null) {
        reviewed++;
        continue;
      }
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
      await writeUnlessDeleteBegun(part.user_id, (tx) => tx`
        update public.parts set role_category_reviewed_at = now()
        where id = ${part.id} and role_category_set_by = 'model'
      `);
    }
    reviewed++;
  }

  const rem = await sql<{ n: number }[]>`select count(*)::int as n from public.parts p where ${REVIEWABLE}`;
  return { reviewed, changed, remaining: rem[0]?.n ?? 0, changes };
}
