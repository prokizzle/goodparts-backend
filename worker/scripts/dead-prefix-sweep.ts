// GOO-1170: one dead-prefix sweep pass from a shell, for the first run against production.
//
//   cd backend/worker
//   DATABASE_URL=... SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/dead-prefix-sweep.ts --dry-run
//
// --dry-run lists and counts; without it the pass erases. Output is one JSON line of counts: never
// a uid, never an object name. Exit code 1 when the read failed or any erase failed.
import { sql } from "../src/db.ts";
import { sweepDeadPrefixesOnce } from "../src/dead-prefix-sweep.ts";

const dryRun = process.argv.includes("--dry-run");
try {
  const result = await sweepDeadPrefixesOnce({ dryRun });
  console.log(JSON.stringify({ code: "dead_prefix_sweep", ...result }));
  process.exitCode = result.failed > 0 ? 1 : 0;
} catch (err) {
  console.error(JSON.stringify({ code: "dead_prefix_sweep_failed", name: err instanceof Error ? err.name : "unknown" }));
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
