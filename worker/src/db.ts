import postgres from "postgres";
import { config } from "./config.ts";
import type { SubscriptionUpdate } from "./revenuecat.ts";

// `prepare: false` is required behind the Supabase transaction-mode pooler
// (Supavisor). Use the pooler connection string in production.
export const sql = postgres(config.databaseUrl, {
  prepare: false,
  ssl: process.env.DB_SSL === "disable" ? false : "require",
  max: Number(process.env.DB_POOL_MAX ?? 5),
  idle_timeout: 20,
});

export async function closeDb(): Promise<void> {
  await sql.end({ timeout: 5 });
}

// ---------------------------------------------------------------------------
// pgmq
// ---------------------------------------------------------------------------

export interface PipelineMessage {
  msgId: number;
  readCt: number;
  entryId: string;
  userId: string;
}

/**
 * pgmq's jsonb `message` may arrive parsed (object) or raw (string) depending on
 * the driver / pooler path — normalize both. Parse defensively: a JSON.parse
 * throw on a malformed string payload would abort the entire drain before any
 * message is archived, turning one poison message into an endless-redelivery loop
 * that blocks the queue. A bad payload becomes {} instead (its fields default,
 * and the empty user_id/entry_id makes the handler a no-op).
 */
function parsePgmqMessage(message: unknown): Record<string, unknown> {
  if (typeof message === "string") {
    try {
      const parsed = JSON.parse(message);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return (message ?? {}) as Record<string, unknown>;
}

export async function readJobs(queue: string): Promise<PipelineMessage[]> {
  const rows = await sql<{ msg_id: number; read_ct: number; message: unknown }[]>`
    select msg_id, read_ct, message
    from pgmq.read(${queue}, ${config.visibilityTimeoutSec}, ${config.batchSize})
  `;
  return rows.map((r) => {
    const payload = parsePgmqMessage(r.message) as {
      entry_id?: string;
      user_id?: string;
    };
    return {
      msgId: Number(r.msg_id),
      readCt: Number(r.read_ct),
      entryId: payload.entry_id ?? "",
      userId: payload.user_id ?? "",
    };
  });
}

/** A seed_prompts message: user-level (no entry_id), carries the transient
 * onboarding hints. Parsed separately from readJobs because its payload is
 * keyed on user_id + first_part/focus, not entry_id. */
export interface SeedMessage {
  msgId: number;
  readCt: number;
  userId: string;
  firstPart: string | null;
  focus: string | null;
}

export async function readSeedJobs(queue: string): Promise<SeedMessage[]> {
  const rows = await sql<{ msg_id: number; read_ct: number; message: unknown }[]>`
    select msg_id, read_ct, message
    from pgmq.read(${queue}, ${config.visibilityTimeoutSec}, ${config.batchSize})
  `;
  return rows.map((r) => {
    const payload = parsePgmqMessage(r.message) as {
      user_id?: string;
      first_part?: string | null;
      focus?: string | null;
    };
    return {
      msgId: Number(r.msg_id),
      readCt: Number(r.read_ct),
      userId: payload.user_id ?? "",
      firstPart: payload.first_part ?? null,
      focus: payload.focus ?? null,
    };
  });
}

export async function archiveMessage(queue: string, msgId: number): Promise<void> {
  await sql`select pgmq.archive(${queue}, ${msgId}::bigint)`;
}

export async function enqueue(queue: string, payload: Record<string, unknown>): Promise<void> {
  await sql`select pgmq.send(${queue}, ${JSON.stringify(payload)}::jsonb)`;
}

// ---------------------------------------------------------------------------
// Entries / jobs / profile
// ---------------------------------------------------------------------------

export interface EntryRow {
  id: string;
  user_id: string;
  transcript: string;
  cleaned_transcript: string | null;
  status: string;
}

export async function getEntry(entryId: string): Promise<EntryRow | null> {
  const rows = await sql<EntryRow[]>`
    select id, user_id, transcript, cleaned_transcript, status
    from public.entries where id = ${entryId}
  `;
  return rows[0] ?? null;
}

/** Partial update of an entry; always bumps updated_at via the table trigger. */
export async function updateEntry(entryId: string, patch: Record<string, unknown>): Promise<void> {
  await sql`update public.entries set ${sql(patch)} where id = ${entryId}`;
}

/**
 * Claim the job for processing. Returns the new attempt count, or null if the
 * job is already terminal (done/failed) — the message is then a stale redelivery.
 */
export async function claimJob(entryId: string): Promise<{ attempt: number } | null> {
  const rows = await sql<{ attempt: number }[]>`
    update public.pipeline_jobs
    set status = 'running', attempt = attempt + 1, updated_at = now()
    where entry_id = ${entryId} and status not in ('done')
    returning attempt
  `;
  return rows[0] ?? null;
}

export async function setJobStage(entryId: string, stage: string): Promise<void> {
  await sql`update public.pipeline_jobs set stage = ${stage}, updated_at = now() where entry_id = ${entryId}`;
}

export async function completeJob(entryId: string): Promise<void> {
  await sql`update public.pipeline_jobs set status = 'done', stage = 'enriched', updated_at = now() where entry_id = ${entryId}`;
}

export async function failJob(entryId: string, error: string): Promise<void> {
  await sql`update public.pipeline_jobs set status = 'failed', error = ${error}, updated_at = now() where entry_id = ${entryId}`;
}

/** Counts a successful entry toward the user's lifetime trial usage. */
export async function incrementTrial(userId: string): Promise<void> {
  await sql`update public.profiles set trial_entries_used = trial_entries_used + 1, updated_at = now() where user_id = ${userId}`;
}

/**
 * Apply a RevenueCat-derived subscription status (the trial/subscription gate in
 * submit_entry reads this). Upserts so a user who paid before creating any entry
 * still gets a row; the ON CONFLICT WHERE guards event ordering so an
 * out-of-order webhook can't overwrite newer state. Returns rows written (0 when
 * a newer event already applied). FK violation (user_id not in auth.users) is
 * surfaced to the caller, which acks it so RevenueCat stops retrying.
 */
export async function upsertSubscription(u: SubscriptionUpdate): Promise<number> {
  const expiresAt = u.expiresAtMs != null ? new Date(u.expiresAtMs).toISOString() : null;
  const eventTime = new Date(u.eventTimeMs).toISOString();
  const rows = await sql<{ user_id: string }[]>`
    insert into public.profiles (user_id, subscription_status, subscription_expires_at, subscription_updated_at)
    values (${u.appUserId}, ${u.status}, ${expiresAt}, ${eventTime})
    on conflict (user_id) do update
      set subscription_status     = excluded.subscription_status,
          subscription_expires_at = excluded.subscription_expires_at,
          subscription_updated_at = excluded.subscription_updated_at
      where public.profiles.subscription_updated_at is null
         or public.profiles.subscription_updated_at < excluded.subscription_updated_at
    returning user_id
  `;
  return rows.length;
}
