// GOO-1136: rotate one user's DEK, on suspected compromise only (decision 031 "Rotation").
//
//   cd backend/worker
//   DATABASE_URL=... node scripts/rotate-user-key.ts --user <uuid> --from <version> --confirm
//
// It needs the worker host's role: only HostRole may call KMS GenerateDataKey and write the key
// table, so run it on the worker host, from a checkout of the deployed commit. Without --confirm it
// only checks its arguments. The user_rekey it registers then runs in the worker's deletion drain,
// and retires the old version no sooner than USER_REKEY_RETIRE_AFTER_MS later.
//
// Not an npm script on purpose: an operator action, run by hand, never by CI. Output is one JSON
// line of codes and versions: never a uid. Exit code 1 on any failure; running it again with the
// same --from is safe.
import { sql } from "../src/db.ts";
import { rotateUserKey } from "../src/key-rotation.ts";
import { isUuid } from "../src/util.ts";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const userId = arg("--user");
const fromVersion = Number(arg("--from"));
const confirm = process.argv.includes("--confirm");

try {
  if (userId === undefined || !isUuid(userId) || !Number.isInteger(fromVersion) || fromVersion < 1) {
    console.error(JSON.stringify({ code: "rotate_user_key_usage" }));
    process.exitCode = 1;
  } else if (!confirm) {
    console.log(JSON.stringify({ code: "rotate_user_key_dry_run", fromVersion }));
  } else {
    const toVersion = await rotateUserKey(userId, fromVersion);
    console.log(JSON.stringify({ code: "rotate_user_key", fromVersion, toVersion }));
  }
} catch (err) {
  console.error(JSON.stringify({ code: "rotate_user_key_failed", name: err instanceof Error ? err.name : "unknown" }));
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
