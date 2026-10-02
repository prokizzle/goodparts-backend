// Contract: worker/evals/reflect-entry.prompt.js is the prompt the GOO-763 eval grades, so it must be
// the prompt production sends. Same obligation, and the same reason, as analyze-prompt-sync.test.ts:
// promptfoo cannot import the worker's .ts modules, so the eval keeps a copy, and this test holds it.
import { describe, expect, test } from "vitest";
import { DEPTH_VERDICTS, depthReflectionInstruction, type DepthVerdict } from "../stages/depthGate.ts";
import { LETTER_KINDS, letterReflectionInstruction } from "../stages/letterMode.ts";
import { buildReflectUser, reflectionParts, SYSTEM, type ReflectPart } from "../stages/reflect-entry.ts";
import { UNDATED_ENTRY } from "../stages/writtenDate.ts";

type Vars = {
  entry: string; parts: string; depth: string; echoes?: string; letter_kind?: string; letter_name?: string; written_on?: string;
};
type EvalModule = {
  default: (args: { vars: Vars }) => { role: string; content: string }[];
  DEPTH: Record<string, string>;
  letterInstruction: (kind: string, name: string | null, nameWithheld?: boolean) => string | null;
};

async function loadEval(): Promise<EvalModule> {
  return (await import(new URL("../../evals/reflect-entry.prompt.js", import.meta.url).href)) as EvalModule;
}

const PARTS: ReflectPart[] = [
  { name: "The Joker", roleCategory: "PROTECTOR", stance: "observing", description: "Jokes", quote: "jokes" },
  { name: "The Kid", roleCategory: "EXILE", stance: null, description: "Lonely", quote: "the edge" },
];

describe("reflect-entry eval prompt mirrors production", () => {
  // GOO-927: the eval's undated cases mirror an undated import's prompt, and UNDATED_ENTRY is shared.
  test("the undated-entry wording is reflect-entry.ts's, verbatim", async () => {
    const { UNDATED } = (await loadEval()) as EvalModule & { UNDATED: string };
    expect(UNDATED).toBe(UNDATED_ENTRY);
  });

  test("system turn is byte-identical to stages/reflect-entry.ts SYSTEM", async () => {
    const { default: prompt } = await loadEval();
    const messages = prompt({ vars: { entry: "E", parts: "[]", depth: "self_led" } });
    expect(messages[0]).toEqual({ role: "system", content: SYSTEM });
  });

  test("every depth instruction the eval can send is depthGate's, verbatim", async () => {
    const { DEPTH } = await loadEval();
    for (const [verdict, text] of Object.entries(DEPTH)) {
      expect(text).toBe(depthReflectionInstruction(verdict));
    }
  });

  test.each(DEPTH_VERDICTS.filter((v) => v !== "crisis"))("user turn matches buildReflectUser for %s", async (depth) => {
    const { default: prompt } = await loadEval();
    const verdict = depth as DepthVerdict;
    const messages = prompt({ vars: { entry: "ENTRY", parts: JSON.stringify(PARTS), depth, echoes: "2026-08-30: LINE", written_on: "2026-09-20" } });
    expect(messages[1]).toEqual({
      role: "user",
      content: buildReflectUser({ text: "ENTRY", parts: reflectionParts(PARTS, verdict), echoLines: ["2026-08-30: LINE"], verdict, writtenOn: "2026-09-20" }),
    });
  });

  test("with no echoes both say none", async () => {
    const { default: prompt } = await loadEval();
    const messages = prompt({ vars: { entry: "E", parts: JSON.stringify(PARTS), depth: "blended" } });
    expect(messages[1].content).toBe(
      buildReflectUser({ text: "E", parts: reflectionParts(PARTS, "blended"), echoLines: [], verdict: "blended", writtenOn: null }),
    );
  });

  // GOO-786: the letter section is letterMode.ts's, verbatim, for every kind and name shape.
  test.each(LETTER_KINDS)("letter instruction for %s matches letterMode", async (kind) => {
    const { letterInstruction } = await loadEval();
    for (const name of ["The Caretaker", 'Al "the boss"', null]) {
      for (const nameWithheld of [false, true]) {
        expect(letterInstruction(kind, name, nameWithheld)).toBe(letterReflectionInstruction({ kind, name }, { nameWithheld }));
      }
    }
  });

  test("an unknown letter kind is no letter in both", async () => {
    const { default: prompt, letterInstruction } = await loadEval();
    expect(letterInstruction("to_mars", "X")).toBeNull();
    const messages = prompt({ vars: { entry: "E", parts: JSON.stringify(PARTS), depth: "self_led", letter_kind: "to_mars" } });
    expect(messages[1].content).toBe(
      buildReflectUser({ text: "E", parts: reflectionParts(PARTS, "self_led"), echoLines: [], verdict: "self_led", writtenOn: null }),
    );
  });

  test.each(["to_part", "from_part"] as const)("user turn with a %s letter matches buildReflectUser", async (kind) => {
    const { default: prompt } = await loadEval();
    const messages = prompt({
      vars: { entry: "E", parts: JSON.stringify(PARTS), depth: "blended", letter_kind: kind, letter_name: "The Joker" },
    });
    expect(messages[1].content).toBe(buildReflectUser({
      text: "E", parts: reflectionParts(PARTS, "blended"), echoLines: [], verdict: "blended", writtenOn: null,
      letter: letterReflectionInstruction({ kind, name: "The Joker" }, { nameWithheld: false }),
    }));
  });
});
