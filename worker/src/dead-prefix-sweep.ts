// A namespace import, for the reason worker.ts gives at its own: test files that replace db.ts
// with a partial mock must not break this module's import.
import * as db from "./db.ts";
import { failureCode } from "./sealing/failure-code.ts";
import { captureError } from "./sentry.ts";
import { eraseStorageObject, isStorageConfigured } from "./storage.ts";

/**
 * GOO-1170: the entry-audio bucket's dead objects.
 *
 * delete_account deletes auth.users and lets the cascade purge the rest; register_goodparts_residue
 * writes down the audio objects left under the uid at that moment, and the deletion-register drain
 * erases them. Two things land AFTER that register runs and so escape it:
 *   - an upload through a signed upload URL minted before the delete. Storage checks the insert
 *     policy when it mints the URL, then runs the upload as its superuser against a Storage-signed
 *     token valid for 2 h, so neither RLS nor objects_session_live (20261018002800) sees it;
 *   - the late-retry re-upload 20260724000008 accepted as a leak, when the account is then deleted.
 * Both sit under a uid that is in no auth.users row, in a private bucket nobody can read any more.
 *
 * A uid with no auth.users row does NOT mean its objects are orphans. claim_anonymous_data re-owns
 * an anonymous account's entries and deletes the source user, and the recordings stay under the
 * anonymous uid's prefix (20261011000000 documents it: the owner's own session cannot even delete
 * them). entries.audio_object_key, and audio_path while a take is in flight, still name them. So the
 * sweep selects per OBJECT, not per prefix: an object whose uid has no auth.users row, which no
 * entries row names, and which has been quiet for longer than the signed-URL window plus a margin.
 * Those two columns are the only ones that hold entry-audio paths; deletion_register.artifact_ref is
 * the drain's own list, and an object the sweep removes first is confirmed gone by the drain's 404.
 * The selection is one indexed probe per object (entries_user_audio_object_key_idx) on a bucket that
 * is empty on a healthy day.
 *
 * Objects are removed through the Storage API as service_role, so the backing file goes with the
 * row. Logs carry codes and counts only: never a uid, never an object name.
 *
 * DRY RUN. With DEAD_PREFIX_SWEEP_DRY_RUN=true the sweep lists and counts but erases nothing, so a
 * first run against production can be read before anything is removed. scripts/dead-prefix-sweep.ts
 * runs one pass from a shell, dry or real.
 */

/** The poll loop's cadence: once an hour is ample for a bucket that is empty on a healthy day. */
export const DEAD_PREFIX_SWEEP_MS = 60 * 60_000;

/** How long a Storage signed upload URL stays valid (storage-api's default). */
export const SIGNED_UPLOAD_URL_TTL_SECONDS = 2 * 3600;

/**
 * An object is swept only once it is older than this: the signed-URL window plus an hour, so an
 * upsert against an object the sweep is removing cannot happen.
 */
export const DEAD_PREFIX_GRACE_SECONDS = SIGNED_UPLOAD_URL_TTL_SECONDS + 3600;

/** Objects selected per pass, applied in SQL. The bucket holds a handful at most; this bounds a backlog. */
export const DEAD_PREFIX_OBJECTS_PER_PASS = 200;

/**
 * The pass's time budget. The object limit alone does not bound it: each erase is a serial Storage
 * call with its own 15 s timeout (storage.ts), so 200 of them failing would hold the poll loop for
 * about 50 min. This bounds the TIME, as DELETION_PASS_BUDGET_MS does for the drain; whatever is
 * left is selected again next pass, oldest first.
 */
export const DEAD_PREFIX_PASS_BUDGET_MS = 20_000;

const UUID_RE = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

export type SweepEnv = Readonly<Record<string, string | undefined>>;

/** Only when DEAD_PREFIX_SWEEP_DRY_RUN is exactly "true". */
export function isDeadPrefixSweepDryRun(env: SweepEnv = process.env): boolean {
  return env.DEAD_PREFIX_SWEEP_DRY_RUN === "true";
}

export interface DeadPrefixSweepResult {
  readonly dryRun: boolean;
  /** Distinct uid prefixes among the selected objects. */
  readonly prefixes: number;
  /** Objects the pass selected (bounded by DEAD_PREFIX_OBJECTS_PER_PASS). */
  readonly objects: number;
  /** Objects the Storage API confirmed gone (0 on a dry run). */
  readonly erased: number;
  /** Objects whose erase failed; the next pass selects them again. */
  readonly failed: number;
  /** Objects not attempted because the pass budget was spent; the next pass selects them again. */
  readonly deferred: number;
}

/**
 * The objects to sweep: under a uuid prefix with no auth.users row, named by no entries row, and
 * quiet for longer than the grace. Oldest first, so a backlog drains in order; the limit is in SQL.
 */
export async function readDeadObjects(
  graceSeconds: number = DEAD_PREFIX_GRACE_SECONDS,
  limit: number = DEAD_PREFIX_OBJECTS_PER_PASS,
): Promise<string[]> {
  const rows: { name: string }[] = await db.sql`
    select o.name
      from storage.objects o
     where o.bucket_id = 'entry-audio'
       and split_part(o.name, '/', 1) ~* ${UUID_RE}
       and greatest(o.created_at, coalesce(o.updated_at, o.created_at)) < now() - make_interval(secs => ${graceSeconds})
       and not exists (select 1 from auth.users u where u.id = split_part(o.name, '/', 1)::uuid)
       and not exists (select 1 from public.entries e
                        where e.audio_object_key = o.name or e.audio_path = o.name)
     order by greatest(o.created_at, coalesce(o.updated_at, o.created_at)), o.name
     limit ${limit}
  `;
  return rows.map((r) => r.name);
}

/**
 * One pass: select, then erase (unless dry) until the budget is spent. Throws only from the read;
 * an erase failure is counted and the pass goes on, so one stuck object cannot keep the rest
 * resident.
 */
export async function sweepDeadPrefixesOnce(options: { dryRun: boolean }): Promise<DeadPrefixSweepResult> {
  const names = await readDeadObjects();
  const prefixes = new Set(names.map((n) => n.split("/")[0])).size;
  let erased = 0;
  let failed = 0;
  let deferred = 0;
  if (!options.dryRun) {
    // Checked before each object rather than after, so the budget bounds when the pass STOPS
    // starting new Storage calls; one already in flight runs to its own timeout (deletion-register.ts).
    const deadline = Date.now() + DEAD_PREFIX_PASS_BUDGET_MS;
    for (const [i, name] of names.entries()) {
      if (Date.now() >= deadline) {
        deferred = names.length - i;
        console.warn(JSON.stringify({ severity: "WARNING", message: "dead-prefix sweep: pass budget spent, rest deferred to the next pass", deferred }));
        break;
      }
      try {
        await eraseStorageObject(name);
        erased += 1;
      } catch (err) {
        failed += 1;
        const code = failureCode(err);
        console.error(JSON.stringify({ severity: "ERROR", message: "dead-prefix sweep: erase failed (next pass retries)", code }));
        captureError(new Error(`dead-prefix sweep erase: ${code}`), { flow: "sweepDeadPrefixes", code });
      }
    }
  }
  return { dryRun: options.dryRun, prefixes, objects: names.length, erased, failed, deferred };
}

let lastSweepAt = Number.NEGATIVE_INFINITY;
let warnedUnconfigured = false;

/**
 * The poll loop's call: at most once a DEAD_PREFIX_SWEEP_MS. Never throws: a failure is logged by
 * code and reported, and the next sweep tries again. Skips, with one warning per process, on a
 * worker without Storage credentials. Returns the objects erased.
 */
export async function sweepDeadPrefixes(nowMs: number = Date.now(), env: SweepEnv = process.env): Promise<number> {
  if (nowMs - lastSweepAt < DEAD_PREFIX_SWEEP_MS) return 0;
  lastSweepAt = nowMs;
  if (!isStorageConfigured()) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn("dead-prefix sweep: Storage unconfigured, the bucket's dead objects stay until a configured worker sweeps them");
    }
    return 0;
  }
  try {
    const result = await sweepDeadPrefixesOnce({ dryRun: isDeadPrefixSweepDryRun(env) });
    if (result.objects > 0) {
      console.info(JSON.stringify({ severity: "INFO", message: "dead-prefix sweep", code: "dead_prefix_sweep", ...result }));
    }
    return result.erased;
  } catch (err) {
    const code = failureCode(err);
    console.error(JSON.stringify({ severity: "ERROR", message: "dead-prefix sweep: pass failed (next sweep retries)", code }));
    captureError(new Error(`dead-prefix sweep: ${code}`), { flow: "sweepDeadPrefixes", code });
    return 0;
  }
}

/** Tests only: forget the sweep clock and the one-time warning. */
export function resetDeadPrefixSweepForTests(): void {
  lastSweepAt = Number.NEGATIVE_INFINITY;
  warnedUnconfigured = false;
}
