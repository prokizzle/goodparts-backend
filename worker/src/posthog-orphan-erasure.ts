import { config } from "./config.ts";
import { isPostHogErasureConfigured, readJsonBody, type PostHogErasureConfig } from "./posthog-erasure.ts";
import { VendorErasureError, parseRetryAfterMs, type ErasureDisposition } from "./vendor-erasure-error.ts";

// Conditional PostHog erasure for an anonymous account an operator swept (GOO-882,
// 20261001000006).
//
// The ref is the swept account's analytics id. The app may have aliased it into an account it
// later signed in to, so the person it resolves to can be a live account's merged person. The
// drain therefore looks the person up first and deletes it only when none of its distinct ids
// is OWNED: a live profile's analytics id, or one kept against a live destination
// (public.analytics_ids_owned, which the caller passes in as `isOwned`). An owned person is
// left alone and the row settles as covered, because the owner's own deletion will erase it.
//
// It deletes by person uuid, not by distinct id, so the person deleted is the one inspected: a
// merge landing between the lookup and the delete could re-resolve a distinct id to someone
// else. Anything unexpected in the lookup (several people, no uuid, a person too merged to
// judge) is a plain Error, which charges the row an attempt and deletes nothing: deleting a
// live person cannot be undone, so doubt resolves to "don't".
//
// The lookup needs the key's person:read scope as well as the delete's person:write. Without
// it PostHog answers 403, which suspends this kind alone (the `config` disposition) and charges
// no row; posthog_person keeps draining.

/** Same bound as the other vendor calls: one slow vendor must not hold the poll loop. */
const CALL_TIMEOUT_MS = 15_000;

/**
 * A person merged from this many distinct ids or more is not judged. Ours are one analytics id
 * plus a device id or two; a person past this was built by something we did not anticipate, and
 * the list may be truncated, so an absent owner could not be proven.
 */
export const ORPHAN_DISTINCT_ID_CAP = 100;

export type OrphanErasureOutcome = "erased" | "absent" | "covered";

export interface PostHogPerson {
  uuid: string;
  distinctIds: string[];
}

function current(): PostHogErasureConfig {
  return config.posthog;
}

/** The drain's answer to a non-2xx status: the same mapping as RevenueCat's (GOO-883). */
export function postHogDisposition(status: number): ErasureDisposition {
  if (status === 401 || status === 403) return "config";
  if (status === 429 || status === 423 || status >= 500) return "transient";
  return "permanent";
}

function base(cfg: PostHogErasureConfig): string {
  if (!isPostHogErasureConfigured(cfg)) {
    throw new Error("posthog erasure is not configured");
  }
  const host = cfg.apiHost.trim().replace(/\/+$/, "");
  return `${host}/api/projects/${encodeURIComponent(cfg.projectId.trim())}/persons`;
}

/** A VendorErasureError carrying the status only: never the id, the key or the body. */
async function failure(res: Response, what: string): Promise<VendorErasureError> {
  await res.body?.cancel().catch(() => {});
  const disposition = postHogDisposition(res.status);
  const retryAfterMs =
    disposition === "transient" ? parseRetryAfterMs(res.headers?.get("retry-after")) : undefined;
  return new VendorErasureError(`posthog person ${what} failed: ${res.status}`, disposition, res.status, retryAfterMs);
}

function parsePerson(body: unknown): PostHogPerson | null {
  const results = (body as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) throw new Error("posthog person lookup returned no results list");
  if (results.length === 0) return null;
  if (results.length > 1) throw new Error(`posthog person lookup matched ${results.length} people`);
  const person = results[0] as { uuid?: unknown; distinct_ids?: unknown } | null;
  const uuid = person?.uuid;
  const ids = person?.distinct_ids;
  if (typeof uuid !== "string" || uuid.trim() === "") {
    throw new Error("posthog person lookup returned no uuid");
  }
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
    throw new Error("posthog person lookup returned no distinct ids");
  }
  return { uuid, distinctIds: ids as string[] };
}

/**
 * The person a distinct id resolves to, or null when there is none. Throws a
 * VendorErasureError on a non-2xx, and a plain Error on an answer it cannot judge.
 */
export async function findPostHogPerson(
  distinctId: string,
  cfg: PostHogErasureConfig = current(),
): Promise<PostHogPerson | null> {
  const url = `${base(cfg)}/?distinct_id=${encodeURIComponent(distinctId)}`;
  const res = await fetch(url, {
    method: "GET",
    headers: { authorization: `Bearer ${cfg.personalApiKey.trim()}` },
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (!res.ok) throw await failure(res, "lookup");
  return parsePerson(await readJsonBody(res));
}

/**
 * Ask PostHog to delete exactly one person, by uuid, with its events and recordings. Returns
 * false when PostHog reports it found no such person (merged away since the lookup), true
 * otherwise, including when the response carries no count.
 */
export async function deletePostHogPersonByUuid(
  uuid: string,
  cfg: PostHogErasureConfig = current(),
): Promise<boolean> {
  const res = await fetch(`${base(cfg)}/bulk_delete/`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${cfg.personalApiKey.trim()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ids: [uuid], delete_events: true, delete_recordings: true }),
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (!res.ok) throw await failure(res, "delete");
  const body = (await readJsonBody(res)) as { deletion_errors?: unknown; persons_found?: unknown } | null;
  const errors = body?.deletion_errors;
  if (Array.isArray(errors) && errors.length > 0) {
    // Status only: the errors may echo the person.
    throw new Error(`posthog person delete reported errors: ${res.status}`);
  }
  return body?.persons_found !== 0;
}

/**
 * Delete the person `distinctId` resolves to if nothing live owns it.
 *
 * - `absent`: no person answers to the id; there is nothing to delete.
 * - `covered`: one of its distinct ids is owned; it is left for the owner's deletion.
 * - `erased`: PostHog accepted the delete (asynchronous, like posthog_person's).
 *
 * A person merged away between the lookup and the delete is reported by PostHog as not found;
 * that settles as `absent`, since nothing was deleted.
 */
export async function erasePostHogPersonIfOrphan(
  distinctId: string,
  isOwned: (ids: string[]) => Promise<boolean>,
  cfg: PostHogErasureConfig = current(),
): Promise<OrphanErasureOutcome> {
  const person = await findPostHogPerson(distinctId, cfg);
  if (person === null) return "absent";
  if (person.distinctIds.length >= ORPHAN_DISTINCT_ID_CAP) {
    throw new Error(`posthog person too merged to judge: ${person.distinctIds.length} distinct ids`);
  }
  const wanted = distinctId.trim().toLowerCase();
  if (!person.distinctIds.some((id) => id.trim().toLowerCase() === wanted)) {
    throw new Error("posthog person lookup returned a person without the swept id");
  }
  if (await isOwned(person.distinctIds)) return "covered";
  const found = await deletePostHogPersonByUuid(person.uuid, cfg);
  return found ? "erased" : "absent";
}
