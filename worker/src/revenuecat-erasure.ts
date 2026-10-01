import { config, type RevenueCatErasureConfig } from "./config.ts";
import { VendorErasureError, parseRetryAfterMs, type ErasureDisposition } from "./vendor-erasure-error.ts";

// RevenueCat customer erasure for the deletion_register drain (GOO-867, moved to v2 in GOO-883).
//
// The ref is the RevenueCat app_user_id, which is the journal uid: the app logs in with it and
// web billing creates customers under it (decision 032 keeps it that way, because it is the
// webhook's join key). A v2 customer id IS the app_user_id, so
// DELETE /v2/projects/{project_id}/customers/{app_user_id} removes the customer and its
// attributes, including the email web billing sent, across every app in the project.
// RevenueCat no longer issues v1 secret keys, and a v2 key is refused on v1 paths (403, code
// 7723), which is why the v1 subscriber delete had to go.
//
// RevenueCat deletes asynchronously: a 200 means the deletion was queued. For this kind
// erased_at therefore records an accepted deletion request, as it does for PostHog.
//
// It cancels nothing at Apple or Google. A store subscription keeps billing after the customer
// is gone; the delete-account copy has to tell people to cancel first. (RevenueCat Billing web
// subscriptions are cancelled by the delete.) A webhook that arrives for the deleted customer
// afterwards is already tolerated (GOO-764).

const REVENUECAT_API = "https://api.revenuecat.com";

/** Same bound as the AssemblyAI erase: one slow vendor must not hold the poll loop. */
const ERASE_TIMEOUT_MS = 15_000;

function current(): RevenueCatErasureConfig {
  return config.revenueCat;
}

/**
 * Whether the v2 key and project id are both set. config.ts has already refused a key without
 * a well-formed project id at boot; this only tells "configured" from "off".
 */
export function isRevenueCatErasureConfigured(cfg: RevenueCatErasureConfig = current()): boolean {
  return !!cfg.secretApiKey.trim() && !!cfg.projectId.trim();
}

/** The drain's answer to a non-2xx, non-404 status. See ErasureDisposition. */
export function revenueCatDisposition(status: number): ErasureDisposition {
  if (status === 401 || status === 403) return "config";
  // 423 is documented as a clash with a request still in progress, safe to retry.
  if (status === 429 || status === 423 || status >= 500) return "transient";
  return "permanent";
}

/**
 * Delete a RevenueCat customer. Resolves on a 2xx, and on a 404, because a customer that is
 * not there is the end state being asked for (an anonymous account that never reached the
 * paywall may never have been created, and a repeat delete finds nothing). Throws a
 * VendorErasureError on any other status. The error carries the status only: never the
 * app_user_id, the key, or the response body, which is not read at all.
 */
export async function eraseRevenueCatSubscriber(
  appUserId: string,
  cfg: RevenueCatErasureConfig = current(),
): Promise<void> {
  if (!isRevenueCatErasureConfigured(cfg)) {
    throw new Error("revenuecat erasure is not configured");
  }
  const projectId = encodeURIComponent(cfg.projectId.trim());
  const customerId = encodeURIComponent(appUserId);
  const res = await fetch(`${REVENUECAT_API}/v2/projects/${projectId}/customers/${customerId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${cfg.secretApiKey.trim()}` },
    signal: AbortSignal.timeout(ERASE_TIMEOUT_MS),
  });
  // The body is never read (it is neither needed nor safe to log); release the socket.
  await res.body?.cancel().catch(() => {});
  if (res.ok || res.status === 404) return;
  const disposition = revenueCatDisposition(res.status);
  const retryAfterMs =
    disposition === "transient" ? parseRetryAfterMs(res.headers?.get("retry-after")) : undefined;
  throw new VendorErasureError(
    `revenuecat customer delete failed: ${res.status}`,
    disposition,
    res.status,
    retryAfterMs,
  );
}
