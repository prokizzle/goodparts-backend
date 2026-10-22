/**
 * The vault's refusals (decision 031, step 7). Every failure the vault answers is one
 * `VaultHttpError` carrying an HTTP status and a fixed code, and the response body is only
 * `{error: code}`. The message is the code too: nothing upstream (a PostgREST message, a row,
 * a token) is ever copied into an error, so nothing can leak through a log or a response.
 */

import type { RefusalCode } from "./refusals.ts";

export type VaultErrorCode =
  | "invalid_request"
  | "not_authenticated"
  | "account_mismatch"
  | "auth_method_not_allowed"
  | "auth_unavailable"
  | "forbidden"
  | "not_found"
  | "method_not_allowed"
  | "payload_too_large"
  | "rate_limited"
  | "busy"
  | "request_timeout"
  | "gone"
  | "decrypt_failed"
  | "upstream_unavailable"
  | "upstream_rejected"
  | "internal";

export class VaultHttpError extends Error {
  readonly status: number;
  readonly code: VaultErrorCode | RefusalCode;
  /** Only for a refusal about one import entry: `entry <n>`, zero-based. Never content. */
  readonly detail: string | undefined;

  constructor(status: number, code: VaultErrorCode | RefusalCode, detail?: string) {
    super(code);
    this.name = "VaultHttpError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

/** 400 `invalid_request`: anything about the request's shape the vault will not pass on. */
export function invalidRequest(): VaultHttpError {
  return new VaultHttpError(400, "invalid_request");
}
