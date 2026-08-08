/**
 * Prompts aimed at a role category the user has no parts in (GOO-373).
 *
 * Production, at the time this was written: MANAGER 22, EXILE 12, PROTECTOR 1,
 * FIREFIGHTER 0. Not one firefighter has ever been detected, and GOO-364's
 * reclassification pass moved the single candidate *out* of the category rather than
 * confirming it — so this is not a labelling artefact.
 *
 * Two hypotheses explain that, and they need different fixes. Either the prompts never
 * invite the material, or `analyze` under-calls the category. This module addresses the
 * first: `suggest-prompts` draws every question from records that already exist, so a
 * category with no records can never be asked about. It is evidence-gathering — if
 * FIREFIGHTER stays at zero after these land, the answer is the detector and that is a
 * separate ticket.
 *
 * Everything here is pure and data-driven so the judgement calls — when a gap counts as
 * a gap, and what a prompt may say — are testable rather than buried in a stage that
 * needs a database and an LLM to exercise.
 */

/**
 * The four categories a targeted prompt can be aimed at.
 *
 * NOT the full set the column takes: `public.role_category` is an enum of five, and the
 * fifth — UNKNOWN — is its default. It is excluded deliberately, because it is the
 * detector declining to classify rather than a category a person can lack. "You have no
 * UNKNOWN parts" is a statement about the classifier, not about the user, and there is no
 * question you could ask to draw one out.
 *
 * A consequence worth stating: parts sitting at UNKNOWN count toward nothing here, so a
 * user whose parts are all unclassified reads as having too few parts for a gap to mean
 * anything (see MIN_PARTS_FOR_GAP) and gets no targeted prompt. That is the right
 * direction — an unclassified record is not evidence a category is absent.
 */
export const ROLE_CATEGORIES = ["MANAGER", "EXILE", "PROTECTOR", "FIREFIGHTER"] as const;

export type RoleCategory = (typeof ROLE_CATEGORIES)[number];

/**
 * How many parts a user needs before an absence means anything.
 *
 * With three parts recorded, having no firefighters is not a gap — it is a small sample.
 * Asking a targeted question then is the system inventing a hole in someone who has barely
 * started. The threshold buys the inference: below it, absence carries no signal.
 */
export const MIN_PARTS_FOR_GAP = 6;

/**
 * The count at or below which a category is treated as missing.
 *
 * Zero and one, not "far below the others". Chasing a flat distribution would be the
 * system insisting on its own model of a person over that person's actual experience —
 * plenty of people genuinely have few firefighters, and a prompt engine that keeps
 * digging until the bar chart evens out is not listening, it is auditing. One is included
 * because a single instance is as likely to be a misclassification as a real record; the
 * production PROTECTOR count of 1 is exactly that case.
 */
export const NEAR_ZERO = 1;

/**
 * The category to target, or null when none qualifies.
 *
 * Returns at most one. Two simultaneous targeted prompts would turn the carousel into an
 * interrogation about everything the user has not said, which is the failure mode the
 * "at most one" cap in the ticket exists to prevent — enforced here, at generation, so no
 * consumer has to remember to enforce it.
 *
 * Ties break by ROLE_CATEGORIES order rather than arbitrarily, so the same input always
 * produces the same target and a regenerated prompt set does not flap between categories
 * on every entry.
 */
export function underRepresentedCategory(counts: Partial<Record<RoleCategory, number>>): RoleCategory | null {
  const total = ROLE_CATEGORIES.reduce((sum, c) => sum + (counts[c] ?? 0), 0);
  if (total < MIN_PARTS_FOR_GAP) return null;

  let best: RoleCategory | null = null;
  let bestCount = Number.POSITIVE_INFINITY;
  for (const c of ROLE_CATEGORIES) {
    const n = counts[c] ?? 0;
    if (n <= NEAR_ZERO && n < bestCount) {
      best = c;
      bestCount = n;
    }
  }
  return best;
}

/**
 * Questions for each category, written by hand rather than generated.
 *
 * The constraint is absolute: invite the *behaviour*, never name the category or any IFS
 * term. "What do you reach for when a feeling gets too big?" — not "tell me about your
 * firefighters". Naming it would lead the witness, and the whole point is to find out
 * whether the material is there, not to talk someone into producing it.
 *
 * Curated rather than model-generated for three reasons. The existing suggest stage
 * anchors each question in a record's own specifics, and here there is no record to anchor
 * in — a category with zero parts offers the model nothing to work from, so it would be
 * writing from the category name, which is precisely what must not reach the user. A fixed
 * pool also cannot drift into naming the thing after a model update. And it costs no
 * tokens on a stage that runs after every entry.
 *
 * Ordered, not random: the first unasked question wins, so a user works through the pool
 * rather than being re-offered the same one by chance. `Math.random` is also banned in
 * this repo's testable paths for exactly that reason.
 */
export const CATEGORY_PROMPTS: Record<RoleCategory, readonly string[]> = {
  // Reactive, impulsive, often shameful — reached for when a feeling gets too big.
  FIREFIGHTER: [
    "What do you reach for when a feeling gets too big?",
    "When something stings, what do you do in the next ten minutes?",
    "What habit shows up on your worst evenings?",
    "What helps you stop feeling something, even briefly?",
    "When you want to disappear for a while, how do you do it?",
    "What do you do instead of sitting with it?",
  ],
  // Proactive, controlling, preventative — the planning and pre-empting kind.
  MANAGER: [
    "What do you do to make sure nothing goes wrong?",
    "What are you keeping on top of that nobody asked you to?",
    "What would slip if you stopped managing it for a week?",
    "Where do you set the standard higher than anyone expects?",
    "What do you rehearse before it happens?",
  ],
  // Young, hurt, protected-from — carried rather than acted out.
  EXILE: [
    "What still stings when you remember it?",
    "What did you need back then that nobody offered?",
    "What do you hope people never find out about you?",
    "When did you last feel small in a way that surprised you?",
    "What tenderness do you keep out of sight?",
  ],
  // Guarding, watchful, keeping-others-out — defensive rather than pre-emptive.
  PROTECTOR: [
    "What do you keep people from getting close to?",
    "When do you go quiet to stay safe?",
    "What are you guarding, and from whom?",
    "Where do you hold a line you would not explain out loud?",
    "What do you say instead of the true thing?",
  ],
};

/**
 * The next question for a category that the user has not already dealt with.
 *
 * `asked` is the same answered/dismissed history `suggest-prompts` already reads for
 * GOO-374, passed in rather than re-queried so the whole decision stays pure. Comparison
 * is delegated to the caller's normaliser for the same reason it exists there: a repeat
 * differing only in an apostrophe is still a repeat.
 *
 * Returns null when the pool is exhausted, and the caller emits nothing. Silence is the
 * right answer — a user who has declined six invitations to describe reaching for
 * something has answered the question, and asking a seventh way is not persistence, it is
 * not listening.
 */
export function pickCategoryPrompt(
  category: RoleCategory,
  asked: readonly string[],
  normalize: (text: string) => string,
): string | null {
  const seen = new Set(asked.map(normalize));
  return CATEGORY_PROMPTS[category].find((text) => !seen.has(normalize(text))) ?? null;
}

/**
 * What goes in `prompts.payload` so the server can tell, when the answering entry
 * arrives, that this recording was invited rather than volunteered.
 *
 * The client never sees it: `payload` rides the existing prompt row, the user is shown
 * only `text`, and the answering entry carries the prompt id back through `submit_entry`.
 * That is the whole "carry the intent invisibly" requirement, and it needs no new
 * mechanism — naming the category in the UI would corrupt the evidence this exists to
 * gather.
 */
export interface CategoryGapIntent {
  kind: "role_category_gap";
  roleCategory: RoleCategory;
}

export function categoryGapIntent(category: RoleCategory): CategoryGapIntent {
  return { kind: "role_category_gap", roleCategory: category };
}

/**
 * Priority for a targeted prompt.
 *
 * Above the suggest stage's 3 and the seed stage's 2, so it leads the carousel — the
 * client orders `priority desc, created_at desc`. Not so high that it becomes the only
 * thing offered: there is at most one, and the rest of the set still sits behind it.
 */
export const CATEGORY_GAP_PRIORITY = 4;
