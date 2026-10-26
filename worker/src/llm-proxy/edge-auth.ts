/**
 * The edge's authorization (goodparts-2td, review of #1207): proof that a call to the LLM proxy
 * comes from one of the three GoodParts edge functions, after that function's own gates passed.
 *
 * Why an HMAC and not the gates themselves at the proxy: the collection and withdrawal gates,
 * recall-answer's daily quota and the record_edge_llm_call usage rows are owned by the edges and
 * already tested there. Re-implementing them in the worker would be a second copy to keep in step
 * with the first, and the two would drift. A user's own Supabase session, which any signed-in
 * GoodParts user holds, must not be enough to reach Bedrock with an arbitrary prompt; the HMAC is
 * what the edge adds once it has decided the call may go.
 *
 * The edge signs, with HMAC-SHA256 under LLM_PROXY_EDGE_SECRET (shared by the edges and the
 * worker, nowhere else):
 *
 *   v1.<sub>.<modelId>.<sha256 of the body's UTF-8 bytes, lowercase hex>.<expiry, unix seconds>
 *
 * and sends `x-goodparts-edge-auth: v1.<expiry>.<signature, lowercase hex>`. The worker binds
 * `sub` to the caller's verified JWT and `modelId` to the path, hashes the body it actually read,
 * and compares in constant time. The expiry is at most EDGE_AUTH_MAX_AGE_SECONDS ahead and not
 * past, so a captured header is good for one minute at most, for that body, that model and that
 * caller's token only.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const EDGE_AUTH_HEADER = "x-goodparts-edge-auth";

/** How far ahead an expiry may be: the edges sign just before they send. */
export const EDGE_AUTH_MAX_AGE_SECONDS = 60;

/** The smallest secret accepted: 32 bytes of entropy, as `openssl rand -hex 32` makes. */
export const EDGE_SECRET_MIN_LENGTH = 32;

const HEADER = /^v1\.(\d{1,12})\.([0-9a-f]{64})$/;

export type EdgeAuthHead =
  | { readonly ok: true; readonly expiry: number; readonly signature: Buffer }
  | { readonly ok: false; readonly code: "edge_auth_required" | "edge_auth_invalid" };

/**
 * The header's shape and expiry, read before the body: a missing header is refused at once, and
 * so is a malformed or expired one. The signature itself needs the body (verifyEdgeSignature).
 */
export function readEdgeAuth(header: string | string[] | undefined, nowMs: number): EdgeAuthHead {
  if (header === undefined) return { ok: false, code: "edge_auth_required" };
  if (Array.isArray(header)) return { ok: false, code: "edge_auth_invalid" };
  const match = HEADER.exec(header);
  if (!match) return { ok: false, code: "edge_auth_invalid" };
  const expiry = Number(match[1]);
  const nowSeconds = Math.floor(nowMs / 1000);
  if (expiry < nowSeconds || expiry > nowSeconds + EDGE_AUTH_MAX_AGE_SECONDS) return { ok: false, code: "edge_auth_invalid" };
  return { ok: true, expiry, signature: Buffer.from(match[2]!, "hex") };
}

export function edgeAuthMessage(sub: string, modelId: string, body: string, expiry: number): string {
  const digest = createHash("sha256").update(body, "utf8").digest("hex");
  return `v1.${sub}.${modelId}.${digest}.${expiry}`;
}

/** The signature the edge must have sent for this caller, model, body and expiry. */
export function edgeSignature(secret: string, sub: string, modelId: string, body: string, expiry: number): Buffer {
  return createHmac("sha256", secret).update(edgeAuthMessage(sub, modelId, body, expiry), "utf8").digest();
}

/** Constant-time: a wrong signature takes as long to refuse as a nearly right one. */
export function verifyEdgeSignature(
  secret: string,
  head: Extract<EdgeAuthHead, { ok: true }>,
  sub: string,
  modelId: string,
  body: string,
): boolean {
  const expected = edgeSignature(secret, sub, modelId, body, head.expiry);
  return expected.length === head.signature.length && timingSafeEqual(expected, head.signature);
}
