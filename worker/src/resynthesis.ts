import { withTaintScope } from "./sealing/taint.ts";
import { config } from "./config.ts";
import { detectCrisisSignal } from "./crisisSignal.ts";
import { handOffMessage, sql, userExists, type ResynthesisMessage } from "./db.ts";
import { loadPartEchoSources } from "./names/echo.ts";
import { llmContext } from "./observability.ts";
import { openRows } from "./sealing/open-rows.ts";
import type { OpenerDeps } from "./sealing/opener.ts";
import { captureError } from "./sentry.ts";
import {
  EPOCH_ABORT_MAX_DELAY_SECONDS,
  EPOCH_ABORT_REPORT_AT,
  epochAbortDelaySeconds,
  isContentEpochMoved,
  startContentEpoch,
  type ContentEpoch,
} from "./stages/entry-alive-fence.ts";
import { forecastStage } from "./stages/forecast.ts";
import { loadPartsRoster, partsRosterBlock } from "./stages/parts-roster.ts";
import { loadRederiveParts, rederivePartProfile } from "./stages/rederive-part-profile.ts";
import { summarizeOnePart, type PartRow } from "./stages/summarize-parts.ts";
import { summarizePersons, type PersonRow } from "./stages/summarize-persons.ts";
import { synthesizeMemoryStage } from "./stages/synthesize-memory.ts";
import type { StageContext } from "./stages/types.ts";
import { isUuid } from "./util.ts";
import { collectionGate } from "./withdrawalGate.ts";
import { queueWithdrawalAction } from "./withdrawalQueue.ts";
import { parkResynthesis } from "./resynthesisOwed.ts";

/**
 * The resynthesis handler (GOO-1040, decision 032).
 *
 * delete_entry clears what the account's synthesis may have taken from the deleted entry (the
 * summaries of the parts and persons it mentioned, those parts' model-written descriptions,
 * triggers and beliefs, the forecast, the memory text, stamping memory.stale_since) and, in the
 * same transaction, bumps profiles.content_epoch and sends {user_id, part_ids, person_ids, epoch}
 * here. This writes them again from the entries that are left, in this order:
 *   1. each named part's cleared description, triggers and beliefs (rederive-part-profile.ts),
 *      then its summary, which reads the description as its latest note;
 *   2. each named person's summary;
 *   3. the forecast (five takes or more, as in post-enrichment);
 *   4. memory synthesis: due while stale_since > synthesized_at (insight-gate.ts), with no
 *      new-take requirement; below eligibility nothing is written and the memory stays cleared.
 * Ids that no longer exist (a merge or a later delete removed them) are skipped.
 *
 * cancel_entry_delete sends the same message, with nothing cleared: a run while the delete was
 * begun left the entry out, so the epoch moves, memory.stale_since is stamped with its text kept,
 * and the parts and persons the entry mentions are named, with the parts unlinked from it while it
 * stayed (entry_part_unlinks, as delete_entry reads them; possibly none: an enriched take with no
 * mentions still gets the forecast and memory). Step 1 then finds no field the cancelled delete
 * cleared; the summaries, forecast and memory are rebuilt as after a delete. Step 1 infers a clear
 * from an empty field with model provenance (rederiveNeeds), so a model-owned description that was
 * never written, or empty lists on a suggestion-linked part, is filled here as after a delete.
 *
 * A reply with nothing usable for a part's needed field throws (PartRebuildUnusableError), so the
 * part is re-sent as a failed step; a person with mentions and no usable summary is re-sent the same
 * way (PersonRebuildUnusableError). A run the withdrawal gate drops is retired with its ids owed to
 * the account (resynthesisOwed.ts, GOO-1048), and re-sent once the withdrawal is lifted.
 *
 * THE FENCE. A run started because an entry stopped existing has no triggering entry, so
 * entryStillOwned cannot fence it. Every write takes the account lock and re-reads the content
 * epoch read at the start (StageContext.accountScoped, stageWriteFence): a delete committing during
 * the run moves it, and the write throws ContentEpochMovedError with nothing in it. The run then
 * stops and the message is re-sent with the same ids, after a delay that doubles per abort up to a
 * cap (epochAbortDelaySeconds). An epoch abort never retires it unrun: nothing else re-derives a
 * cleared description, triggers or beliefs. Nor does the read_ct ceiling, until the poison path
 * has sent its fresh copies (handlePoisonResynthesis). The later delete sends its own message as
 * well, for the ids it captured.
 *
 * Inputs never include an entry under a begun delete (deleting_at): every read the steps make
 * filters it, and a tombstoned entry no longer has a row.
 */

export type ResynthesisOutcome =
  /** Every step ran (each may have written nothing), or step failures used up their re-sends. Retire. */
  | "done"
  /** A payload with no usable user. Retire. */
  | "malformed"
  /** The account is gone (deleted, or claimed: the claim re-sends the queue under the destination). Retire. */
  | "gone"
  /**
   * The account has withdrawn collection; new derivation is dropped. Already retired, in the
   * transaction that owed its ids for a re-send after reinstatement (GOO-1048).
   */
  | "parked"
  /** The epoch moved, or a step failed: the message was retired with its delayed replacement in one transaction. */
  | "resent"
  /** A poison message past its last fresh copy (handlePoisonResynthesis), reported. Retire. */
  | "abandoned"
  /** A lookup or the re-send failed. Leave the message for redelivery. */
  | "retry";

/** The take the memory synthesis treats as its latest entry, or null when none is left. */
interface LatestTake {
  id: string;
  transcript: string | null;
  cleaned_transcript: string | null;
  summary?: string | null;
}

/** How many of the newest takes loadLatestTake looks through for one with no crisis signal. */
const LATEST_TAKE_SCAN = 20;

/**
 * The sealed text each loader opens (decision 031 step 9b, GOO-1120): the sealed copy when it
 * opens, else the plaintext until step 15.
 */
const TAKE_TEXT = {
  transcript: { table: "entries", column: "transcript" },
  cleaned_transcript: { table: "entries", column: "cleaned_transcript" },
  summary: { table: "entries", column: "summary" },
} as const;

const PART_TEXT = {
  name: { table: "parts", column: "name" },
  description: { table: "parts", column: "description" },
} as const;

const PERSON_TEXT = {
  name: { table: "persons", column: "name" },
  relationship: { table: "persons", column: "relationship" },
} as const;

/**
 * The newest take with no crisis signal, or the newest take when every one scanned has it.
 *
 * The memory stage writes nothing when its latest entry carries a crisis signal (its texts, as
 * synthesizeMemoryStage checks them), so a crisis take as LATEST would leave the memory
 * delete_entry cleared blank. A post-enrichment run is for the take that triggered it; this run is
 * for no take, and any surviving one serves.
 */
export async function loadLatestTake(userId: string, openerDeps: OpenerDeps = {}): Promise<LatestTake | null> {
  const sealed = await sql<LatestTake[]>`
    select id, transcript, transcript_enc, cleaned_transcript, cleaned_transcript_enc, summary, summary_enc
      from public.entries
     where user_id = ${userId} and status = 'enriched' and source = 'take'
       and deleting_at is null
     order by created_at desc
     limit ${LATEST_TAKE_SCAN}
  `;
  const { rows } = await openRows(userId, sealed, TAKE_TEXT, openerDeps);
  const calm = rows.find((r) => !detectCrisisSignal([r.cleaned_transcript, r.transcript, r.summary]).detected);
  return calm ?? rows[0] ?? null;
}

/** The named parts, their text opened. Exported for the tests. */
export async function loadParts(userId: string, partIds: readonly string[], openerDeps: OpenerDeps = {}): Promise<PartRow[]> {
  if (partIds.length === 0) return [];
  const rows = await sql<PartRow[]>`
    select id, user_id, name, name_enc, role_category, description, description_enc, frequency
      from public.parts
     where user_id = ${userId} and id = any(${[...partIds]}::uuid[])
  `;
  return (await openRows(userId, rows, PART_TEXT, openerDeps)).rows;
}

/** The named persons, their text opened. Exported for the tests. */
export async function loadPersons(userId: string, personIds: readonly string[], openerDeps: OpenerDeps = {}): Promise<PersonRow[]> {
  if (personIds.length === 0) return [];
  const rows = await sql<PersonRow[]>`
    select id, name, name_enc, kind, relationship, relationship_enc, frequency
      from public.persons
     where user_id = ${userId} and id = any(${[...personIds]}::uuid[])
  `;
  return (await openRows(userId, rows, PERSON_TEXT, openerDeps)).rows;
}

/** The account-scoped context every step shares. `entryId` is the latest take, or empty. */
export function resynthesisContext(userId: string, epoch: ContentEpoch, latest: LatestTake | null): StageContext {
  return {
    entryId: latest?.id ?? "",
    userId,
    transcript: latest?.transcript ?? "",
    cleanedTranscript: latest?.cleaned_transcript ?? null,
    contentEpoch: epoch,
    accountScoped: true,
  };
}

/**
 * What a run left unbuilt after a failure other than a moved epoch: the part and person ids to
 * build again, and whether a forecast or memory step failed (a re-send with no ids still runs both).
 */
export interface RebuildFailures {
  partIds: Set<string>;
  personIds: Set<string>;
  account: boolean;
}

const noFailures = (): RebuildFailures => ({ partIds: new Set(), personIds: new Set(), account: false });

const hasFailures = (f: RebuildFailures): boolean => f.partIds.size > 0 || f.personIds.size > 0 || f.account;

/** A moved epoch is rethrown so the run stops; anything else is reported and returned as false. */
function reportStepFailure(err: unknown, name: string, userId: string, extra: Record<string, string> = {}): void {
  if (isContentEpochMoved(err)) throw err;
  console.warn("resynthesis: step failed", name, err);
  captureError(err, { flow: "resynthesis", stage: name, userId, ...extra });
}

/**
 * One step, best-effort like a post-enrichment stage: a failure is reported and the next step
 * still runs. A moved epoch is the exception, and is rethrown so the run stops. Telemetry is
 * attributed to the account, with no entry: the run is not for one. Returns whether it succeeded.
 */
async function step(name: string, userId: string, run: () => Promise<void>): Promise<boolean> {
  try {
    await llmContext.run({ stage: name, userId, origin: "resynthesis" }, run);
    return true;
  } catch (err) {
    reportStepFailure(err, name, userId);
    return false;
  }
}

/**
 * Run `build` for each item on its own: one item's failure (a model timeout, a provider 5xx) is
 * reported and recorded in `failed`, and the items after it still run. A failed load records every
 * id the step was given.
 */
async function perItem<T extends { id: string }>(
  name: string,
  userId: string,
  ids: readonly string[],
  failed: Set<string>,
  load: () => Promise<T[]>,
  build: (item: T) => Promise<unknown>,
): Promise<void> {
  let items: T[] = [];
  const loaded = await step(name, userId, async () => {
    items = await load();
  });
  if (!loaded) {
    for (const id of ids) failed.add(id);
    return;
  }
  for (const item of items) {
    await llmContext
      .run({ stage: name, userId, origin: "resynthesis" }, () => build(item))
      .catch((err: unknown) => {
        reportStepFailure(err, name, userId, { partId: item.id });
        failed.add(item.id);
      });
  }
}

/** Steps 1 and 2. Returns what failed for a reason other than a moved epoch. Exported for the tests. */
export async function rebuildPartsAndPersons(
  ctx: StageContext,
  m: ResynthesisMessage,
  failures: RebuildFailures = noFailures(),
): Promise<RebuildFailures> {
  // Every part the roster could show, opened beside stored, for the description echo check
  // (GOO-1146, names/echo.ts): read before and after the roster's own read, so a value sealed anew
  // between them is in the second.
  const before = await loadPartEchoSources(sql, ctx.userId);
  const roster = partsRosterBlock(await loadPartsRoster(ctx.userId));
  const echoes = [...before, ...(await loadPartEchoSources(sql, ctx.userId))];
  await perItem("rederiving_parts", ctx.userId, m.partIds, failures.partIds,
    () => loadRederiveParts(ctx.userId, m.partIds),
    (part) => rederivePartProfile(part, roster, ctx, {}, echoes));
  await perItem("summarizing_parts", ctx.userId, m.partIds, failures.partIds,
    () => loadParts(ctx.userId, m.partIds),
    (part) => summarizeOnePart(part, roster, ctx, { requireSummary: true }));
  // summarizePersons isolates each person itself and returns the ones whose model call failed or,
  // under requireSummary, whose reply had no usable summary.
  let failedPersons: readonly string[] = m.personIds;
  await step("summarizing_persons", ctx.userId, async () => {
    failedPersons = await summarizePersons(await loadPersons(ctx.userId, m.personIds), roster, ctx, {
      requireSummary: true,
    });
  });
  for (const id of failedPersons) failures.personIds.add(id);
  return failures;
}

/**
 * Run the steps for one message. Throws only for a failure outside a step (a lookup) or a moved
 * epoch. Returns what the steps left unbuilt.
 *
 * The latest take is read after the rebuild, not before it. The rebuild is a model call per part
 * and per person, and a delete begun on the newest take in that time does not move the epoch
 * (only delete_entry does), so a take read at the start could reach the memory model as its
 * LATEST ENTRY while it is being deleted. synthesizeMemoryStage re-checks the row as well.
 */
async function runSteps(m: ResynthesisMessage, epoch: ContentEpoch): Promise<RebuildFailures> {
  const failures = await rebuildPartsAndPersons(resynthesisContext(m.userId, epoch, null), m);
  const latest = await loadLatestTake(m.userId);
  // No take left: nothing to forecast from or synthesize (both need five takes or more).
  if (latest === null) return failures;
  const ctx = resynthesisContext(m.userId, epoch, latest);
  if (!(await step(forecastStage.name, m.userId, () => forecastStage.run(ctx)))) failures.account = true;
  // A reply with nothing usable on a content_removed run throws (MemoryRebuildUnusableError) and
  // leaves memory.stale_since standing, so the re-send finds it due again. So does a rebuild whose
  // latest take came under a begun delete meanwhile, or carries a crisis signal (none other left).
  if (!(await step(synthesizeMemoryStage.name, m.userId, () => synthesizeMemoryStage.run(ctx)))) failures.account = true;
  return failures;
}

/** Fresh copies a step failure sends before the rebuild is given up. */
export const RESYNTHESIS_STEP_RETRIES = 5;

/** The longest a step re-send is held: an hour. */
export const STEP_RETRY_MAX_DELAY_SECONDS = 3600;

/**
 * The pgmq delay for the step re-send after `priorRetries` earlier ones: from the epoch-abort cap,
 * doubling, capped at an hour (5, 10, 20, 40, 60 minutes: over two hours in all). A step failure is
 * most often the model provider (a 5xx, a timeout) failing every part at once, and an outage of a
 * few minutes would spend the epoch-abort ramp (30 s doubling) before it ended, losing for good
 * what delete_entry cleared.
 */
export function stepRetryDelaySeconds(priorRetries: number): number {
  const n = Number.isFinite(priorRetries) && priorRetries > 0 ? Math.floor(priorRetries) : 0;
  return Math.min(EPOCH_ABORT_MAX_DELAY_SECONDS * 2 ** n, STEP_RETRY_MAX_DELAY_SECONDS);
}

/**
 * Some step failed for a reason other than a moved epoch. Re-send a copy naming only what failed,
 * later each time, up to RESYNTHESIS_STEP_RETRIES; then retire it and tell Sentry what stays
 * unbuilt. Nothing else re-derives a cleared description, triggers or beliefs. The hold is sized for
 * a provider outage (stepRetryDelaySeconds), not for the epoch-abort ramp.
 */
async function retryFailedSteps(m: ResynthesisMessage, failures: RebuildFailures): Promise<ResynthesisOutcome> {
  const retries = m.stepRetries ?? 0;
  const partIds = [...failures.partIds];
  const personIds = [...failures.personIds];
  if (retries >= RESYNTHESIS_STEP_RETRIES) {
    captureError(
      new Error("resynthesis gave up after repeated step failures: what failed stays unbuilt"),
      {
        flow: "resynthesisStepAbandoned",
        userId: m.userId,
        partIds: partIds.join(","),
        personIds: personIds.join(","),
        account: String(failures.account),
        stepRetries: String(retries),
      },
      "warning",
    );
    return "done";
  }
  return sendFreshCopy({ ...m, partIds, personIds }, { step_retries: retries + 1 }, stepRetryDelaySeconds(retries));
}

/** Re-send the message after a moved epoch, later each time. Never retires it unrun. */
async function resend(m: ResynthesisMessage): Promise<ResynthesisOutcome> {
  const epochAborts = m.epochAborts + 1;
  if (epochAborts === EPOCH_ABORT_REPORT_AT) {
    // Once per chain: a burst of deletes is keeping this account's rebuild waiting.
    captureError(
      new Error("resynthesis aborted repeatedly by a moved content epoch"),
      { flow: "resynthesis", userId: m.userId, epochAborts: String(epochAborts) },
      "warning",
    );
  }
  return sendFreshCopy(m, { epoch_aborts: epochAborts }, epochAbortDelaySeconds(m.epochAborts));
}

/**
 * Retire `m` and send a copy with the same ids in one transaction (handOffMessage), with `extra`
 * fields over the counters it already carries. The copy starts at read_ct 0.
 */
async function sendFreshCopy(
  m: ResynthesisMessage,
  extra: Record<string, unknown>,
  delaySeconds: number,
): Promise<ResynthesisOutcome> {
  const payload: Record<string, unknown> = { user_id: m.userId, part_ids: m.partIds, person_ids: m.personIds };
  if (m.epoch !== null) payload.epoch = m.epoch;
  if (m.epochAborts > 0) payload.epoch_aborts = m.epochAborts;
  if ((m.poisonResends ?? 0) > 0) payload.poison_resends = m.poisonResends;
  if ((m.stepRetries ?? 0) > 0) payload.step_retries = m.stepRetries;
  Object.assign(payload, extra);
  const handed = await handOffMessage(config.queues.resynthesis, m.msgId, payload, delaySeconds).then(
    (ok) => ok,
    (err: unknown) => {
      console.warn("resynthesis: re-send failed, left for redelivery", m.userId, err);
      return null;
    },
  );
  // false: another delivery of this message already handed it off; nothing is left to retire.
  if (handed === null) return "retry";
  return "resent";
}

/** Fresh copies the poison path sends before it gives a rebuild up. */
export const RESYNTHESIS_POISON_RESENDS = 3;

/**
 * A message past the read_ct ceiling (config.maxAttempts).
 *
 * read_ct counts deliveries, not failures: a run that spans a worker redeploy, a crash, or a lease
 * lost to a database blip raises it, and so does every delivery that answered "retry" (a failed
 * user or gate lookup, a failed re-send). Retiring here dropped the only rebuild of what
 * delete_entry cleared: nothing else re-derives a part's model-written description, triggers and
 * beliefs (analyze writes descriptions only for the parts of the entry it analyses). So a poison
 * message is re-sent as a fresh copy, held for the epoch-abort cap so a blip can pass, up to
 * RESYNTHESIS_POISON_RESENDS times. Past that it is retired and Sentry is told which parts and
 * persons stay cleared.
 */
export async function handlePoisonResynthesis(m: ResynthesisMessage): Promise<ResynthesisOutcome> {
  const resends = m.poisonResends ?? 0;
  if (resends < RESYNTHESIS_POISON_RESENDS) {
    console.warn("resynthesis: poison delivery, re-sending a fresh copy", m.userId, resends + 1);
    return sendFreshCopy(m, { poison_resends: resends + 1 }, EPOCH_ABORT_MAX_DELAY_SECONDS);
  }
  captureError(
    new Error("resynthesis abandoned: the cleared descriptions, triggers and beliefs stay empty"),
    {
      flow: "resynthesisPoison",
      userId: m.userId,
      partIds: m.partIds.join(","),
      personIds: m.personIds.join(","),
      readCt: String(m.readCt),
      poisonResends: String(resends),
    },
    "warning",
  );
  return "abandoned";
}

/**
 * A run dropped because the account has withdrawn collection (GOO-1048). Nothing else re-derives a
 * cleared part's triggers and beliefs, so the message is retired with its ids owed to the account,
 * in one transaction, and the owed sweep re-sends them once the withdrawal is lifted. A failure
 * changes nothing and leaves the message for redelivery.
 */
async function holdForReinstatement(m: ResynthesisMessage): Promise<ResynthesisOutcome> {
  try {
    await parkResynthesis(m.msgId, m.userId, m.partIds, m.personIds);
    return "parked";
  } catch (err) {
    console.warn("resynthesis: could not owe a dropped run, left for redelivery", m.userId, err);
    return "retry";
  }
}

/** Process one resynthesis message. The caller retires it unless the answer says otherwise. */
export function processResynthesis(m: ResynthesisMessage): Promise<ResynthesisOutcome> {
  // One taint scope for the run (GOO-1146): the roster the rebuild shares taints every stage.
  return withTaintScope(() => processResynthesisInScope(m));
}

async function processResynthesisInScope(m: ResynthesisMessage): Promise<ResynthesisOutcome> {
  if (!isUuid(m.userId)) return "malformed";
  const exists = await userExists(m.userId).then(
    (v) => v,
    () => null,
  );
  if (exists === null) return "retry";
  if (!exists) return "gone";
  const gate = await collectionGate(m.userId);
  if (gate === "unknown") return "retry";
  if (gate === "stop" && queueWithdrawalAction("resynthesis") === "drop") return holdForReinstatement(m);

  const epoch = await startContentEpoch(sql, m.userId);
  let failures: RebuildFailures;
  try {
    failures = await runSteps(m, epoch);
  } catch (err) {
    if (!isContentEpochMoved(err)) throw err;
    console.warn("resynthesis: content epoch moved, re-sending", m.userId);
    return resend(m);
  }
  return hasFailures(failures) ? retryFailedSteps(m, failures) : "done";
}
