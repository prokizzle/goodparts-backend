// GOO-931, the follow-up to GOO-928: the part-suggestion and detect-persons prompts told the model
// to reuse a roster name EXACTLY "when this entry refers to the same one", with an example that
// only ever folded. The model then folded a differently named voice or person into a roster
// entry (measured in evals/suggest-parts-identity.eval.yaml and evals/person-identity.eval.yaml).
//
// Pinned here: the wording (reuse only on a clear identification, one reuse and one keep-separate
// example, a shared role or relationship is not identity); a synthetic regression fixture per
// stage, built through the production message builders, so the fixture's roster reaches the model
// beside the keep-separate rule (these fail on a revert of the prompt); the eval mirrors
// (byte-identical to production, user turn included); and a pass-through check per stage: no code
// after the model folds a split back. That last check holds with or without GOO-931; the
// behavioural regression is the live evals (evals/README.md). Synthetic names and text only.
import { describe, expect, test } from "vitest";
import { SUGGEST_PARTS_SYSTEM, buildSuggestUser } from "../part-suggestions/prompt.ts";
import { parseSuggestions } from "../part-suggestions/parse.ts";
import { matchExistingPart } from "../part-suggestions/merge.ts";
import type { KnownPart } from "../part-suggestions/types.ts";
import {
  DETECT_PERSONS_SYSTEM,
  buildDetectUser,
  parsePersonDetection,
  reconcileArgs,
} from "../stages/detect-persons.ts";
import { canonicalize } from "../util.ts";

type PromptMessage = { role: string; content: string };
type PromptFn = (args: { vars: Record<string, unknown> }) => PromptMessage[];

async function loadEvalPrompt(file: string): Promise<PromptFn> {
  const mod = (await import(new URL(`../../evals/${file}`, import.meta.url).href)) as { default: PromptFn };
  return mod.default;
}

describe("part suggestions reuse a roster name only on a clear identification (GOO-931)", () => {
  test("the old fold-on-any-match instruction is gone", () => {
    expect(SUGGEST_PARTS_SYSTEM).not.toMatch(/reuse an existing part's EXACT name when\s+this page shows that same part/);
  });

  test("a part the user names in their own words is suggested under that name", () => {
    expect(SUGGEST_PARTS_SYSTEM).toMatch(/EXACT name only\s+when this page clearly identifies that same part/);
    expect(SUGGEST_PARTS_SYSTEM).toMatch(/name of their own that matches no existing name,\s+suggest it under the user's name/);
    expect(SUGGEST_PARTS_SYSTEM).toMatch(/a\s+shared role does not make two parts the same/);
  });

  test("it carries exactly one reuse example and one keep-separate example", () => {
    expect(SUGGEST_PARTS_SYSTEM.match(/\bReuse:\s/g)).toHaveLength(1);
    expect(SUGGEST_PARTS_SYSTEM.match(/\bKeep separate:\s/g)).toHaveLength(1);
  });

  test("the EXISTING PARTS header says the same thing", () => {
    expect(buildSuggestUser("an entry", ["The Critic"])).toBe(
      "EXISTING PARTS (reuse an exact name only when this entry clearly means that part; " +
        "a part the user names differently is a new part):\n- The Critic\n\nJOURNAL ENTRY:\nan entry",
    );
  });

  // The fixture as the model receives it: the roster under a header that says a differently named
  // part is new, and the system rule that a shared role is not identity. Fails on a revert.
  test("regression fixture: a named critic beside a roster manager reaches the model with the keep-separate rule", () => {
    const entry = "Every paragraph I finished, the critic showed up and said it was sloppy.";
    const user = buildSuggestUser(entry, ["The Vigilant Editor", "The Scroller"]);
    expect(user).toBe(
      "EXISTING PARTS (reuse an exact name only when this entry clearly means that part; " +
        "a part the user names differently is a new part):\n- The Vigilant Editor\n- The Scroller\n\n" +
        `JOURNAL ENTRY:\n${entry}`,
    );
    expect(SUGGEST_PARTS_SYSTEM).toMatch(/suggest it under the user's name, even when its role or roleCategory matches an existing part/);
  });

  // Not a regression test: it passes with or without GOO-931. It shows that no code after the
  // model folds a split back: what a suggestion lands on is decided by its canonical name alone.
  describe("downstream passes a user-named suggestion straight through", () => {
    const roster: KnownPart[] = [
      { id: "p-editor", canonicalName: canonicalize("The Vigilant Editor"), aliases: [] },
      { id: "p-critic", canonicalName: canonicalize("The Critic"), aliases: ["The Judge"] },
    ];
    const answer = (name: string) =>
      JSON.stringify({ suggestions: [{ name, roleCategory: "MANAGER", quote: "the critic showed up", confidence: 0.9 }] });
    const landsOn = (name: string) => {
      const parsed = parseSuggestions(answer(name));
      if (parsed.kind !== "ok") throw new Error(`unexpected ${parsed.kind}`);
      return matchExistingPart(parsed.drafts[0]!.canonicalName, roster);
    };

    test("a differently named voice is a new part, not The Vigilant Editor", () => {
      expect(landsOn("The Harsh Critic")).toBeNull();
      expect(landsOn("The Perfectionist")).toBeNull();
    });

    test("a genuine repeat still lands on the roster part, by name or alias", () => {
      expect(landsOn("The Vigilant Editor")).toBe("p-editor");
      expect(landsOn("The Critic (Manager)")).toBe("p-critic");
      expect(landsOn("The Judge")).toBe("p-critic");
    });
  });
});

describe("detect-persons reuses a known name only on a clear identification (GOO-931)", () => {
  test("IFS parts in the roster are never subjects in the people directory", () => {
    expect(DETECT_PERSONS_SYSTEM).toMatch(/IFS parts are inner voices, not people in their life/);
    expect(DETECT_PERSONS_SYSTEM).toMatch(/Never add a detected part, part name, or inner voice to this subjects list/);
    expect(DETECT_PERSONS_SYSTEM).toMatch(/roster is context for the triggeredParts field only/);
  });

  test("the old fold-on-any-match instruction is gone", () => {
    expect(DETECT_PERSONS_SYSTEM).not.toMatch(/reuse an existing subject's EXACT name when\s+this entry refers to that same one/);
  });

  test("a subject named or related differently is a new subject", () => {
    expect(DETECT_PERSONS_SYSTEM).toMatch(/EXACT name only when this\s+entry clearly identifies that same one/);
    expect(DETECT_PERSONS_SYSTEM).toMatch(/is a NEW subject/);
    expect(DETECT_PERSONS_SYSTEM).toMatch(/a\s+shared\s+relationship\s+word\s+does\s+not\s+make\s+two\s+subjects\s+the\s+same/);
  });

  test("it carries exactly one reuse example and one keep-separate example", () => {
    expect(DETECT_PERSONS_SYSTEM.match(/\bReuse:\s/g)).toHaveLength(1);
    expect(DETECT_PERSONS_SYSTEM.match(/\bKeep separate:\s/g)).toHaveLength(1);
  });

  test("the KNOWN SUBJECTS header says the same thing", () => {
    expect(buildDetectUser("text", "none detected", ["Mom", "Rex"])).toContain(
      "KNOWN SUBJECTS (reuse a name only when this entry clearly means that one, and then return it " +
        "exactly as listed; a subject named or related differently is a new one): Mom, Rex",
    );
  });

  // The fixture as the model receives it: the known list under a header that says a subject
  // related differently is new, and the system rule naming a shared relationship word. Fails on a
  // revert.
  test("regression fixture: a stepmom beside a known Mom reaches the model with the keep-separate rule", () => {
    const entry = "My stepmom texted to ask if I'm coming for Thanksgiving.";
    const user = buildDetectUser(entry, "none detected", ["Mom", "Jake"]);
    expect(user).toContain(
      "KNOWN SUBJECTS (reuse a name only when this entry clearly means that one, and then return it " +
        "exactly as listed; a subject named or related differently is a new one): Mom, Jake\n\n",
    );
    expect(user).toContain(entry);
    expect(DETECT_PERSONS_SYSTEM).toMatch(/whose relationship\s+differs from a known one's .* is a NEW subject/s);
  });

  test("regression fixture: detected inner voices reach the model as context, not directory subjects", () => {
    const entry = "The Critic wanted me to delete the slides. The Planner made a checklist, and I noticed both voices getting louder.";
    const user = buildDetectUser(entry, "The Critic; The Planner", []);
    expect(user).toContain(`DETECTED PARTS: The Critic; The Planner\n\nJOURNAL ENTRY:\n"""\n${entry}`);
    expect(DETECT_PERSONS_SYSTEM).toMatch(/Never add a detected part, part name, or inner voice to this subjects list/);
  });

  // Not a regression test: it passes with or without GOO-931. reconcile_person matches on the
  // canonical name the model returns, then on an alias, and the worker passes that name through
  // untouched, so a subject the model keeps apart stays apart.
  describe("downstream passes a differently related subject straight through", () => {
    const answer = JSON.stringify({
      persons: [
        { name: "my stepmom", kind: "person", relationship: "stepmother", context: "texted about Thanksgiving" },
        { name: "Mom", kind: "person", relationship: "parent", context: "called during dinner" },
      ],
    });

    test("the differently related subject reaches reconcile_person under its own name", () => {
      const [stepmom, mom] = parsePersonDetection(answer).persons.map((p) => reconcileArgs("u", "e", p));
      expect(stepmom?.name).toBe("my stepmom");
      expect(canonicalize(stepmom!.name)).not.toBe(canonicalize("Mom"));
      // The genuine repeat still carries the known name, so it lands on the known row.
      expect(mom?.name).toBe("Mom");
    });
  });
});

describe("the identity evals run production's prompts (GOO-931)", () => {
  test("suggest-parts.prompt.js mirrors SUGGEST_PARTS_SYSTEM and buildSuggestUser", async () => {
    const prompt = await loadEvalPrompt("suggest-parts.prompt.js");
    const existing = ["The Vigilant Editor", "The Scroller"];
    expect(prompt({ vars: { transcript: "PROBE", existing: existing.join("; ") } })).toEqual([
      { role: "system", content: SUGGEST_PARTS_SYSTEM },
      { role: "user", content: buildSuggestUser("PROBE", existing) },
    ]);
    expect(prompt({ vars: { transcript: "PROBE" } })[1]).toEqual({ role: "user", content: buildSuggestUser("PROBE", []) });
  });

  test("detect-persons.prompt.js mirrors DETECT_PERSONS_SYSTEM and buildDetectUser", async () => {
    const prompt = await loadEvalPrompt("detect-persons.prompt.js");
    const known = ["my boss Helen", "Mom"];
    expect(prompt({ vars: { transcript: "PROBE", known: known.join("; ") } })).toEqual([
      { role: "system", content: DETECT_PERSONS_SYSTEM },
      { role: "user", content: buildDetectUser("PROBE", "none detected", known) },
    ]);
    expect(prompt({ vars: { transcript: "PROBE", detectedParts: "The Critic" } })[1]).toEqual({
      role: "user",
      content: buildDetectUser("PROBE", "The Critic", []),
    });
  });
});
