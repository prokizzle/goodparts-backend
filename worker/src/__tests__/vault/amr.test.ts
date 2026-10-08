import { describe, expect, it } from "vitest";
import { AMR_ALLOWED, AMR_DENIED, isAmrAllowed } from "../../vault/amr.ts";

/**
 * Every string GoTrue's `AuthenticationMethod.String()` can return, copied from
 * supabase/auth internal/models/factor.go at ce9a8eee0cc042be8c7a42981a7ddae631e41d91.
 * If GoTrue adds a method, it lands in neither list and is refused until someone decides.
 */
const GOTRUE_METHODS = [
  "oauth",
  "password",
  "otp",
  "totp",
  "recovery",
  "invite",
  "sso/saml",
  "magiclink",
  "email/signup",
  "email_change",
  "token_refresh",
  "anonymous",
  "mfa/phone",
  "mfa/webauthn",
  "mfa/recovery_code",
  "web3",
  "oauth_provider/authorization_code",
  "passkey",
];

const at = (method: unknown) => ({ method, timestamp: 1_790_000_000 });

describe("amr allowlist (decision 031 item 6)", () => {
  it("allows exactly anonymous sign-in and the id_token grant's method", () => {
    expect([...AMR_ALLOWED].sort()).toEqual(["anonymous", "oauth"]);
  });

  it("classifies every GoTrue method exactly once", () => {
    for (const method of GOTRUE_METHODS) {
      const allowed = (AMR_ALLOWED as readonly string[]).includes(method);
      const denied = (AMR_DENIED as readonly string[]).includes(method);
      expect(allowed !== denied, method).toBe(true);
    }
    expect(new Set([...AMR_ALLOWED, ...AMR_DENIED])).toEqual(new Set(GOTRUE_METHODS));
  });

  it.each(["password", "otp", "magiclink", "recovery"])("names %s in the denylist explicitly", (method) => {
    expect(AMR_DENIED).toContain(method);
  });

  it.each([["anonymous"], ["oauth"], ["anonymous", "oauth"]])("accepts %s", (...methods: string[]) => {
    expect(isAmrAllowed(methods.map(at))).toBe(true);
  });

  it.each(GOTRUE_METHODS.filter((m) => m !== "anonymous" && m !== "oauth"))("refuses %s on its own", (method) => {
    expect(isAmrAllowed([at(method)])).toBe(false);
  });

  it.each(["password", "otp", "magiclink", "recovery", "totp", "sso/saml"])(
    "refuses %s even alongside an allowed method",
    (method) => {
      expect(isAmrAllowed([at("oauth"), at(method)])).toBe(false);
      expect(isAmrAllowed([at(method), at("anonymous")])).toBe(false);
    },
  );

  it("refuses an unknown method, and near-misses of allowed ones", () => {
    for (const method of ["github", "OAUTH", "Anonymous", "oauth ", "", "oauth/apple", "__proto__", "constructor"]) {
      expect(isAmrAllowed([at(method)]), method).toBe(false);
    }
  });

  it("refuses a missing, empty or malformed amr", () => {
    const malformed: unknown[] = [
      undefined,
      null,
      [],
      "anonymous",
      ["anonymous"],
      [{ method: "anonymous" }],
      [{ timestamp: 1 }],
      [{ method: "anonymous", timestamp: "1" }],
      [{ method: "anonymous", timestamp: 1.5 }],
      [{ method: "anonymous", timestamp: -1 }],
      [{ method: 7, timestamp: 1 }],
      [null],
      [[]],
      { 0: at("anonymous"), length: 1 },
    ];
    for (const amr of malformed) expect(isAmrAllowed(amr), JSON.stringify(amr)).toBe(false);
  });

  it("allows an SSO-style provider field only alongside an allowed method", () => {
    expect(isAmrAllowed([{ method: "oauth", timestamp: 1, provider: "apple" }])).toBe(true);
  });
});
