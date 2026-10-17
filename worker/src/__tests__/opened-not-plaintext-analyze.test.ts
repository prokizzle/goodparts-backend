import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { sealText } from "../crypto/field.ts";
import { KeySet } from "../crypto/keyset.ts";
import { FIXED_DEK, USER_A } from "./crypto/fakes.ts";

const fixture = vi.hoisted(() => ({ keys: null as unknown }));

vi.mock("../db.ts", () => ({ sql: vi.fn(), updateEntry: vi.fn(), updateEntryForGeneration: vi.fn() }));
vi.mock("../llm.ts", () => ({ chat: vi.fn(), extractJsonObject: JSON.parse }));
vi.mock("../stages/parts-roster.ts", () => ({ withPartsRoster: vi.fn(async (system: string) => system) }));
vi.mock("../sealing/shared-keyring.ts", () => ({
  sharedKeyring: () => ({ keysFor: async () => fixture.keys }),
  resetSharedKeyringForTests: () => {},
}));
vi.mock("../sentry.ts", () => ({ captureError: vi.fn() }));

import { sql, updateEntryForGeneration } from "../db.ts";
import { chat } from "../llm.ts";
import { analyzeStage } from "../stages/analyze.ts";
import type { StageContext } from "../stages/types.ts";
import { canonicalize } from "../util.ts";

/**
 * Decision 031 (GOO-1120): analyze's roster names are opened for the model and the label logic,
 * but reconcile_part's p_name (which may become parts.name) and the label prompt's text, both
 * plaintext, carry STORED names only. Each roster row's sealed name opens to a decoy its stored
 * plaintext does not hold. Synthetic names only.
 */

const keys = KeySet.fromDek(FIXED_DEK, USER_A, 1);
fixture.keys = keys;
const DECOY = "Decoyed";
const sealedName = (text: string) => sealText(keys, { table: "parts", column: "name" }, text);

const ROSTER = [
  { id: "part-editor", name: "Plain Vigilant Editor", name_enc: sealedName(`${DECOY} Vigilant Editor`), role_category: "MANAGER", name_aliases: [], name_aliases_enc: null },
  { id: "part-critic", name: "Plain Critic", name_enc: sealedName(`${DECOY} Critic`), role_category: "MANAGER", name_aliases: [], name_aliases_enc: null },
];

const sqlMock = sql as unknown as Mock;
type Call = { query: string; values: unknown[] };
const calls = (): Call[] =>
  sqlMock.mock.calls.map((call) => ({ query: (call[0] as string[]).join("?"), values: call.slice(1) }));
const reconcileNames = () => calls().filter((c) => c.query.includes("reconcile_part")).map((c) => String(c.values[2]));
const promptTexts = () =>
  calls()
    .filter((c) => c.query.includes("insert into public.prompts"))
    .map((c) => String(c.values[1]));

const ctx = (): StageContext => ({
  entryId: "entry",
  userId: USER_A,
  attempt: 1,
  transcript: "Synthetic entry: the critic kept telling me the draft was not good enough.",
  cleanedTranscript: null,
});

function answer(name: string): string {
  return JSON.stringify({
    title: "A Long Evening",
    mood: { primary: "tense", score: 4 },
    themes: ["work"],
    summary: "You noticed a voice pushing you.",
    parts: [{ name, userLabel: "the critic", roleCategory: "MANAGER" }],
  });
}

function mockDb(roster: readonly unknown[]): void {
  sqlMock.mockImplementation((strings: unknown, ...values: unknown[]) => {
    const query = (strings as string[]).join("?");
    if (query.includes("select user_id from public.entries")) return Promise.resolve([{ user_id: USER_A }]) as never;
    if (query.includes("public.pipeline_jobs")) return Promise.resolve([{ ok: 1 }]) as never;
    if (query.includes("from public.parts") && query.includes("limit 40")) return Promise.resolve(roster) as never;
    if (query.includes("reconcile_part")) {
      // reconcile_part matches the stored canonical name, as the SQL does.
      const name = String(values[2]);
      const hit = (roster as typeof ROSTER).find((r) => canonicalize(r.name) === canonicalize(name));
      return Promise.resolve([
        { part_id: hit?.id ?? "part-new", name: hit?.name ?? name, role_category: "MANAGER", description: null },
      ]) as never;
    }
    return Promise.resolve([]) as never;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CONTENT_SEALING_ENABLED", "true");
  vi.mocked(updateEntryForGeneration).mockResolvedValue(true);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("analyze writes stored names, never opened ones", () => {
  it("passes reconcile_part the label's roster part by its stored name", async () => {
    mockDb(ROSTER);
    // The model saw the opened roster, so it folds into the opened name.
    vi.mocked(chat).mockResolvedValue(answer(`${DECOY} Vigilant Editor`));

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["Plain Critic"]);
    // The label named a roster part: no question.
    expect(promptTexts()).toEqual([]);
  });

  it("asks the label question with the folded part's stored name", async () => {
    mockDb([ROSTER[0]]);
    vi.mocked(chat).mockResolvedValue(answer(`${DECOY} Vigilant Editor`));

    await analyzeStage.run(ctx());

    expect(reconcileNames()).toEqual(["The Critic"]);
    expect(promptTexts()).toEqual(['"The Critic" and "Plain Vigilant Editor" might be the same part. Merge them?']);
  });
});
