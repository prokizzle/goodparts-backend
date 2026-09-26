// Contract: worker/evals/reflect-entry.prompt.js is the prompt the GOO-763 eval grades, so it must be
// the prompt production sends. Same obligation, and the same reason, as analyze-prompt-sync.test.ts:
// promptfoo cannot import the worker's .ts modules, so the eval keeps a copy, and this test holds it.
import { describe, expect, test } from "vitest";
import { DEPTH_VERDICTS, depthReflectionInstruction, type DepthVerdict } from "../stages/depthGate.ts";
import { buildReflectUser, reflectionParts, SYSTEM, type ReflectPart } from "../stages/reflect-entry.ts";

type Vars = { entry: string; parts: string; depth: string; echoes?: string };
type EvalModule = {
  default: (args: { vars: Vars }) => { role: string; content: string }[];
  DEPTH: Record<string, string>;
};

async function loadEval(): Promise<EvalModule> {
  return (await import(new URL("../../evals/reflect-entry.prompt.js", import.meta.url).href)) as EvalModule;
}

const PARTS: ReflectPart[] = [
  { name: "The Joker", roleCategory: "PROTECTOR", stance: "observing", description: "Jokes", quote: "jokes" },
  { name: "The Kid", roleCategory: "EXILE", stance: null, description: "Lonely", quote: "the edge" },
];

describe("reflect-entry eval prompt mirrors production", () => {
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
    const messages = prompt({ vars: { entry: "ENTRY", parts: JSON.stringify(PARTS), depth, echoes: "2026-08-30: LINE" } });
    expect(messages[1]).toEqual({
      role: "user",
      content: buildReflectUser({ text: "ENTRY", parts: reflectionParts(PARTS, verdict), echoLines: ["2026-08-30: LINE"], verdict }),
    });
  });

  test("with no echoes both say none", async () => {
    const { default: prompt } = await loadEval();
    const messages = prompt({ vars: { entry: "E", parts: JSON.stringify(PARTS), depth: "blended" } });
    expect(messages[1].content).toBe(
      buildReflectUser({ text: "E", parts: reflectionParts(PARTS, "blended"), echoLines: [], verdict: "blended" }),
    );
  });
});
