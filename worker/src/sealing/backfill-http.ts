import { isUuid } from "../util.ts";
import { BACKFILL_DEFAULT_USERS, BACKFILL_MAX_USERS, type BackfillOptions, type BackfillResult } from "./backfill.ts";
import type { PendingTableCount } from "./sealer.ts";

/**
 * `POST /admin/backfill-encrypt` (decision 031 step 8, GOO-1029), behind the admin secret like the
 * other admin backfills. index.ts authorizes and reads the body; this decides the answer.
 *
 * Body, all optional: `{"dry_run": true}` for pending counts per table, sealing nothing and
 * fetching no key; otherwise `{"after": "<uuid>", "users": 1..100}` to seal the next page of users.
 * Anything else is refused: a write this broad should not run on a guessed argument.
 *
 * Sealing runs only while CONTENT_SEALING_ENABLED is "true" (hook.ts); a dry run answers either way,
 * so the runbook can size the work before the switch goes on.
 */

export interface BackfillHttpDeps {
  readonly enabled: boolean;
  readonly run: (options: BackfillOptions) => Promise<BackfillResult>;
  readonly counts: () => Promise<readonly PendingTableCount[]>;
}

export interface HttpAnswer {
  readonly status: number;
  readonly body: string;
}

type Parsed = { readonly dryRun: true } | { readonly dryRun: false; readonly options: BackfillOptions } | null;

const KEYS = new Set(["dry_run", "after", "users"]);

function parse(body: string): Parsed {
  if (body.trim() === "") return { dryRun: false, options: { after: null, users: BACKFILL_DEFAULT_USERS } };
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Object.keys(record).every((k) => KEYS.has(k))) return null;

  const { dry_run: dryRun, after = null, users = BACKFILL_DEFAULT_USERS } = record;
  if (dryRun !== undefined && typeof dryRun !== "boolean") return null;
  if (after !== null && !(typeof after === "string" && isUuid(after))) return null;
  if (!(Number.isInteger(users) && (users as number) >= 1 && (users as number) <= BACKFILL_MAX_USERS)) return null;
  if (dryRun === true) return { dryRun: true };
  return { dryRun: false, options: { after: after as string | null, users: users as number } };
}

const answer = (status: number, body: unknown): HttpAnswer => ({ status, body: JSON.stringify(body) });

export async function backfillEncryptResponse(body: string, deps: BackfillHttpDeps): Promise<HttpAnswer> {
  const parsed = parse(body);
  if (parsed === null) return answer(400, { error: "bad_request" });
  if (parsed.dryRun) {
    const tables = await deps.counts();
    return answer(200, { dryRun: true, pendingRows: tables.reduce((n, t) => n + t.rows, 0), tables });
  }
  if (!deps.enabled) return answer(409, { error: "sealing_disabled" });
  return answer(200, await deps.run(parsed.options));
}
