import { afterEach, describe, expect, it, vi } from "vitest";
import { erasePostHogPerson, isPostHogErasureConfigured } from "../posthog-erasure.ts";

const CFG = {
  personalApiKey: "phx_test",
  projectId: "12345",
  apiHost: "https://us.posthog.com/",
};
const DISTINCT_ID = "0b6f1f5e-1d0c-4c55-9e43-6c7f0f1a2b3c";

const status = (code: number) => ({ ok: code >= 200 && code < 300, status: code });

afterEach(() => vi.unstubAllGlobals());

describe("isPostHogErasureConfigured", () => {
  it("needs the key, the project and the API host", () => {
    expect(isPostHogErasureConfigured(CFG)).toBe(true);
    expect(isPostHogErasureConfigured({ ...CFG, personalApiKey: " " })).toBe(false);
    expect(isPostHogErasureConfigured({ ...CFG, projectId: "" })).toBe(false);
    expect(isPostHogErasureConfigured({ ...CFG, apiHost: "" })).toBe(false);
  });

  it("is unconfigured in the default test env", () => {
    expect(isPostHogErasureConfigured()).toBe(false);
  });
});

describe("erasePostHogPerson", () => {
  it("bulk-deletes the person by distinct id, with its events", async () => {
    const fetchMock = vi.fn().mockResolvedValue(status(202));
    vi.stubGlobal("fetch", fetchMock);

    await erasePostHogPerson(DISTINCT_ID, CFG);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe("https://us.posthog.com/api/projects/12345/persons/bulk_delete/");
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer phx_test");
    expect(JSON.parse(init.body as string)).toEqual({
      distinct_ids: [DISTINCT_ID],
      delete_events: true,
      delete_recordings: true,
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("treats any 2xx as an accepted deletion", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(status(200)));
    await expect(erasePostHogPerson(DISTINCT_ID, CFG)).resolves.toBeUndefined();
  });

  it("throws when the accepted response reports a deletion error", async () => {
    const res = { ...status(202), json: async () => ({ persons_found: 1, deletion_errors: ["boom"] }) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(res));
    const err = await erasePostHogPerson(DISTINCT_ID, CFG).catch((e: Error) => e);
    expect((err as Error).message).toBe("posthog person delete reported errors: 202");
    expect((err as Error).message).not.toContain(DISTINCT_ID);
  });

  it("accepts a 2xx whose body lists no deletion errors, or is not JSON", async () => {
    const clean = { ...status(202), json: async () => ({ persons_found: 0, deletion_errors: [] }) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(clean));
    await expect(erasePostHogPerson(DISTINCT_ID, CFG)).resolves.toBeUndefined();
    const notJson = { ...status(202), json: async () => { throw new SyntaxError("bad json"); } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(notJson));
    await expect(erasePostHogPerson(DISTINCT_ID, CFG)).resolves.toBeUndefined();
  });

  it.each([400, 401, 403, 404, 429, 500])("throws on %i without naming the distinct id", async (code) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(status(code)));
    const err = await erasePostHogPerson(DISTINCT_ID, CFG).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(`posthog person delete failed: ${code}`);
    expect((err as Error).message).not.toContain(DISTINCT_ID);
  });

  it("propagates a timeout, so the row is retried", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError")));
    await expect(erasePostHogPerson(DISTINCT_ID, CFG)).rejects.toThrow("timed out");
  });

  it("refuses to send anything when unconfigured", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(erasePostHogPerson(DISTINCT_ID, { ...CFG, personalApiKey: "" })).rejects.toThrow(
      "not configured",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
