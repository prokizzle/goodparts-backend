import { isUuid } from "../util.ts";
import type { HttpAnswer } from "./backfill-http.ts";
import {
  MERGE_SNAPSHOT_DEFAULT_USERS,
  MERGE_SNAPSHOT_MAX_USERS,
  type MergeSnapshotBackfillResult,
  type MergeSnapshotCounts,
  type MergeSnapshotMode,
} from "./merge-snapshot-backfill.ts";

/**
 * `POST /admin/backfill-merge-snapshots` (decision 031 step 15, GOO-1036 blocker c), behind the
 * admin secret like the other admin backfills. index.ts authorizes and reads the body; this decides
 * the answer.
 *
 * Body: `{"dry_run": true}` for the counts (rows a `seal` would rewrite, rows still holding
 * plaintext), fetching no key. Otherwise `{"mode": "seal" | "strip", "after": "<uuid>", "users":
 * 1..100}`, `mode` required: one page of users through that mode. Anything else is refused: a write
 * this broad should not run on a guessed argument. A live call needs CONTENT_SEALING_ENABLED, as the
 * encrypt backfill does. `strip` also needs MERGE_SNAPSHOT_STRIP_ENABLED, which a release sets only
 * once strip's prerequisites hold (backend/docs/merge-snapshot-backfill.md): without it, 409
 * `strip_disabled`, whatever the caller holds.
 */

export interface MergeSnapshotHttpDeps {
  readonly enabled: boolean;
  /** MERGE_SNAPSHOT_STRIP_ENABLED: `strip` is refused without it. */
  readonly stripEnabled: boolean;
  readonly run: (options: { mode: MergeSnapshotMode; after: string | null; users: number }) => Promise<MergeSnapshotBackfillResult>;
  readonly counts: () => Promise<MergeSnapshotCounts>;
}

type Parsed =
  | { readonly dryRun: true }
  | { readonly dryRun: false; readonly mode: MergeSnapshotMode; readonly after: string | null; readonly users: number }
  | null;

const KEYS = new Set(["dry_run", "mode", "after", "users"]);

function parse(body: string): Parsed {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Object.keys(record).every((k) => KEYS.has(k))) return null;
  const { dry_run: dryRun, mode, after = null, users = MERGE_SNAPSHOT_DEFAULT_USERS } = record;
  if (dryRun !== undefined && typeof dryRun !== "boolean") return null;
  if (dryRun === true) return Object.keys(record).length === 1 ? { dryRun: true } : null;
  if (mode !== "seal" && mode !== "strip") return null;
  if (after !== null && !(typeof after === "string" && isUuid(after))) return null;
  if (!(Number.isInteger(users) && (users as number) >= 1 && (users as number) <= MERGE_SNAPSHOT_MAX_USERS)) return null;
  return { dryRun: false, mode, after: after as string | null, users: users as number };
}

const answer = (status: number, body: unknown): HttpAnswer => ({ status, body: JSON.stringify(body) });

export async function mergeSnapshotBackfillResponse(body: string, deps: MergeSnapshotHttpDeps): Promise<HttpAnswer> {
  const parsed = parse(body);
  if (parsed === null) return answer(400, { error: "bad_request" });
  if (parsed.dryRun) return answer(200, { dryRun: true, ...(await deps.counts()) });
  if (!deps.enabled) return answer(409, { error: "sealing_disabled" });
  if (parsed.mode === "strip" && !deps.stripEnabled) return answer(409, { error: "strip_disabled" });
  return answer(200, await deps.run({ mode: parsed.mode, after: parsed.after, users: parsed.users }));
}
