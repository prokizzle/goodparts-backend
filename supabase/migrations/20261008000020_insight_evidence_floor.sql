-- GOO-1005 (PR 1 of GOO-1004): an insight needs evidence across entries and days.
--
-- An insight is a pattern ACROSS entries, but synthesize-memory stored whatever the model
-- returned, so production's 22 insights each rest on at most 2 cited entries. The worker now
-- gates every new insight (worker/src/stages/insight-gate.ts, passesEvidenceGate). This
-- migration is the database's side of that, in three parts:
--
--   1. A data step expires every active insight already below the floor.
--   2. An AFTER DELETE trigger on public.insight_entries expires an active insight whose
--      evidence falls below the floor later: an entry deleted (its cascade removes the
--      citation), or evidence removed directly.
--   3. A commit-time (DEFERRABLE INITIALLY DEFERRED) constraint trigger AFTER INSERT on
--      public.insights expires an insight committed below the floor.
--
-- DEPLOY ORDER, and why part 3 exists. A merged migration applies to production within
-- minutes; the worker is redeployed separately, later. In that window the pre-GOO-1005 worker
-- still runs: it deletes the user's insights and inserts every insight the model returned,
-- citing 1 or 2 entries, or none. The data step has already run, and part 2 sees only
-- deletes, so without part 3 those gap insights would stay active; the gated worker's
-- keep-on-fail (synthesize-memory: no insight passed, so the set is left as it is) would then
-- keep them for any user whose history cannot yet pass the gate. Part 3 holds whatever the
-- deploy order. The old worker inserts each insight and only then its evidence, in one
-- transaction, so the check is deferred to commit, when the evidence is all there. The gated
-- worker never trips it (the gate is stricter than the floor), and it is a cheap per-insight
-- check on a write that happens at most a few times per synthesis.
--
-- THE FLOOR is INSIGHT_GATE.backstop: at least 3 cited entries on at least 2 distinct days, a
-- day being the UTC date of the entry's coalesce(occurred_at, created_at), the same effective
-- date the rest of the schema uses (20260926000002). worker/src/__tests__/
-- insight-gate-sql-sync.test.ts pins both literals in public.insight_meets_evidence_floor to
-- INSIGHT_GATE.backstop.
--
-- WHY LOOSER THAN THE WORKER GATE (3 entries, 3 days, a 7-day span, no day over half). This
-- is a safety net for rows that lose evidence after they were written, and it must never
-- expire an insight the worker gate accepted. A SQL copy of the full gate would be a second
-- implementation that can disagree with the first; in particular, if the worker's day key
-- moves from UTC to the user's local date, two entries on one UTC day can be two local days,
-- and a strict SQL copy would expire an insight the worker had just stored. A floor of 3
-- entries on 2 days sits under the gate for every N and either day key.
--
-- EXPIRE, NEVER DELETE. Every step sets expires_at = now(); nothing is deleted. Active means
-- expires_at is null or in the future, matching the app's read
-- (apps/goodparts/src/supabase/journalInsights.ts) and 20260709000002. The rows stay, but no
-- record of which insights this migration expired, or of their prior expires_at, is kept:
-- Nick chose expire-and-regenerate (GOO-1004), and the next gated synthesis writes fresh
-- insights. The
-- trigger never touches an already-expired insight, so it cannot resurrect one or move its
-- expiry date.
--
-- CASCADES. Both foreign keys on insight_entries cascade (20260731000001):
--   * entry deleted: the cascade removes its citations, this trigger fires, and the insight is
--     re-checked against the entries that remain (the deleted entry is already gone);
--   * insight deleted (each synthesis replaces the user's insights; account deletion): the
--     cascade removes its evidence, the trigger fires, and the insight row no longer exists,
--     so the update matches nothing.
-- Account deletion (delete_app_data) removes insight_entries before insights; the trigger
-- expires those insights a statement before they are deleted, which is wasted but harmless.
-- claim_anonymous_data only UPDATEs insight_entries.user_id, which does not fire this.
--
-- CHEAP. Statement-level with a transition table, so a bulk delete runs one UPDATE over the
-- distinct insight ids it touched, not one per row; the predicate reads only those insights'
-- evidence (insight_entries' primary key leads with insight_id) and their entries by key.
--
-- A WRITER THAT REPLACES EVIDENCE must insert the new rows before deleting the old: deleting
-- first would drop the insight below the floor for a statement and expire it.
--
-- SECURITY DEFINER (both trigger functions) because the writing role need not be able to
-- update insights (authenticated holds only update (is_read)); search_path is empty and every
-- name is qualified. No function here is callable by any client role.
--
-- lock_timeout/statement_timeout satisfy squawk's require-timeout-settings. The data step
-- touches a few dozen rows in production.

set lock_timeout = '5s';
set statement_timeout = '30s';

-- Whether an insight's remaining evidence meets the floor. Stable, and security invoker: it is
-- called only by the data step below (as the migration role) and by the definer trigger.
create or replace function public.insight_meets_evidence_floor(p_insight_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select count(distinct ie.entry_id) >= 3
     and count(distinct (coalesce(e.occurred_at, e.created_at) at time zone 'UTC')::date) >= 2
    from public.insight_entries ie
    join public.entries e on e.id = ie.entry_id
   where ie.insight_id = p_insight_id;
$$;

comment on function public.insight_meets_evidence_floor(uuid) is
  'GOO-1005: true when an insight cites at least 3 entries on at least 2 distinct UTC days (day of coalesce(occurred_at, created_at)). The SQL backstop, pinned to INSIGHT_GATE.backstop in worker/src/stages/insight-gate.ts; deliberately looser than the worker''s per-insight gate.';

revoke all on function public.insight_meets_evidence_floor(uuid)
  from public, anon, authenticated, service_role;

-- Statement-level: `removed` holds every insight_entries row the statement (or one cascade
-- step) deleted.
create or replace function public.expire_insights_below_evidence_floor()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.insights i
     set expires_at = now()
   where i.id in (select distinct r.insight_id from removed r)
     and (i.expires_at is null or i.expires_at > now())
     and not public.insight_meets_evidence_floor(i.id);
  return null;
end;
$$;

comment on function public.expire_insights_below_evidence_floor() is
  'GOO-1005: AFTER DELETE statement trigger on public.insight_entries. Expires (never deletes) an active insight whose remaining evidence is below public.insight_meets_evidence_floor.';

revoke all on function public.expire_insights_below_evidence_floor()
  from public, anon, authenticated, service_role;

create or replace trigger insight_entries_expire_below_floor
  after delete on public.insight_entries
  referencing old table as removed
  for each statement
  execute function public.expire_insights_below_evidence_floor();

-- Part 3: the commit-time check on a newly inserted insight. Row-level (a constraint trigger
-- must be), deferred to commit so it sees the evidence the same transaction inserted after the
-- insight row. A row deleted before commit (a writer replacing its own insights) matches
-- nothing; an insight inserted already expired is left alone.
create or replace function public.expire_inserted_insight_below_evidence_floor()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.insights i
     set expires_at = now()
   where i.id = new.id
     and (i.expires_at is null or i.expires_at > now())
     and not public.insight_meets_evidence_floor(i.id);
  return null;
end;
$$;

comment on function public.expire_inserted_insight_below_evidence_floor() is
  'GOO-1005: deferred AFTER INSERT constraint trigger on public.insights. At commit, expires (never deletes) an inserted insight whose evidence is below public.insight_meets_evidence_floor. Closes the window between this migration applying and the gated worker deploying.';

revoke all on function public.expire_inserted_insight_below_evidence_floor()
  from public, anon, authenticated, service_role;

drop trigger if exists insights_expire_below_floor_at_commit on public.insights;
create constraint trigger insights_expire_below_floor_at_commit
  after insert on public.insights
  deferrable initially deferred
  for each row
  execute function public.expire_inserted_insight_below_evidence_floor();

-- The data step. Re-running it is a no-op: an insight it expired is no longer active.
update public.insights i
   set expires_at = now()
 where (i.expires_at is null or i.expires_at > now())
   and not public.insight_meets_evidence_floor(i.id);

reset lock_timeout;
reset statement_timeout;
