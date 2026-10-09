import { beforeEach, describe, expect, it, vi } from "vitest";

// GOO-1040 option (b), review F1: the gate at message start does not see a delete begun mid-run, so
// every model call re-checks the account of the job it runs for (llmContext) before it is sent.
const h = vi.hoisted(() => ({ begun: false, fail: false, queries: [] as string[] }));
vi.mock("../db.ts", () => ({
  sql: vi.fn(async (strings: TemplateStringsArray) => {
    h.queries.push(strings.join("?"));
    if (h.fail) throw new Error("connection reset");
    return [{ delete_begun: h.begun }];
  }),
}));
const port = vi.hoisted(() => ({ chat: vi.fn(async () => "reply"), embed: vi.fn(async () => [0.1]) }));
vi.mock("../llm/factory.ts", () => ({ createLlmPort: () => port }));

import { chat, embed } from "../llm.ts";
import { llmContext } from "../observability.ts";
import { DeleteBegunError } from "../stages/entry-alive-fence.ts";

const OWNER = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const asJob = <T>(run: () => Promise<T>) => llmContext.run({ stage: "analyzing", userId: OWNER, origin: "entry_pipeline" }, run);

beforeEach(() => {
  vi.clearAllMocks();
  h.begun = false;
  h.fail = false;
  h.queries = [];
});

describe("no model call for an account with a begun delete", () => {
  it("refuses chat and embed under a begun delete, without calling the provider", async () => {
    h.begun = true;
    await expect(asJob(() => chat({ system: "s", user: "u" } as never))).rejects.toBeInstanceOf(DeleteBegunError);
    await expect(asJob(() => embed("text"))).rejects.toBeInstanceOf(DeleteBegunError);
    expect(port.chat).not.toHaveBeenCalled();
    expect(port.embed).not.toHaveBeenCalled();
    expect(h.queries[0]).toMatch(/deleting_at is not null/);
  });

  it("calls the provider when no delete is begun", async () => {
    expect(await asJob(() => chat({ system: "s", user: "u" } as never))).toBe("reply");
    expect(await asJob(() => embed("text"))).toEqual([0.1]);
  });

  it("fails closed when the check cannot be read", async () => {
    h.fail = true;
    await expect(asJob(() => chat({ system: "s", user: "u" } as never))).rejects.toThrow();
    expect(port.chat).not.toHaveBeenCalled();
  });

  it("does not check a call with no account (an admin job, a system call)", async () => {
    h.begun = true;
    expect(await llmContext.run({ stage: "admin:x", origin: "admin:x" }, () => embed("corpus"))).toEqual([0.1]);
    expect(await embed("outside any job")).toEqual([0.1]);
    expect(h.queries).toEqual([]);
  });
});
