// The hard daily cap on recall answers (GOO-788), reserved BEFORE the model call.
//
// It uses the existing `rate_limits` table, bucket `recall`, through the service role: no new
// schema, and the row cascades on account delete. `bucket` has no check constraint.
//
// The reservation is a compare-and-swap. The row is read, then updated only where it still holds
// the count and day read, so two asks racing for the last slot cannot both win. A lost race is
// retried once, then refused as `lookup_failed` (retryable), never as `rate_limited`: contention
// is not the daily cap, and the app shows the cap as "tomorrow". Every read or write error refuses
// too: this fails closed, because failing open is exactly the unbounded spend the cap exists to
// stop.
//
// An ask that is thin, withdrawn or invalid is refused before this runs, so it costs nothing. An
// ask whose compose then fails with nothing answered (the gateway down, a permanent error, output
// that is not JSON) gives its slot back through releaseRecallQuota, so the retry the app offers
// does not spend the cap. An answer that was composed keeps its slot, whatever the checks make of
// it.
import type { SupabaseClient } from '@supabase/supabase-js';

export const RECALL_QUOTA_BUCKET = 'recall';

/** Answers composed per user per UTC day. Never shown to the user (decision 018). */
export const RECALL_DAILY_CAP = 30;

/** Read-then-swap attempts before a lost race is refused. */
const QUOTA_ATTEMPTS = 2;

export type QuotaOutcome = 'reserved' | 'rate_limited' | 'lookup_failed';

interface QuotaRow {
  count: number;
  day_key: string | null;
}

/** The UTC calendar day of `now`, as Postgres stores a `date` (`current_date` on a UTC server). */
export function utcDayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

type Attempt = QuotaOutcome | 'lost_race';

async function insertFirst(admin: SupabaseClient, uid: string, today: string): Promise<Attempt> {
  const { error } = await admin
    .from('rate_limits')
    .insert({ user_id: uid, bucket: RECALL_QUOTA_BUCKET, count: 1, day_key: today });
  if (!error) return 'reserved';
  // Another ask inserted the row first.
  return (error as { code?: string }).code === '23505' ? 'lost_race' : 'lookup_failed';
}

async function swap(admin: SupabaseClient, uid: string, row: QuotaRow, today: string, now: number): Promise<Attempt> {
  // A new day starts again at one; the old day_key is still the guard.
  const used = row.day_key === today ? row.count : 0;
  if (used >= RECALL_DAILY_CAP) return 'rate_limited';
  const update = admin
    .from('rate_limits')
    .update({ count: used + 1, day_key: today, updated_at: new Date(now).toISOString() })
    .eq('user_id', uid)
    .eq('bucket', RECALL_QUOTA_BUCKET)
    .eq('count', row.count);
  const guarded = row.day_key === null ? update.is('day_key', null) : update.eq('day_key', row.day_key);
  const { data, error } = await guarded.select('count');
  if (error) return 'lookup_failed';
  return Array.isArray(data) && data.length > 0 ? 'reserved' : 'lost_race';
}

async function attempt(admin: SupabaseClient, uid: string, now: number): Promise<Attempt> {
  const today = utcDayKey(now);
  const { data, error } = await admin
    .from('rate_limits')
    .select('count, day_key')
    .eq('user_id', uid)
    .eq('bucket', RECALL_QUOTA_BUCKET)
    .maybeSingle();
  if (error) return 'lookup_failed';
  if (!data) return insertFirst(admin, uid, today);
  const row = data as QuotaRow;
  if (typeof row.count !== 'number') return 'lookup_failed';
  return swap(admin, uid, row, today, now);
}

/** Reserve one answer for `uid` today, or say why not. */
export async function reserveRecallQuota(admin: SupabaseClient, uid: string, now: number): Promise<QuotaOutcome> {
  try {
    for (let i = 0; i < QUOTA_ATTEMPTS; i++) {
      const outcome = await attempt(admin, uid, now);
      if (outcome !== 'lost_race') return outcome;
    }
    return 'lookup_failed';
  } catch {
    return 'lookup_failed';
  }
}

/**
 * Give back the slot reserveRecallQuota took at `reservedAt`, after a compose that answered
 * nothing. Best effort: one guarded compare-and-swap on that day's row, never below zero. A lost
 * race or an error leaves the slot spent (it fails toward the cap) and returns false.
 */
export async function releaseRecallQuota(admin: SupabaseClient, uid: string, reservedAt: number): Promise<boolean> {
  const today = utcDayKey(reservedAt);
  try {
    const { data, error } = await admin
      .from('rate_limits')
      .select('count, day_key')
      .eq('user_id', uid)
      .eq('bucket', RECALL_QUOTA_BUCKET)
      .maybeSingle();
    if (error || !data) return false;
    const row = data as QuotaRow;
    if (row.day_key !== today || typeof row.count !== 'number' || row.count <= 0) return false;
    const { data: updated, error: updateError } = await admin
      .from('rate_limits')
      .update({ count: row.count - 1 })
      .eq('user_id', uid)
      .eq('bucket', RECALL_QUOTA_BUCKET)
      .eq('count', row.count)
      .eq('day_key', today)
      .select('count');
    return !updateError && Array.isArray(updated) && updated.length > 0;
  } catch {
    return false;
  }
}
