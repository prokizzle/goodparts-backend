import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db.ts", () => ({ sql: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({
  withPartsRoster: vi.fn(async (system: string) => system),
}));
vi.mock("../sealing/preload.ts", () => ({ preloadedOpenerDeps: vi.fn() }));
vi.mock("../stages/entry-owner-lock.ts", () => ({ writeUnderEntryOwner: vi.fn() }));

import { chat } from "../llm.ts";
import { preloadedOpenerDeps } from "../sealing/preload.ts";
import { writeUnderEntryOwner } from "../stages/entry-owner-lock.ts";
import { mapRelationshipsStage } from "../stages/map-relationships.ts";
import type { StageContext } from "../stages/types.ts";

/**
 * The part-name keys map-relationships preloads before the account lock are copies the stage
 * owns, so it zeroes them once the transaction ends, whether or not the write succeeded
 * (GOO-1129; detect-duplicates does the same).
 */

const ctx = (): StageContext => ({
  entryId: "entry",
  userId: "owner",
  transcript: "the manager and the critic again",
  cleanedTranscript: null,
  analysis: {
    title: "Two Parts Talking",
    mood: { primary: "tense", score: 4 },
    themes: [],
    summary: "s",
    parts: [
      { name: "The Manager", roleCategory: "MANAGER", stance: null },
      { name: "The Critic", roleCategory: "PROTECTOR", stance: null },
    ],
    crisisDetected: false,
  },
});

const release = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(preloadedOpenerDeps).mockResolvedValue({ enabled: false, release });
  vi.mocked(chat).mockResolvedValue(
    JSON.stringify({
      relationships: [
        { sourceName: "The Manager", targetName: "The Critic", type: "protective", strength: 0.8 },
      ],
    }),
  );
});

describe("map-relationships releases its preloaded part keys", () => {
  it("after the write", async () => {
    vi.mocked(writeUnderEntryOwner).mockResolvedValue(undefined as never);

    await mapRelationshipsStage.run(ctx());

    expect(preloadedOpenerDeps).toHaveBeenCalledWith("owner", ["parts"]);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("when the write throws", async () => {
    vi.mocked(writeUnderEntryOwner).mockRejectedValue(new Error("lock lost"));

    await expect(mapRelationshipsStage.run(ctx())).rejects.toThrow("lock lost");

    expect(release).toHaveBeenCalledTimes(1);
  });
});
