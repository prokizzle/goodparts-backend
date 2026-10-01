import { config } from "./config.ts";
import { readJsonBody } from "./posthog-erasure.ts";

// RevenueCat customer erasure for the deletion_register drain (GOO-867).
//
// The ref is the RevenueCat app_user_id, which is the journal uid: the app logs in with it and
// web billing creates customers under it (decision 032 keeps it that way, because it is the
// webhook's join key). DELETE /v1/subscribers/{app_user_id} removes the customer and its
// attributes, including the email web billing sent.
//
// It cancels nothing. A subscription lives at Apple, Google or Stripe, and deleting the
// RevenueCat customer leaves it billing; the delete-account copy has to tell people to cancel
// first. A webhook that arrives for the deleted customer afterwards is already tolerated
// (GOO-764).

const REVENUECAT_API = "https://api.revenuecat.com";

/** Same bound as the AssemblyAI erase: one slow vendor must not hold the poll loop. */
const ERASE_TIMEOUT_MS = 15_000;

/** Whether the secret API key is set. Read by name; set by the owner, never by us. */
export function isRevenueCatErasureConfigured(apiKey: string = config.revenueCatSecretApiKey): boolean {
  return !!apiKey.trim();
}

/**
 * Delete a RevenueCat customer. Resolves on a 2xx, and on a 404, because a customer that is
 * not there is the end state being asked for (an anonymous account that never reached the
 * paywall may never have been created). Throws on anything else, and on a 200 whose body says
 * `deleted: false`; the error carries the status only, never the app_user_id.
 */
export async function eraseRevenueCatSubscriber(
  appUserId: string,
  apiKey: string = config.revenueCatSecretApiKey,
): Promise<void> {
  if (!isRevenueCatErasureConfigured(apiKey)) {
    throw new Error("revenuecat erasure is not configured");
  }
  const res = await fetch(`${REVENUECAT_API}/v1/subscribers/${encodeURIComponent(appUserId)}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${apiKey.trim()}` },
    signal: AbortSignal.timeout(ERASE_TIMEOUT_MS),
  });
  if (res.status === 404) return;
  if (!res.ok) {
    throw new Error(`revenuecat subscriber delete failed: ${res.status}`);
  }
  // The 200 body's `deleted` is documented as whether the delete request was accepted.
  const body = await readJsonBody(res);
  if ((body as { deleted?: unknown } | null)?.deleted === false) {
    throw new Error(`revenuecat subscriber delete not accepted: ${res.status}`);
  }
}
