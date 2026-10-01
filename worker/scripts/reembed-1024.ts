#!/usr/bin/env node
/**
 * Fill the 1024-wide embedding columns with Titan Text Embeddings V2 (GOO-874).
 *
 * RUN BY A PERSON ONLY. Never from CI, a deploy script, or the worker (it refuses under CI,
 * GITHUB_ACTIONS and Cloud Run's K_SERVICE). Every write needs --confirm.
 *
 *   cd backend/worker
 *   # See what is pending, and touch nothing (no Bedrock call, no write):
 *   DATABASE_URL=... node scripts/reembed-1024.ts --dry-run
 *   # Fill it:
 *   DATABASE_URL=... AWS_PROFILE=bedrock node scripts/reembed-1024.ts --confirm
 *
 * Options:
 *   --dry-run             count pending rows per target; no Bedrock call, no write
 *   --confirm             required for a run that writes
 *   --targets=a,b         any of entries,corpus,parts,persons (default: all, in that order)
 *   --batch=N             rows read per page, 1-200 (default 25); 4 Titan calls at a time
 *   --limit=N             stop after N rows per target (a canary run)
 *
 * When, in the GOO-874/875 runbook (context/drafts/goo-874-embedding-1024-runbook.md):
 *   1. after the expand migration (20261001000002) is live, while the gateway still serves;
 *   2. again right after the LLM_PROVIDER=bedrock flip, for entries the gateway embedded in between.
 * It is idempotent and resumable, so re-running is always safe; see src/reembed.ts.
 *
 * --confirm refuses any target whose content the Amazon Bedrock entry in
 * apps/goodparts-web/src/lib/subprocessors.json does not name (src/reembed-disclosure.ts): the
 * public recipient inventory has to cover stored transcripts, parts and people before they go.
 *
 * Bedrock credentials come from the worker's own adapter: AWS_ACCESS_KEY_ID/SECRET or the static
 * keys of AWS_PROFILE (llm/aws-credentials.ts). The DB is DATABASE_URL; set DB_SSL=disable for a
 * local stack. The script prints which host it is about to write to before it starts, and never
 * prints a text, a vector, or the connection string's credentials.
 */

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(`--${name}`);
const option = (name: string): string | undefined =>
  args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const KNOWN = new Set(["dry-run", "confirm", "targets", "batch", "limit", "help"]);
const unknown = args.filter((a) => !KNOWN.has(a.replace(/^--/, "").split("=")[0]!));

function fail(message: string): never {
  console.error(`reembed-1024: ${message}`);
  process.exit(2);
}

if (flag("help")) {
  console.log("usage: node scripts/reembed-1024.ts (--dry-run | --confirm) [--targets=..] [--batch=N] [--limit=N]");
  process.exit(0);
}
if (unknown.length > 0) fail(`unknown argument(s): ${unknown.join(" ")}`);

// A person runs this. Automation that reaches it by accident must stop here, before any import
// opens a connection or a credential.
for (const name of ["CI", "GITHUB_ACTIONS", "K_SERVICE"]) {
  if (process.env[name]) fail(`refusing to run with ${name} set: this script is run by hand only (GOO-874)`);
}

const dryRun = flag("dry-run");
if (!dryRun && !flag("confirm")) fail("pass --dry-run to look, or --confirm to write");
if (dryRun && flag("confirm")) fail("--dry-run and --confirm together is ambiguous; pick one");

if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set");
let target: URL;
try {
  target = new URL(process.env.DATABASE_URL);
} catch {
  fail("DATABASE_URL is not a URL");
}

// The worker's config reads its route at import: this script embeds on Bedrock only, at 1024.
if (process.env.LLM_PROVIDER && process.env.LLM_PROVIDER !== "bedrock") {
  fail(`LLM_PROVIDER=${process.env.LLM_PROVIDER}: this script embeds with Bedrock only; unset it`);
}
if (process.env.EMBEDDING_DIMENSIONS && process.env.EMBEDDING_DIMENSIONS !== "1024") {
  fail(`EMBEDDING_DIMENSIONS=${process.env.EMBEDDING_DIMENSIONS}: this script writes 1024-wide vectors only`);
}
process.env.LLM_PROVIDER = "bedrock";

const limitRaw = option("limit");
const limit = limitRaw === undefined ? undefined : Number(limitRaw);
if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) fail(`--limit must be a positive integer, not "${limitRaw}"`);

const { parseBatchSize, parseTargets, reembed1024 } = await import("../src/reembed.ts");
let targets;
let batchSize;
try {
  targets = parseTargets(option("targets"));
  batchSize = parseBatchSize(option("batch"));
} catch (err) {
  fail((err as Error).message);
}

// A write sends stored user text to Bedrock. The public recipient inventory must name that
// content for Bedrock first (runbook step 3 precondition); a dry run sends nothing.
if (!dryRun) {
  const { readFileSync } = await import("node:fs");
  const { undisclosedReembedTargets } = await import("../src/reembed-disclosure.ts");
  const inventoryUrl = new URL("../../../apps/goodparts-web/src/lib/subprocessors.json", import.meta.url);
  let inventory: unknown;
  try {
    inventory = JSON.parse(readFileSync(inventoryUrl, "utf8"));
  } catch (err) {
    fail(`cannot read the recipient inventory at ${inventoryUrl.pathname}: ${(err as Error).message}`);
  }
  const undisclosed = undisclosedReembedTargets(inventory, targets);
  if (undisclosed.length > 0) {
    fail(
      `subprocessors.json's Amazon Bedrock entry does not name what --targets=${undisclosed.join(",")} would send ` +
        "(transcripts, part descriptions, people). Widen it and publish the privacy page first (GOO-874 runbook, step 3).",
    );
  }
}

console.log(
  JSON.stringify({
    event: "reembed_start",
    database: `${target.hostname}:${target.port || "5432"}${target.pathname}`,
    dryRun,
    targets,
    batchSize,
    limit: limit ?? null,
  }),
);

const { sql, closeDb } = await import("../src/db.ts");
const { createHttpLlmPort } = await import("../src/llm/http-port.ts");
const { bedrockAdapterConfig } = await import("../src/llm/bedrock.ts");
const port = createHttpLlmPort(bedrockAdapterConfig);

let exitCode = 0;
try {
  const reports = await reembed1024(
    { targets, batchSize, limit, dryRun },
    { sql, embed: (text) => port.embed(text), log: (line) => console.log(JSON.stringify(line)) },
  );
  console.log(JSON.stringify({ event: "reembed_done", dryRun, reports }));
  if (reports.some((r) => r.failed > 0)) exitCode = 1;
} catch (err) {
  // The database itself failed (a row failure never lands here). Code and message only.
  const e = err as { code?: unknown; message?: unknown };
  console.error(JSON.stringify({ event: "reembed_aborted", code: e?.code, message: String(e?.message ?? err) }));
  exitCode = 1;
} finally {
  await closeDb();
}
process.exit(exitCode);
