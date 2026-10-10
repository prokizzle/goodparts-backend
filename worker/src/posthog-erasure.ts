import { config } from "./config.ts";

// PostHog person erasure for the deletion_register drain (GOO-867).
//
// The ref is a profiles.analytics_id (GoodParts) or an app_analytics_ids.analytics_id (each
// other app, one per account and app, GOO-1017): the random distinct id the app identified
// with, never the journal uid (decision 032 in apps/goodparts). One call deletes the person that distinct
// id resolves to, with every distinct id merged into it (the anonymous ids the app aliased in)
// and the events captured before the request.
//
// PostHog deletes ASYNCHRONOUSLY. A 2xx (202 in practice) means the request was accepted and
// queued, not that the person is already gone, and there is no status endpoint to poll. So for
// this kind erased_at records an accepted deletion request, which is weaker than the Storage
// and AssemblyAI confirmations; decision 032 says so. An unknown distinct id is accepted the
// same way, which is the right answer for a person that never existed or was already deleted.
// The accepted response still carries `deletion_errors`; a non-empty list is not an accepted
// deletion, so it throws and the row is retried like any other failure.

/** Same bound as the AssemblyAI erase: one slow vendor must not hold the poll loop. */
const ERASE_TIMEOUT_MS = 15_000;

export interface PostHogErasureConfig {
  personalApiKey: string;
  projectId: string;
  apiHost: string;
}

function current(): PostHogErasureConfig {
  return config.posthog;
}

/** Whether every value the call needs is set. Read by name; set by the owner, never by us. */
export function isPostHogErasureConfigured(cfg: PostHogErasureConfig = current()): boolean {
  return !!cfg.personalApiKey.trim() && !!cfg.projectId.trim() && !!cfg.apiHost.trim();
}

/**
 * Ask PostHog to delete the person a distinct id resolves to, with its events. Resolves when
 * PostHog accepted the request; throws on anything else, so the register row keeps erased_at
 * null and is retried. The error carries the status only, never the id.
 */
export async function erasePostHogPerson(
  distinctId: string,
  cfg: PostHogErasureConfig = current(),
): Promise<void> {
  if (!isPostHogErasureConfigured(cfg)) {
    throw new Error("posthog erasure is not configured");
  }
  const host = cfg.apiHost.trim().replace(/\/+$/, "");
  const project = encodeURIComponent(cfg.projectId.trim());
  const res = await fetch(`${host}/api/projects/${project}/persons/bulk_delete/`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${cfg.personalApiKey.trim()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      distinct_ids: [distinctId],
      delete_events: true,
      delete_recordings: true,
    }),
    signal: AbortSignal.timeout(ERASE_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`posthog person delete failed: ${res.status}`);
  }
  const body = await readJsonBody(res);
  const errors = (body as { deletion_errors?: unknown } | null)?.deletion_errors;
  if (Array.isArray(errors) && errors.length > 0) {
    // Status only: the errors may echo the distinct id.
    throw new Error(`posthog person delete reported errors: ${res.status}`);
  }
}

/** The response's JSON, or null when there is none to read. Never throws. */
export async function readJsonBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}
