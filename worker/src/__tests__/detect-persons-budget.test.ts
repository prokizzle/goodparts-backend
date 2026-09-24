import { describe, it, expect } from "vitest";
import { DETECT_PERSONS_MAX_TOKENS } from "../stages/detect-persons.ts";
import { DEFAULT_MAX_TOKENS, TRUNCATION_RETRY_CAP } from "../llm/shared.ts";

/**
 * 2026-09-23, entry 50b634f4. detect-persons ran on a 1024-token budget against
 * deepseek-v4-pro, a reasoning model, with `reasoning: { effort: "none" }` sent and ignored.
 * The model spent 1115 tokens thinking, emitted no JSON, and took the entry terminally
 * `failed` — transcript, title, mood and themes already written and none of it shown, because
 * the app gates every analysis section on `status === 'enriched'`.
 *
 * The number itself is the fix, so the number is what gets pinned. A future "this prompt only
 * needs a few hundred tokens of JSON" is correct about the JSON and wrong about the call.
 */
describe("detect-persons completion budget", () => {
  // The measured floor: analyze settled at 4031 reasoning tokens on this model before it
  // produced any content. Anything at or under that truncates before the first JSON byte.
  const MEASURED_REASONING_FLOOR = 4031;

  it("leaves room for an unsuppressed reasoning trace, not just the JSON", () => {
    expect(DETECT_PERSONS_MAX_TOKENS).toBeGreaterThan(MEASURED_REASONING_FLOOR);
  });

  // Not a coincidence to be tidied away later: detect-persons and analyze call the SAME model
  // through the same port, so a budget that works for one is the evidence for the other.
  it("matches the default budget, which analyze also uses on this model", () => {
    expect(DETECT_PERSONS_MAX_TOKENS).toBe(DEFAULT_MAX_TOKENS);
  });

  // A stage that starts at the cap has nowhere to climb, so http-port.ts's ladder gives it no
  // retry at all. Starting below it keeps the escalation available as the second line.
  it("stays below the truncation cap so the budget ladder still has somewhere to go", () => {
    expect(DETECT_PERSONS_MAX_TOKENS).toBeLessThan(TRUNCATION_RETRY_CAP);
  });
});
