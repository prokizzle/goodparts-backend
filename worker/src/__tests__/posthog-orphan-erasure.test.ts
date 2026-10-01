import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ORPHAN_DISTINCT_ID_CAP,
  deletePostHogPersonByUuid,
  erasePostHogPersonIfOrphan,
  findPostHogPerson,
  postHogDisposition,
} from "../posthog-orphan-erasure.ts";
import { VendorErasureError } from "../vendor-erasure-error.ts";

const CFG = {
  personalApiKey: "phx_test",
  projectId: "12345",
  apiHost: "https://us.posthog.com/",
};
const SWEPT = "0b6f1f5e-1d0c-4c55-9e43-6c7f0f1a2b3c";
const DEVICE = "0190f0a1-7c1d-7e4f-a000-device000001";
const LIVE = "9d2c6f3a-5b4e-4a1d-8c7b-6e5f4d3c2b1a";
const PERSON_UUID = "01918a2b-3c4d-7e5f-8a9b-0c1d2e3f4a5b";

type Init = RequestInit & { headers: Record<string, string> };

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    body: { cancel: async () => {} },
  };
}

const found = (distinctIds: string[], uuid: string | undefined = PERSON_UUID) =>
  json(200, { results: [{ id: 7, uuid, distinct_ids: distinctIds }] });

const accepted = () =>
  json(202, { persons_found: 1, persons_queued_for_deletion: 1, deletion_errors: [] });

afterEach(() => vi.unstubAllGlobals());

describe("findPostHogPerson", () => {
  it("looks the person up by encoded distinct id, with the Bearer key and a timeout", async () => {
    const fetchMock = vi.fn().mockResolvedValue(found([SWEPT]));
    vi.stubGlobal("fetch", fetchMock);

    expect(await findPostHogPerson("a b&c", CFG)).toEqual({ uuid: PERSON_UUID, distinctIds: [SWEPT] });

    const [url, init] = fetchMock.mock.calls[0] as [string, Init];
    expect(url).toBe("https://us.posthog.com/api/projects/12345/persons/?distinct_id=a%20b%26c");
    expect(init.method).toBe("GET");
    expect(init.headers.authorization).toBe("Bearer phx_test");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns null when no person answers to the id", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(200, { results: [] })));
    expect(await findPostHogPerson(SWEPT, CFG)).toBeNull();
  });

  it.each([
    ["more than one person", { results: [{ uuid: "a", distinct_ids: [] }, { uuid: "b", distinct_ids: [] }] }],
    ["no uuid", { results: [{ id: 7, distinct_ids: [SWEPT] }] }],
    ["no distinct_ids", { results: [{ uuid: PERSON_UUID }] }],
    ["a non-string distinct id", { results: [{ uuid: PERSON_UUID, distinct_ids: [SWEPT, 7] }] }],
    ["no results array", { next: null }],
    ["no body", null],
  ])("refuses an answer with %s, without naming the id", async (_label, body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(200, body)));
    const err = await findPostHogPerson(SWEPT, CFG).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(VendorErasureError);
    expect((err as Error).message).not.toContain(SWEPT);
  });

  it.each([
    [401, "config"],
    [403, "config"],
    [429, "transient"],
    [423, "transient"],
    [503, "transient"],
    [400, "permanent"],
    [404, "permanent"],
  ] as const)("answers a %i with the %s disposition", async (status, disposition) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(status, {}, { "retry-after": "7" })));
    const err = await findPostHogPerson(SWEPT, CFG).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VendorErasureError);
    expect((err as VendorErasureError).disposition).toBe(disposition);
    expect((err as VendorErasureError).status).toBe(status);
    expect((err as VendorErasureError).retryAfterMs).toBe(disposition === "transient" ? 7000 : undefined);
    expect((err as Error).message).toBe(`posthog person lookup failed: ${status}`);
  });

  it("refuses to send anything when unconfigured", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(findPostHogPerson(SWEPT, { ...CFG, projectId: " " })).rejects.toThrow("not configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("deletePostHogPersonByUuid", () => {
  it("bulk-deletes exactly that person by uuid, with its events and recordings", async () => {
    const fetchMock = vi.fn().mockResolvedValue(accepted());
    vi.stubGlobal("fetch", fetchMock);

    await deletePostHogPersonByUuid(PERSON_UUID, CFG);

    const [url, init] = fetchMock.mock.calls[0] as [string, Init];
    expect(url).toBe("https://us.posthog.com/api/projects/12345/persons/bulk_delete/");
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer phx_test");
    expect(JSON.parse(init.body as string)).toEqual({
      ids: [PERSON_UUID],
      delete_events: true,
      delete_recordings: true,
    });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("throws when the accepted response reports a deletion error", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(202, { deletion_errors: [{ id: PERSON_UUID }] })));
    const err = await deletePostHogPersonByUuid(PERSON_UUID, CFG).catch((e: Error) => e);
    expect((err as Error).message).toBe("posthog person delete reported errors: 202");
    expect(err).not.toBeInstanceOf(VendorErasureError);
  });

  it.each([
    [403, "config"],
    [429, "transient"],
    [500, "transient"],
    [400, "permanent"],
  ] as const)("answers a %i with the %s disposition", async (status, disposition) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(status, {})));
    const err = await deletePostHogPersonByUuid(PERSON_UUID, CFG).catch((e: unknown) => e);
    expect((err as VendorErasureError).disposition).toBe(disposition);
    expect((err as Error).message).toBe(`posthog person delete failed: ${status}`);
  });
});

describe("erasePostHogPersonIfOrphan", () => {
  it("deletes a person whose every distinct id is anonymous", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(found([SWEPT, DEVICE])).mockResolvedValueOnce(accepted());
    vi.stubGlobal("fetch", fetchMock);
    const isOwned = vi.fn(async () => false);

    expect(await erasePostHogPersonIfOrphan(SWEPT, isOwned, CFG)).toBe("erased");

    expect(isOwned).toHaveBeenCalledWith([SWEPT, DEVICE]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [, init] = fetchMock.mock.calls[1] as [string, Init];
    expect(JSON.parse(init.body as string).ids).toEqual([PERSON_UUID]);
  });

  it("leaves a person that answers to a live account alone, and calls it covered", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(found([SWEPT, LIVE]));
    vi.stubGlobal("fetch", fetchMock);

    expect(await erasePostHogPersonIfOrphan(SWEPT, async (ids) => ids.includes(LIVE), CFG)).toBe("covered");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("settles as absent when the person was merged away before the delete found it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(found([SWEPT, DEVICE]))
      .mockResolvedValueOnce(json(202, { persons_found: 0, persons_queued_for_deletion: 0, deletion_errors: [] }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await erasePostHogPersonIfOrphan(SWEPT, async () => false, CFG)).toBe("absent");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("still calls it erased when the delete response does not report a count", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(found([SWEPT])).mockResolvedValueOnce(json(202, {}));
    vi.stubGlobal("fetch", fetchMock);

    expect(await erasePostHogPersonIfOrphan(SWEPT, async () => false, CFG)).toBe("erased");
  });

  it("settles as absent when no person answers, deleting nothing", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json(200, { results: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const isOwned = vi.fn(async () => false);

    expect(await erasePostHogPersonIfOrphan(SWEPT, isOwned, CFG)).toBe("absent");
    expect(isOwned).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses to delete a person merged past the sanity cap", async () => {
    const ids = Array.from({ length: ORPHAN_DISTINCT_ID_CAP }, (_, i) => `device-${i}`);
    const fetchMock = vi.fn().mockResolvedValueOnce(found([SWEPT, ...ids.slice(1)]));
    vi.stubGlobal("fetch", fetchMock);
    const isOwned = vi.fn(async () => false);

    const err = await erasePostHogPersonIfOrphan(SWEPT, isOwned, CFG).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(VendorErasureError);
    expect((err as Error).message).not.toContain(SWEPT);
    expect(isOwned).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses to delete a person whose distinct ids do not include the swept id", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(found([DEVICE]));
    vi.stubGlobal("fetch", fetchMock);

    const err = await erasePostHogPersonIfOrphan(SWEPT, async () => false, CFG).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain(SWEPT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("deletes nothing when the ownership check fails", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(found([SWEPT]));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      erasePostHogPersonIfOrphan(SWEPT, async () => Promise.reject(new Error("db down")), CFG),
    ).rejects.toThrow("db down");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("passes a refused lookup on as its disposition, deleting nothing", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(json(403, {}));
    vi.stubGlobal("fetch", fetchMock);

    const err = await erasePostHogPersonIfOrphan(SWEPT, async () => false, CFG).catch((e: unknown) => e);
    expect((err as VendorErasureError).disposition).toBe("config");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("postHogDisposition", () => {
  it("maps statuses the way the RevenueCat helper does", () => {
    expect(postHogDisposition(401)).toBe("config");
    expect(postHogDisposition(403)).toBe("config");
    expect(postHogDisposition(429)).toBe("transient");
    expect(postHogDisposition(423)).toBe("transient");
    expect(postHogDisposition(502)).toBe("transient");
    expect(postHogDisposition(400)).toBe("permanent");
  });
});
