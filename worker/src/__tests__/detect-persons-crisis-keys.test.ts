import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn(async () => []) }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({ withPartsRoster: vi.fn(async (system: string) => system) }));
vi.mock("../names/echo.ts", async (importOriginal) => {
  const { SealingKeysUnavailableError } = await import("../sealing/opener.ts");
  return {
    ...(await importOriginal<typeof import("../names/echo.ts")>()),
    loadPromptEchoes: vi.fn(async () => {
      throw new SealingKeysUnavailableError("Error");
    }),
  };
});

import { chat } from "../llm.ts";
import { SealingKeysUnavailableError } from "../sealing/opener.ts";
import { detectPersonsStage } from "../stages/detect-persons.ts";
import type { StageContext } from "../stages/types.ts";

/**
 * GOO-1139 review: the crisis flow must finish without keys. When the prompt snapshot cannot be
 * read for now, a crisis entry skips its person detection rather than wait on the keys; any other
 * entry throws, so the pipeline hands it off.
 */

const ctx = (transcript: string): StageContext => ({ entryId: "e", userId: "u", transcript, cleanedTranscript: null });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("detect-persons when the prompt snapshot's keys are unavailable for now", () => {
  it("skips a crisis entry's detection: no model call, no write, no throw", async () => {
    await expect(detectPersonsStage.run(ctx("some days I just want to die and I don't know who to tell"))).resolves.toBeUndefined();
    expect(chat).not.toHaveBeenCalled();
  });

  it("throws for any other entry", async () => {
    await expect(detectPersonsStage.run(ctx("today was hard but I got through it"))).rejects.toBeInstanceOf(
      SealingKeysUnavailableError,
    );
  });
});
