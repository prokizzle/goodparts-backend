import { AwsJsonError } from "../crypto/aws-json.ts";

/**
 * What a sealing failure may say about itself: its class, and an AWS type or SQLSTATE. Never a
 * message: a KMS or Postgres message can quote what it was given.
 */
export function failureCode(err: unknown): string {
  if (err instanceof AwsJsonError) return `${err.name}:${err.type ?? err.status}`;
  const code = (err as { code?: unknown } | null)?.code;
  const name = err instanceof Error ? err.name : "unknown";
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `${name}:${code}` : name;
}
