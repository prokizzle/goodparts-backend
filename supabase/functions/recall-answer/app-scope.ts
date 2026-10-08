// Which app's session may call this function (GOO-856, decision 022).
//
// One copy per function (decision 010: an edge function never imports from another). The four
// copies — transcribe, embed-query, recall-answer and suggest-part-names — are byte-identical,
// and recall-answer's suite fails if they drift. Change one, change all four.
//
// The custom access token hook stamps a top-level `app` claim from the session's server-side
// binding. These four functions serve GoodParts alone, so a token stamped for any other app is
// refused before any read or provider call. A token with no `app` passes: the claim is
// report-only until GOO-857 enforces, exactly as private.require_app treats a null claim.
//
// The claim is read from the same bearer token the function has already verified with
// auth.getUser() (the client forwards this header, so it is the token GoTrue accepted). The
// payload is only decoded here, never trusted on its own: call this after getUser succeeds.
// A payload that cannot be read is refused, never treated as "no claim".

/** The apps whose sessions may call this function. */
export const ALLOWED_APPS: readonly string[] = ['goodparts'];

/** The error body for a session bound to another app. */
export const APP_NOT_ALLOWED = 'app_not_allowed';

type Claim = { ok: true; app: string | null } | { ok: false };

function decodeSegment(segment: string): unknown {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

/**
 * The `app` claim of the bearer token in an Authorization header: null when the claim is absent
 * or JSON null (as `auth.jwt() ->> 'app'` reads it), `ok: false` when the header is not a bearer
 * JWT with an object payload.
 */
export function appClaimFrom(authHeader: string | null): Claim {
  const match = /^Bearer\s+([^.\s]+)\.([^.\s]+)\.([^.\s]*)$/i.exec(authHeader ?? '');
  if (!match) return { ok: false };
  let payload: unknown;
  try {
    payload = decodeSegment(match[2]);
  } catch {
    return { ok: false };
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return { ok: false };
  const app = (payload as Record<string, unknown>).app;
  if (app === undefined || app === null) return { ok: true, app: null };
  // A non-string claim is text to `->>`, and no allowed app is anything but a string.
  return { ok: true, app: typeof app === 'string' ? app : JSON.stringify(app) };
}

/** True when the verified token may call this function: no `app` claim, or an allowed one. */
export function appAllowed(authHeader: string | null): boolean {
  const claim = appClaimFrom(authHeader);
  if (!claim.ok) return false;
  return claim.app === null || ALLOWED_APPS.includes(claim.app);
}
