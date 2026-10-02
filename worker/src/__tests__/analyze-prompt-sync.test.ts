// Contract: worker/evals/analyze.prompt.js must carry the EXACT system prompt
// production runs (stages/analyze.ts SYSTEM). The eval file is a hand-maintained
// mirror — worker is Node ESM with .ts imports, promptfoo is its own runtime, so
// they cannot share a module — and its sync obligation used to live only in a
// comment. GOO-432 measured the result: six weeks of drift, so the model
// comparison graded a prompt production never ran. This test is the obligation.
//
// The eval file is dependency-free ESM, so a dynamic import evaluates the real
// artifact promptfoo loads — no text parsing, no re-declared expected string.
import { describe, expect, test } from "vitest";
import { buildAnalyzeUser, SYSTEM } from "../stages/analyze.ts";

type PromptMessage = { role: string; content: string };
type EvalVars = { transcript: string; existing?: { name: string; role_category: string }[] };
type PromptFn = (args: { vars: EvalVars }) => PromptMessage[];

async function loadEvalPrompt(): Promise<PromptFn> {
  const mod = (await import(
    new URL("../../evals/analyze.prompt.js", import.meta.url).href
  )) as { default: PromptFn };
  return mod.default;
}

describe("analyze eval prompt mirrors production", () => {
  test("system turn is byte-identical to stages/analyze.ts SYSTEM", async () => {
    const prompt = await loadEvalPrompt();
    const messages = prompt({ vars: { transcript: "PROBE" } });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toEqual({ role: "system", content: SYSTEM });
  });

  test("user turn is the bare transcript, matching production's no-context path", async () => {
    // The eval feeds the raw transcript as the user turn. That is only faithful
    // while buildAnalyzeUser with no existing parts, no prompt context, and no
    // archetypes returns the bare text — pin both sides of that assumption.
    const prompt = await loadEvalPrompt();
    const messages = prompt({ vars: { transcript: "PROBE" } });
    expect(messages[1]).toEqual({ role: "user", content: "PROBE" });
    expect(buildAnalyzeUser("PROBE", [], null, [])).toBe("PROBE");
  });

  test("user turn with an existing-parts roster matches buildAnalyzeUser (GOO-928)", async () => {
    // The part-identity eval seeds a roster, so the eval's user turn must be the one
    // production builds from the same roster, header and all.
    const prompt = await loadEvalPrompt();
    const existing = [
      { name: "The Vigilant Editor", role_category: "MANAGER" },
      { name: "The Scroller", role_category: "FIREFIGHTER" },
    ];
    const messages = prompt({ vars: { transcript: "PROBE", existing } });
    expect(messages[1]).toEqual({ role: "user", content: buildAnalyzeUser("PROBE", existing, null, []) });
  });
});

describe("user-named parts stay separate (GOO-928)", () => {
  test("SYSTEM keeps a part the user names in their own words", () => {
    expect(SYSTEM).toMatch(/name of their\s+own that matches no existing name, keep it as a NEW part/);
    expect(SYSTEM).toMatch(/a shared role does not make two\s+parts the same/);
    expect(SYSTEM).toContain('"userLabel"');
  });

  test("the one-sided fold-into-the-roster example is gone", () => {
    expect(SYSTEM).not.toContain(`don't add "Inner Judge" when "The Critic" already exists`);
  });

  test("the EXISTING PARTS header no longer says to reuse on a loose match", () => {
    const u = buildAnalyzeUser("x", [{ name: "The Critic", role_category: "MANAGER" }]);
    expect(u).toContain("EXISTING PARTS (reuse an exact name only when this entry clearly means that part");
  });
});

describe("own-experience rule (GOO-619)", () => {
  test("the production prompt keeps parts to the user's own inner experience", async () => {
    const { OWN_EXPERIENCE_GUIDE } = await import("../stages/analyze.ts");
    expect(SYSTEM.endsWith(`\n\n${OWN_EXPERIENCE_GUIDE}`)).toBe(true);
    expect(OWN_EXPERIENCE_GUIDE).toMatch(/Return "parts": \[\]/);
    expect(OWN_EXPERIENCE_GUIDE).toMatch(/AI assistant's reply/);
  });
});
