import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { loadNameKeys } from "../sealing/name-keys.ts";
import { insertPromptSealed } from "../sealing/prompt-insert.ts";

// Onboarding seed handler (GOO-292): a brand-new user with zero entries has no
// parts/people yet, so the suggest-prompts stage has nothing to draw on. This
// user-level handler turns the two transient onboarding hints — an archetype the
// user recognized in themselves (firstPart) and what brought them here (focus) —
// into a few gentle, personalized opening prompts, written the same way (model +
// llm_calls cost logging) as suggest-prompts. It is NOT an entry Stage: it runs
// off the seed_prompts queue keyed on user_id, and firstPart is a transient seed
// LABEL only — it never creates a part row (that would pollute the catalog).

/** How many opening prompts to seed. */
export const SEED_PROMPT_COUNT = 4;

/**
 * Verbatim from GOO-1115's pool, which Nick approved word for word on 2026-10-15. They show the
 * model the voice; do not reword them without their approval.
 */
export const SEED_EXAMPLES: readonly string[] = [
  "What's usually going on right before you get hard on yourself?",
  "What does keeping everyone happy do for you?",
  "What does a quiet hour on your own give you?",
  "What usually happens just before you slip into an old routine?",
];

// GOO-1115: the same rules as the app's approved seed pool. reflect-entry.ts forbids asking what a
// part guards against; a seed runs before any part exists, so it never names one either.
export const SEED_SYSTEM = `You help a gentle, parts-based (IFS) journaling app welcome a brand-new user who
has not written any entries yet. From the two hints below — an ARCHETYPE (a felt inner voice
or pattern the user already recognizes in themselves) and a FOCUS (what brought them here) —
write ${SEED_PROMPT_COUNT} short journaling prompts to help them begin.

Each prompt must:
- be ONE open question, a single sentence of at most 14 words, in the second person ("you");
- be warm, plain, and inviting — everyday language a friend would use;
- draw gently on the archetype's theme or feeling and the user's focus, but NEVER name the
  archetype or use any label for it, and no clinical or therapy jargon (never say "part", "IFS",
  "protector", "manager", "exile", "firefighter", "trigger", "inner child", "inner critic", etc.);
- stay in the present tense: ask about now and this week, never about origins or the past
  (no "growing up", "who taught you", "back then", "as a child", "when did this start");
- ask what a pattern does FOR the user, never what it fears, protects them from or guards against;
- anchor in a concrete everyday moment (a task, a conversation, a message, a quiet minute);
- never invite the user to disclose a secret or something they have never told anyone;
- be genuinely open: do not presume what the user feels or why — invite them to notice and
  speak freely, so their answer reveals something real.

If the ARCHETYPE is The Withdrawer, stay present-tense and resource-led: ask what space, quiet or
stepping back gives them, never why they pull away or what they avoid.

Examples of the voice (do not copy them; write new prompts for this user's hints):
${SEED_EXAMPLES.map((example) => `- ${example}`).join("\n")}

Either hint may be "(none)"; if both are "(none)", write gentle, universal opening prompts.
No preamble, no numbering, no explanations, no follow-up clauses.
${SECOND_PERSON}

Return ONLY JSON: { "prompts": ["string", "string", ...] }`;

/** Extract the plain prompt strings from the LLM's `{ "prompts": [...] }` object.
 * Tolerates bare strings or `{ text }` objects and drops anything empty; returns
 * [] on any malformed / non-JSON output (non-fatal — the client already has
 * templated prompts to fall back on). Pure. */
export function parseSeedPrompts(raw: string): string[] {
  let obj: Record<string, unknown> = {};
  try {
    const parsed = extractJsonObject(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    /* garbage LLM output → no prompts */
  }
  const arr = Array.isArray(obj.prompts) ? (obj.prompts as unknown[]) : [];
  return arr
    .map((p) => {
      if (typeof p === "string") return p.trim();
      if (p && typeof p === "object" && "text" in p) {
        return String((p as { text: unknown }).text ?? "").trim();
      }
      return "";
    })
    .filter((t) => t.length > 0);
}

/** Render the two onboarding hints into the user message. Either may be null →
 * "(none)". Pure. */
export function buildSeedUser(firstPart: string | null, focus: string | null): string {
  const archetype = firstPart?.trim() ? firstPart.trim() : "(none)";
  const f = focus?.trim() ? focus.trim() : "(none)";
  return `ARCHETYPE: ${archetype}\nFOCUS: ${f}`;
}

// A user's seed prompts are the only `reflect` prompts with no target — the
// suggest stage always writes a target_kind — so `type='reflect' and target_kind
// is null` uniquely identifies "already seeded" and doubles as the redelivery-
// idempotency key. Inlined at each call site (rather than a shared helper) so it
// runs on both the pool handle `sql` and the transaction handle `tx`, whose
// postgres.js types (Sql vs TransactionSql) don't unify in a single param.

/**
 * Generate + persist the seed prompts for one user.
 *
 * Idempotent against pgmq redelivery. The RPC's prompts_seeded_at marker only
 * guards the ENQUEUE boundary; once a message is enqueued a redelivery (retire
 * failure after insert, or visibility-timeout expiry mid-run) can re-invoke this,
 * and the has-journaled check doesn't see seed prompts (which write only
 * to public.prompts). So the guard-and-insert runs INSIDE one transaction: it
 * re-checks for existing seed prompts (and that the user has still recorded no
 * take — GOO-620: imported entries and parts do not count) and inserts only if
 * none exist. A redelivered message finds its own prior seed prompts and no-ops.
 *
 * A cheap pre-check bails before the (expensive) LLM call when the user is
 * already seeded or has since recorded a take, so a redelivery doesn't re-spend on the
 * model; the in-transaction re-check is the actual correctness guarantee against
 * the check-then-insert race. Prompts are user-level `reflect` rows with no
 * target (target_kind/target_id NULL) at priority 2. The caller (worker.ts) sets
 * the llmContext so token/cost usage is attributed.
 */
export async function processSeed(
  userId: string,
  firstPart: string | null,
  focus: string | null,
): Promise<void> {
  // Fast bail BEFORE the LLM spend: already seeded, or a take appeared since
  // enqueue. Racy across concurrent redeliveries — the in-tx guard below is the
  // authoritative check; this only avoids a wasted model call in the common case.
  //
  // GOO-620: "has journaled" means a TAKE, matching PR 3's seed_prompts. Imported past writing
  // must not suppress onboarding. Parts are not checked: clients cannot create parts, so every
  // part comes from analysing an entry (reconcile_part, or undo_merge restoring one), and a take's
  // parts are already covered by the take check. Counting parts would let an import's parts
  // suppress seeding almost every time, because runLoop drains entry_pipeline before seed_prompts.
  const [seeded, entries] = await Promise.all([
    sql`select 1 from public.prompts where user_id = ${userId} and type = 'reflect' and target_kind is null limit 1`,
    sql`select 1 from public.entries where user_id = ${userId} and source = 'take' limit 1`,
  ]);
  if (seeded.length > 0 || entries.length > 0) return;

  const raw = await chat({
    model: config.models.analyze,
    system: SEED_SYSTEM,
    user: buildSeedUser(firstPart, focus),
    temperature: 0.5,
    maxTokens: 800,
    json: true,
  });

  const prompts = parseSeedPrompts(raw).slice(0, SEED_PROMPT_COUNT);
  if (prompts.length === 0) return; // non-fatal: keep whatever the client templated

  // The keys for the prompts' sealed copies (goodparts-cje), loaded before the profile lock below
  // so no KMS wait holds it (name-keys.ts).
  const keys = await loadNameKeys(userId);
  try {
    // Guard-and-insert atomically: re-check inside the tx so a redelivered or
    // concurrent run that raced past the pre-check can't double-insert. Both
    // existence checks share the insert's transaction, closing the check→insert
    // TOCTOU window as well.
    await sql.begin(async (tx) => {
      // Serialize concurrent same-user seed runs before the check: multiple worker
      // instances, or a visibility-timeout redelivery processed alongside the
      // original, can otherwise BOTH pass the existence check under READ COMMITTED
      // (neither sees the other's uncommitted insert) and double-insert. Locking the
      // user's profile row makes the second txn block until the first commits, at
      // which point it sees the seed prompts and bails. The RPC guarantees the
      // profile row exists (insert-on-conflict) before enqueueing.
      await tx`select 1 from public.profiles where user_id = ${userId} for update`;
      // Takes only, and no parts check, for the reason at the pre-check above (GOO-620).
      const [seededNow, entriesNow] = await Promise.all([
        tx`select 1 from public.prompts where user_id = ${userId} and type = 'reflect' and target_kind is null limit 1`,
        tx`select 1 from public.entries where user_id = ${userId} and source = 'take' limit 1`,
      ]);
      if (seededNow.length > 0 || entriesNow.length > 0) return;
      for (const text of prompts) {
        await insertPromptSealed(tx, keys, { userId, type: "reflect", text, priority: 2 });
      }
    });
  } finally {
    keys.release();
  }
}
