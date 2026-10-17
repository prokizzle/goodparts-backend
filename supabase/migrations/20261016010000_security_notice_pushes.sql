-- The push record for a security notice (GOO-920; breach runbook Gap 1, Phase 5 step 7).
--
-- GOO-913 added the in-app notice (security_notices) and its acknowledgements. The runbook's
-- notice table also wants a push wherever a token exists, and Phase 5 step 7 wants each send
-- recorded with how many were delivered and how many bounced. The worker sends that push
-- (worker/src/notice-push-sender.ts); this table is its record, one row per notice:
--
--   claimed_at, attempts   the worker claims a newly live GoodParts notice by inserting its row, so
--                          it is pushed once however many workers run. A claim that never reached
--                          sent_at is retried after ten minutes, at most three attempts in all.
--   sent_at, tokens        when the send finished, and how many push tokens it went to.
--   accepted, failed       Expo's tickets: taken for delivery, or not (failed counts unregistered).
--   unregistered           of the failed, tokens Expo says are gone; the worker deletes those.
--   ticket_ids             Expo's receipt ids, kept only until the receipts are read, then null.
--   receipts_checked_at,   Expo's receipts, read once 15 minutes to a day after the send: whether
--   delivered, undelivered, Apple or Google took each message. receipts_unknown counts ids with
--   receipts_unknown       no receipt (not ready, expired, or the request failed).
--
-- Counts only: no token, no account id. Nothing here is per-account data, so no deletion, claim or
-- export path needs to know the table exists. Kept with the notice it records: like
-- security_notice_acks it is delivery evidence, and has no owner-set retention yet.
--
-- Server-only, like security_notices: RLS on with no policy, nothing for anon or authenticated,
-- and service_role may only read (the runbook's count query runs as postgres or service_role).
-- The worker connects as postgres. No identity sequence: the key is the notice id.
--
-- Additive: one table. Every statement is safe to re-run; the Supabase CLI applies migrations
-- statement by statement, not in one transaction.
set lock_timeout = '5s';
set statement_timeout = '30s';

create table if not exists public.security_notice_pushes (
  notice_id bigint primary key references public.security_notices (id),
  claimed_at timestamptz not null default now(),
  attempts integer not null default 1
    constraint security_notice_pushes_attempts_check check (attempts between 1 and 3),
  sent_at timestamptz,
  tokens integer,
  accepted integer,
  failed integer,
  unregistered integer,
  ticket_ids text[],
  receipts_checked_at timestamptz,
  delivered integer,
  undelivered integer,
  receipts_unknown integer,
  -- The send's counts arrive together with sent_at, and add up.
  constraint security_notice_pushes_send_complete check (
    (sent_at is null) = (tokens is null) and (sent_at is null) = (accepted is null)
    and (sent_at is null) = (failed is null) and (sent_at is null) = (unregistered is null)),
  constraint security_notice_pushes_send_counts check (
    sent_at is null
    or (tokens >= 0 and accepted >= 0 and failed >= 0 and unregistered between 0 and failed
        and accepted + failed = tokens)),
  -- Receipts come after a send, all at once, and cover at most what Expo accepted.
  constraint security_notice_pushes_receipts_complete check (
    (receipts_checked_at is null) = (delivered is null)
    and (receipts_checked_at is null) = (undelivered is null)
    and (receipts_checked_at is null) = (receipts_unknown is null)
    and (receipts_checked_at is null or sent_at is not null)),
  constraint security_notice_pushes_receipt_counts check (
    receipts_checked_at is null
    or (delivered >= 0 and undelivered >= 0 and receipts_unknown >= 0
        and delivered + undelivered + receipts_unknown <= accepted))
);

alter table public.security_notice_pushes enable row level security;
revoke all on table public.security_notice_pushes from public, anon, authenticated, service_role;
grant select on table public.security_notice_pushes to service_role;

comment on table public.security_notice_pushes is
  'GOO-920: one row per security notice the worker pushed (worker/src/notice-push-sender.ts): '
  'the claim, the send''s ticket counts and the receipt counts, as delivery evidence next to '
  'security_notice_acks (breach runbook Phase 5 step 7). Counts only, no token or account id. '
  'service_role may read; the worker (postgres) writes.';

reset statement_timeout;
reset lock_timeout;
