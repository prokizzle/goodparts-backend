-- GOO-1048: a resynthesis dropped under a collection withdrawal is re-sent once it is lifted.
--
-- delete_entry clears the synthesis an entry may have fed and sends a resynthesis message to write
-- it again from the entries left (decision 032). While the account's GoodParts collection
-- withdrawal stands, the worker drops that message: rebuilding is new collection. Nothing re-sent
-- it after a reinstatement, so a cleared part's description, triggers and beliefs, and the
-- summaries, stayed empty until a later entry named them. The message is not parked in its queue
-- instead: confirming a withdrawal waits until the account has nothing queued.
--
-- WHAT IT ADDS
--   public.resynthesis_owed
--                       one row per account, holding the part and person ids of every dropped
--                       resynthesis, merged and capped by the worker (resynthesisOwed.ts). Ids
--                       only, no content. The worker writes it in the transaction that drops the
--                       message (the drain, or the withdrawal confirming pass), and a paced sweep
--                       sends one resynthesis per account whose collection withdrawal has been
--                       lifted, deleting the row in the same transaction. The row goes with the
--                       account (on delete cascade). No client role reaches it: RLS on, no policy,
--                       grants revoked, as deletion_register.
--
-- Re-runnable: create table if not exists, grants restated.

set lock_timeout = '5s';
set statement_timeout = '60s';

create table if not exists public.resynthesis_owed (
  user_id uuid primary key references auth.users (id) on delete cascade,
  part_ids uuid[] not null default '{}',
  person_ids uuid[] not null default '{}',
  first_dropped_at timestamptz not null default now(),
  last_dropped_at timestamptz not null default now()
);

alter table public.resynthesis_owed enable row level security;
revoke all on table public.resynthesis_owed from public, anon, authenticated;

comment on table public.resynthesis_owed is
  'GOO-1048: the part and person ids of resynthesis messages the worker dropped under a GoodParts '
  'collection withdrawal, one row per account, re-sent by the worker once the withdrawal is lifted. '
  'Ids only. Worker-only: no client grant.';

reset statement_timeout;
reset lock_timeout;
