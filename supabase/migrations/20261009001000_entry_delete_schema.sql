-- GOO-1040 (1/2): the schema single-entry delete stands on. The RPCs are in the next migration
-- (*_entry_delete_rpcs.sql); this one adds only what they and the guards on other paths need.
--
-- THE FLOW (backend/context/decisions/032-single-entry-delete.md):
--   1. begin_entry_delete(id) stamps entries.deleting_at under the account lock and registers the
--      entry's provider residue in deletion_register, and commits.
--   2. The app removes the entry-audio object under its own RLS.
--   3. delete_entry(id) deletes and scrubs every artifact in one transaction, re-reads every store,
--      and either commits a tombstone (entry_deletions) or rolls the scrub back and keeps the entry.
--   4. verify_entry_deleted(id) re-reads after commit.
--
-- WHAT THIS MIGRATION ADDS
--   entries.deleting_at        set by step 1. While it is set the entry cannot change status: a
--                              trigger refuses it (every path at once: retry, submit re-admit, the
--                              recovery sweeps, a worker pickup), and submit_entry,
--                              submit_audio_entry and reanalyze_entry refuse with a named code
--                              ('entry_deleting') before they get that far. A worker claim of
--                              its job is skipped (pipeline_jobs_refuse_claim_while_deleting), so a
--                              parked take under a begun delete never reaches the worker.
--   entries.post_enrichment_held_at
--                              set when a post_enrichment message is sent for an entry under a
--                              begun delete (trigger on pgmq.q_post_enrichment). PR 2's worker
--                              skips and retires that delivery; cancel_entry_delete sends it again
--                              and clears this, so a cancel does not lose the entry's
--                              post-enrichment. Until PR 2 deploys the worker runs the delivery, so
--                              a cancel after it ran sends one extra run (decision 032).
--   entry_deletions            the tombstone. One row per deleted entry, written by delete_entry
--                              with completed_at. It holds the keys the client submitted under,
--                              so submit_entry and submit_audio_entry refuse a replay of a deleted
--                              take ('entry_deleted') BEFORE the failed/MCP/OAuth re-admit branch;
--                              without it the replay lookup finds no row and admits the take again
--                              as a new entry. The report holds counts and statuses, never content.
--                              RLS on, no client grant: the RPCs are its only door.
--   memory.stale_since         set by delete_entry when the synthesis read the deleted entry. The
--                              worker's cadence treats stale_since > synthesized_at as due.
--   profiles.content_epoch     the account content epoch. delete_entry and delete_app_data bump it
--                              in the same transaction as the delete; a post-enrichment or import
--                              run reads it at its start and aborts its write when it moved
--                              (worker side: GOO-1040 PR 2).
--   resynthesis queue          {user_id, part_ids, person_ids, epoch}, sent by delete_entry.
--                              purge_pgmq_for_user, purge_pgmq_archives and purge_pgmq_orphans
--                              iterate pgmq.list_queues(), so they cover it with no change;
--                              worker_job_runs learns its name.
--   private.purge_pgmq_for_entry(entry)            purge_pgmq_for_user scoped to one entry.
--   private.register_goodparts_entry_residue(uid, entry)
--                              register_goodparts_residue scoped to one entry, and to the vendor
--                              copies only. The audio object is not registered: the app removes
--                              it between steps 1 and 3, and delete_entry re-reads
--                              storage.objects. Registering it would let the drain erase the audio
--                              of an entry the delete then keeps.
--   parts.description_model_written_at
--                              proof that the model wrote a part's description, stamped by the
--                              trigger parts_track_description_provenance. delete_entry clears a
--                              description only under it (design amendment 2).
--                              propagate_person_rename is rewritten in place to mark its parts
--                              update 'carry', so a person rename keeps the provenance it found;
--                              merge_parts, undo_merge and claim_anonymous_data's fold mark theirs
--                              'inherit' and set the marker of the row the text came from.
--   entry_part_unlinks         an entry_parts link removed while its entry and part both exist,
--                              kept for the part a merge or a claim's fold absorbs it into
--                              (analyze's crisis branch, a re-run, a merge, a user unlink),
--                              recorded by a statement trigger on entry_parts. delete_entry scrubs
--                              those parts with the linked ones.
--   objects_entry_audio_delete_no_connector, objects_entry_audio_update_no_connector
--                              RESTRICTIVE delete and update policies on entry-audio refusing a
--                              token that carries client_id, so the ChatGPT connector cannot
--                              delete, move or overwrite audio through the Storage API (GOO-629).
--   The guards: submit_entry, submit_audio_entry and reanalyze_entry are rewritten from their
--   current definitions with the checks added; delete_app_data_goodparts deletes the tombstones
--   and bumps the epoch; claim_anonymous_data re-owns the tombstones with the entries and re-sends
--   the anonymous account's queued resynthesis to the destination.
--
-- Additive and re-runnable statement by statement: every create has `if not exists` or
-- `or replace`, every policy and trigger is dropped if it exists first, and the claim rewrite skips
-- a definition that already carries it.

set lock_timeout = '5s';
set statement_timeout = '120s';

-- 1. Columns -------------------------------------------------------------------------------------

alter table public.entries add column if not exists deleting_at timestamptz;
comment on column public.entries.deleting_at is
  'GOO-1040: set by begin_entry_delete, cleared by cancel_entry_delete; the row is deleted by '
  'delete_entry. While set, entries_refuse_status_change_while_deleting refuses any status change, '
  'and submit_entry, submit_audio_entry and reanalyze_entry refuse with entry_deleting.';

alter table public.entries add column if not exists post_enrichment_held_at timestamptz;
comment on column public.entries.post_enrichment_held_at is
  'GOO-1040: set when post_enrichment is sent for this entry while deleting_at is set '
  '(entries_hold_post_enrichment_while_deleting). With the GOO-1040 worker (PR 2) the worker skips '
  'and retires that delivery, and cancel_entry_delete sends it again and clears this. Before that '
  'worker deploys the delivery runs, and a cancel after it ran sends it once more: one extra '
  'post-enrichment run, an accepted window (decision 032). Holds no content.';

alter table public.memory add column if not exists stale_since timestamptz;
comment on column public.memory.stale_since is
  'GOO-1040: set by delete_entry when an entry this synthesis may have read was deleted. The memory '
  'text is cleared at the same time. Synthesis is due when stale_since > synthesized_at.';

alter table public.profiles add column if not exists content_epoch bigint not null default 0;
comment on column public.profiles.content_epoch is
  'GOO-1040: the account content epoch. Bumped by delete_entry and delete_app_data_goodparts in the '
  'transaction that removes content, and by cancel_entry_delete when it restores an entry synthesis '
  'may have been built without. A post-enrichment, import or resynthesis run reads it at its '
  'start and, under lock_account_for_write, aborts its write when it moved.';

-- parts.description_set_by cannot prove the model wrote a description: 20260920000019 added it
-- NOT NULL DEFAULT 'model', which labelled every existing description 'model', and merge_parts
-- had let the user write one before that. So delete_entry clears a description only when this
-- marker proves the model wrote it (design amendment 2), and keeps it otherwise. Null for every
-- row that exists when this migration runs; parts_track_description_provenance below stamps it.
alter table public.parts add column if not exists description_model_written_at timestamptz;
comment on column public.parts.description_model_written_at is
  'GOO-1040: when the current description was written by the model (the worker), or null when '
  'that is not proven: written before GOO-1040, by the user, or by a correction RPC. A merge, an '
  'undo or a claim fold that moves a description carries the marker of the row it came from. '
  'delete_entry clears a description only when this is set. Maintained by '
  'parts_track_description_provenance; only those three movers set it directly.';

-- Runs after parts_preserve_user_corrections (trigger names fire in order), so it sees the
-- description that write will actually store.
create or replace function private.parts_track_description_provenance()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_model_write constant boolean :=
    coalesce(current_setting('app.part_corrections', true), '') <> 'rpc'
    and current_user not in ('authenticated', 'anon');
begin
  if new.description is null or new.description_set_by is distinct from 'model' then
    new.description_model_written_at := null;
  elsif tg_op = 'UPDATE' and new.description is not distinct from old.description then
    -- The text did not change: neither may its provenance (a client cannot stamp it).
    new.description_model_written_at := old.description_model_written_at;
  elsif tg_op = 'UPDATE'
        and coalesce(current_setting('app.description_provenance', true), '') = 'carry' then
    -- A rewrite of the same text by its author's rules (propagate_person_rename swapping a
    -- person's name in it) keeps the provenance it had: renaming a person cannot prove that the
    -- model wrote a description the user may have written.
    new.description_model_written_at := old.description_model_written_at;
  elsif tg_op = 'UPDATE'
        and coalesce(current_setting('app.description_provenance', true), '') = 'inherit'
        and current_user not in ('authenticated', 'anon') then
    -- Text moved from another row or a snapshot (merge_parts taking the secondary's description,
    -- undo_merge restoring the primary's, the claim's fold taking a folded part's): the writer
    -- sets the marker that row carried, as given. Without it a description the model wrote from
    -- an entry would arrive unmarked and outlive that entry's delete. A client role never gets
    -- this: it proves nothing.
    null;
  elsif v_model_write then
    new.description_model_written_at := clock_timestamp();
  elsif tg_op = 'INSERT' then
    -- An RPC re-inserting a row it snapshotted (undo_merge) keeps what the snapshot proved; a
    -- client insert proves nothing.
    new.description_model_written_at := case when current_user in ('authenticated', 'anon') then null
                                             else new.description_model_written_at end;
  else
    -- A correction, merge or claim wrote it: not proof the model did.
    new.description_model_written_at := null;
  end if;
  return new;
end;
$$;

alter function private.parts_track_description_provenance() owner to postgres;
revoke all on function private.parts_track_description_provenance()
  from public, anon, authenticated, service_role;

drop trigger if exists parts_track_description_provenance on public.parts;
create trigger parts_track_description_provenance
  before insert or update on public.parts
  for each row
  execute function private.parts_track_description_provenance();

-- propagate_person_rename (a definer, so not the client's role) rewrites part descriptions when a
-- person is renamed. To the trigger above that is a write outside the correction RPCs, which it
-- would stamp as the model's. It marks its parts update 'carry' instead, so the description keeps
-- the provenance it had. Rewritten in place (20261008000130's method): the parts update is wrapped
-- in a transaction-local setting, set before it and cleared after. Skipped when already present;
-- fails loudly when an anchor has moved.
do $$
declare
  v_def text := pg_get_functiondef('public.propagate_person_rename(uuid,uuid,text,text)'::regprocedure);
  v_head constant text := '  update public.parts pt' || E'\n'
    || '     set summary     = public.replace_name_occurrences(pt.summary, p_old, p_new),';
  v_tail constant text := '     and pt.id = any(v_part_ids);';
begin
  if position('app.description_provenance' in v_def) > 0 then
    return;
  end if;
  if position(v_head in v_def) = 0 or position(v_tail in v_def) = 0 then
    raise exception 'GOO-1040: the parts update in propagate_person_rename was not found';
  end if;
  v_def := replace(v_def, v_head,
    '  -- GOO-1040: a renamed person keeps each description''s provenance (parts_track_description_provenance).'
    || E'\n' || '  perform set_config(''app.description_provenance'', ''carry'', true);'
    || E'\n' || v_head);
  v_def := replace(v_def, v_tail,
    v_tail || E'\n' || '  perform set_config(''app.description_provenance'', '''', true);');
  execute v_def;
end;
$$;

-- merge_parts, undo_merge and claim_anonymous_data's fold move a description from one row (or a
-- snapshot) to another under app.part_corrections = 'rpc'. To the trigger above that is a
-- correction, which proves nothing, so the marker was nulled: a description the model wrote from
-- an entry arrived unmarked, and delete_entry kept it as the user's. Each now marks its parts
-- update 'inherit' and sets the marker of the row the description came from:
--   merge_parts   the secondary's, when the survivor had none and took the secondary's;
--   undo_merge    the snapshot's, with the description it restores;
--   claim fold    the folded part's, when the target had none and took it.
-- A user override, or a user-owned side, sets description_set_by 'user', and the trigger nulls
-- the marker whatever is given. Rewritten in place as propagate_person_rename is above: the parts
-- update is wrapped in the transaction-local setting and the marker is added beside the
-- description. Skipped when already present; fails loudly when an anchor has moved or repeats.
do $$
declare
  v_def text := pg_get_functiondef('public.merge_parts(uuid,uuid,text,text)'::regprocedure);
  v_head constant text := E'  -- STEP 7 — write merged metadata onto the surviving primary.\n  update public.parts\n';
  v_desc constant text := E'                                    else coalesce(v_primary.description, v_sec_description) end),\n';
  v_tail constant text := E'\n  return p_primary_part_id;\nend;';
  v_anchor text;
begin
  if position('app.description_provenance' in v_def) > 0 then
    return;
  end if;
  foreach v_anchor in array array[v_head, v_desc, v_tail] loop
    if (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) then
      raise exception 'GOO-1040: an anchor in merge_parts was not found exactly once: %', v_anchor;
    end if;
  end loop;
  v_def := replace(v_def, v_head,
    E'  -- GOO-1040: the description moved here keeps the provenance it had (parts_track_description_provenance).\n'
    || E'  perform set_config(''app.description_provenance'', ''inherit'', true);\n' || v_head);
  v_def := replace(v_def, v_desc, v_desc
    || E'        description_model_written_at = case when v_primary.description is null\n'
    || E'                                            then v_secondary.description_model_written_at\n'
    || E'                                            else v_primary.description_model_written_at end,\n');
  v_def := replace(v_def, v_tail,
    E'\n  perform set_config(''app.description_provenance'', '''', true);' || v_tail);
  execute v_def;
end;
$$;

do $$
declare
  v_def text := pg_get_functiondef('public.undo_merge(uuid)'::regprocedure);
  v_head constant text := E'    update public.parts p\n      set name_aliases = coalesce(s.name_aliases, ''{}''),\n';
  v_desc constant text := E'          description    = s.description,\n';
  v_tail constant text := E'      raise exception ''primary_part_missing'' using errcode = ''P0002'';\n    end if;\n';
  v_anchor text;
begin
  if position('app.description_provenance' in v_def) > 0 then
    return;
  end if;
  foreach v_anchor in array array[v_head, v_desc, v_tail] loop
    if (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) then
      raise exception 'GOO-1040: an anchor in undo_merge was not found exactly once: %', v_anchor;
    end if;
  end loop;
  v_def := replace(v_def, v_head,
    E'    -- GOO-1040: the restored description takes the provenance the snapshot recorded with it.\n'
    || E'    perform set_config(''app.description_provenance'', ''inherit'', true);\n' || v_head);
  v_def := replace(v_def, v_desc, v_desc
    || E'          description_model_written_at = s.description_model_written_at,\n');
  -- Cleared after the 'not found' check that follows the update: a perform before it would reset
  -- FOUND. A raise there rolls the whole call back, the setting with it.
  v_def := replace(v_def, v_tail,
    v_tail || E'    perform set_config(''app.description_provenance'', '''', true);\n');
  execute v_def;
end;
$$;

do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_head constant text := E'  update public.parts t\n     set name_aliases = agg.aliases,\n';
  v_desc constant text := E'           else coalesce(t.description, agg.description) end,\n';
  v_agg constant text := E'             (array_agg(a.description order by (a.description_set_by = ''user'') desc,\n';
  v_tail constant text := E'   where t.id = agg.target_id;\n';
  v_anchor text;
begin
  if position('app.description_provenance' in v_def) > 0 then
    return;
  end if;
  foreach v_anchor in array array[v_head, v_desc, v_agg, v_tail] loop
    if (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) then
      raise exception 'GOO-1040: an anchor in claim_anonymous_data was not found exactly once: %', v_anchor;
    end if;
  end loop;
  v_def := replace(v_def, v_head,
    E'  -- GOO-1040: a folded description keeps the provenance it had (parts_track_description_provenance).\n'
    || E'  perform set_config(''app.description_provenance'', ''inherit'', true);\n' || v_head);
  v_def := replace(v_def, v_desc, v_desc
    || E'         description_model_written_at = case when t.description is null\n'
    || E'                                             then agg.description_model_written_at\n'
    || E'                                             else t.description_model_written_at end,\n');
  -- The marker of the same folded row the description is taken from: same order, same pick.
  v_def := replace(v_def, v_agg,
    E'             (array_agg(a.description_model_written_at order by (a.description_set_by = ''user'') desc,\n'
    || E'                                               a.created_at, a.id))[1] as description_model_written_at,\n'
    || v_agg);
  v_def := replace(v_def, v_tail,
    v_tail || E'  perform set_config(''app.description_provenance'', '''', true);\n');
  execute v_def;
end;
$$;

-- 2. The tombstone -------------------------------------------------------------------------------

create table if not exists public.entry_deletions (
  entry_id          uuid primary key,
  user_id           uuid not null references auth.users (id) on delete cascade,
  client_submit_key text,
  audio_object_key  text,
  requested_at      timestamptz not null,
  completed_at      timestamptz,
  report            jsonb not null default '{}'::jsonb,
  constraint entry_deletions_report_is_object check (jsonb_typeof(report) = 'object')
);

comment on table public.entry_deletions is
  'GOO-1040: one row per entry deleted by delete_entry. client_submit_key and audio_object_key are '
  'the keys the take was submitted under, so submit_entry and submit_audio_entry refuse a replay '
  '(entry_deleted). report holds per-artifact statuses and counts, never content. No client grant; '
  'deleted by delete_app_data_goodparts and by the auth.users cascade.';

create index if not exists entry_deletions_user_client_key_idx
  on public.entry_deletions (user_id, client_submit_key) where client_submit_key is not null;
create index if not exists entry_deletions_user_audio_key_idx
  on public.entry_deletions (user_id, audio_object_key) where audio_object_key is not null;

alter table public.entry_deletions enable row level security;
revoke all on table public.entry_deletions from public, anon, authenticated, service_role;

-- 3. While a delete is under way the entry's status does not move ----------------------------------

create or replace function private.entries_refuse_status_change_while_deleting()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Defence in depth behind the named refusals in submit_entry, submit_audio_entry and
  -- reanalyze_entry. begin_entry_delete stamps terminal entries and takes parked by a processing
  -- withdrawal (received, or transcribing and never submitted, with the job pending). None of
  -- them may move: the recovery sweeps never write the status of an entry under a begun delete
  -- (*_entry_delete_rpcs.sql), a worker claim of the job is refused (pipeline_jobs_refuse_claim_while_deleting
  -- below), and the reinstatement neither re-drives a stamped take nor leaves its queued messages.
  -- Worker writes that hold no claim can still reach it, and are refused here until the worker
  -- reads a begun delete as a stale delivery: failEntryAndJob from the withdrawn 'unrecoverable'
  -- transcription path and from both delivery-ceiling paths, and a late provider completion for a
  -- take reconcile_stuck_transcriptions timed out (completeTranscription and
  -- withholdCompletedTranscription). Each leaves its message or webhook for redelivery until
  -- delete_entry purges the entry or cancel_entry_delete clears the stamp. If it fires, the delete
  -- is protected rather than the writer.
  raise exception 'entry_deleting' using errcode = 'P0001';
end;
$$;

alter function private.entries_refuse_status_change_while_deleting() owner to postgres;
revoke all on function private.entries_refuse_status_change_while_deleting()
  from public, anon, authenticated, service_role;

drop trigger if exists entries_refuse_status_change_while_deleting on public.entries;
create trigger entries_refuse_status_change_while_deleting
  before update of status on public.entries
  for each row
  when (old.deleting_at is not null and new.deleting_at is not null
        and new.status is distinct from old.status)
  execute function private.entries_refuse_status_change_while_deleting();

-- A worker that read a message for a parked take before it was retired (the reinstatement retires
-- them; a delivery already leased is beyond its reach) would claim the job: the job goes
-- 'running', the take's first status write raises entry_deleting above, and so does the failure
-- path's, so the job stays 'running'. delete_entry then refuses it as in flight, and nothing moves
-- it again. So the claim itself is refused: a transition of the job into 'running' while its entry
-- is under a begun delete is skipped (the row is left as it was). claimJob's UPDATE ... RETURNING
-- then returns no row, which the worker reports as 'skipped' and retires the message. The job stays
-- 'pending' for delete_entry, or for cancel_entry_delete to re-drive.
-- claimJob's UPDATE ... FROM entries does not lock the entry row, so this read alone would not see a
-- stamp still uncommitted; begin_entry_delete therefore also locks the job row before it reads its
-- blocker, and a claim racing it waits for the stamp to commit before this trigger reads it.
create or replace function private.pipeline_jobs_refuse_claim_while_deleting()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.entries e where e.id = new.entry_id and e.deleting_at is not null) then
    return null;
  end if;
  return new;
end;
$$;

alter function private.pipeline_jobs_refuse_claim_while_deleting() owner to postgres;
revoke all on function private.pipeline_jobs_refuse_claim_while_deleting()
  from public, anon, authenticated, service_role;

drop trigger if exists pipeline_jobs_refuse_claim_while_deleting on public.pipeline_jobs;
create trigger pipeline_jobs_refuse_claim_while_deleting
  before update of status on public.pipeline_jobs
  for each row
  when (new.status = 'running' and old.status is distinct from 'running')
  execute function private.pipeline_jobs_refuse_claim_while_deleting();

-- processEntry completes the job, charges the trial and only then sends post_enrichment. A
-- begin_entry_delete in that gap passes its blocker (enriched, job done, no message yet), the send
-- lands under the stamp, and PR 2's worker skips and retires it: it cannot stay queued, since a
-- live message refuses delete_entry. Until PR 2 deploys the worker runs it instead, and a cancel
-- after that run sends a second one (decision 032 accepts the window). Nothing in existing columns tells that gap from a run that already
-- finished (the job reads 'done' either way, a finished delivery is deleted rather than archived,
-- GOO-859, and no post-enrichment stage always writes), so the send itself is recorded: it stamps
-- entries.post_enrichment_held_at when its entry is under a begun delete, and cancel_entry_delete
-- sends post_enrichment again and clears the stamp. The send holds the account lock
-- (enqueueUnlessWithdrawn), as begin and cancel do, so the three serialise: a send before begin
-- commits refuses begin as a live message, one after it reads the stamp.
create or replace function private.entries_hold_post_enrichment_while_deleting()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.entries e
     set post_enrichment_held_at = coalesce(e.post_enrichment_held_at, clock_timestamp())
   where e.id = public.pgmq_uuid_or_null(public.pgmq_payload_or_null(new.message) ->> 'entry_id')
     and e.deleting_at is not null;
  return null;
end;
$$;

alter function private.entries_hold_post_enrichment_while_deleting() owner to postgres;
revoke all on function private.entries_hold_post_enrichment_while_deleting()
  from public, anon, authenticated, service_role;

drop trigger if exists entries_hold_post_enrichment_while_deleting on pgmq.q_post_enrichment;
create trigger entries_hold_post_enrichment_while_deleting
  after insert on pgmq.q_post_enrichment
  for each row
  execute function private.entries_hold_post_enrichment_while_deleting();

-- 4. The resynthesis queue -----------------------------------------------------------------------

-- pgmq.create is idempotent (create table if not exists).
select pgmq.create('resynthesis');

-- worker_job_runs records one row per message the worker ran; its queue CHECK names every queue.
-- Dropped and re-added NOT VALID: the new predicate is strictly weaker than the old one, so a scan
-- would only confirm what the old constraint proved (the 20260923000010 disposition).
alter table public.worker_job_runs drop constraint if exists worker_job_runs_queue_check;
alter table public.worker_job_runs
  add constraint worker_job_runs_queue_check
  check (queue in ('transcription', 'entry_pipeline', 'post_enrichment', 'seed_prompts', 'resynthesis'))
  not valid;

-- 5. Entry-scoped helpers ------------------------------------------------------------------------

create or replace function private.purge_pgmq_for_entry(p_entry_id uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_queue text;
  v_rows bigint;
  v_total bigint := 0;
begin
  if p_entry_id is null then
    return 0;
  end if;
  -- Archives and live rows alike. begin_entry_delete refuses an entry with a live message, so a
  -- live row here was sent after it; the entry it names is being deleted in this transaction, so
  -- the worker's renewal and retire then match nothing (purge_pgmq_for_user's reasoning).
  -- list_queues() keeps a name's case but pgmq lowercases its tables, so the table name comes
  -- from pgmq.format_table_name, never 'q_' || name ('SealBackfill' lives in q_sealbackfill).
  -- A message names the entry by its entry_id key (the pipeline, post-enrichment and notification
  -- queues), or as the row {table: 'entries', id} (the sealing queue's shape, GOO-1026).
  for v_queue in select q.queue_name from pgmq.list_queues() q loop
    execute format(
      'delete from pgmq.%I t
        where public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''entry_id'') = $1
           or (public.pgmq_payload_or_null(t.message) ->> ''table'' = ''entries''
               and public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''id'') = $1)',
      pgmq.format_table_name(v_queue, 'a'))
    using p_entry_id;
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;
    execute format(
      'delete from pgmq.%I t
        where public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''entry_id'') = $1
           or (public.pgmq_payload_or_null(t.message) ->> ''table'' = ''entries''
               and public.pgmq_uuid_or_null(public.pgmq_payload_or_null(t.message) ->> ''id'') = $1)',
      pgmq.format_table_name(v_queue, 'q'))
    using p_entry_id;
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;
  end loop;
  return v_total;
end;
$$;

create or replace function private.register_goodparts_entry_residue(p_uid uuid, p_entry_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- The provider transcript of a failed or timed-out take (a completed take's id is cleared at
  -- completion and erased then). Anchored to the entry; an existing row keeps its own anchor, as
  -- the worker's failTranscription writes it. The owner's delete re-sends the erase (design
  -- amendment 4): an unconfirmed row has its attempts reset, so the drain sends the idempotent
  -- DELETE again even when an earlier run spent the attempts ceiling. A confirmed erase is left
  -- alone. One reset per begin, which only the owner can call.
  insert into public.deletion_register (user_id, entry_id, artifact_kind, artifact_ref)
  select p_uid, e.id, 'assemblyai_transcript', e.transcript_provider_id
    from public.entries e
   where e.id = p_entry_id
     and e.user_id = p_uid
     and e.transcript_provider_id is not null
  on conflict (artifact_kind, artifact_ref) do update
     set entry_id = coalesce(public.deletion_register.entry_id, excluded.entry_id),
         attempts = 0
   where public.deletion_register.erased_at is null;
end;
$$;

alter function private.purge_pgmq_for_entry(uuid) owner to postgres;
alter function private.register_goodparts_entry_residue(uuid, uuid) owner to postgres;
revoke all on function private.purge_pgmq_for_entry(uuid) from public, anon, authenticated, service_role;
revoke all on function private.register_goodparts_entry_residue(uuid, uuid)
  from public, anon, authenticated, service_role;

comment on function private.purge_pgmq_for_entry(uuid) is
  'GOO-1040: deletes every live and archived pgmq message naming this entry_id, in every queue. '
  'Called by delete_entry under the account lock.';
comment on function private.register_goodparts_entry_residue(uuid, uuid) is
  'GOO-1040: register_goodparts_residue for one entry, vendor copies only (the audio object is '
  'removed by the app and re-read by delete_entry). Called by begin_entry_delete.';

-- 6. The connector cannot delete, move or overwrite entry audio through Storage (GOO-629) ---------

drop policy if exists objects_entry_audio_delete_no_connector on storage.objects;
create policy objects_entry_audio_delete_no_connector on storage.objects
  as restrictive
  for delete to authenticated
  using (bucket_id is distinct from 'entry-audio' or (select auth.jwt() ->> 'client_id') is null);

-- postgres does not own storage.objects; the comment rests on supautils' COMMENT support, as in
-- 20261002000015. The policy is the guard, the comment documentation.
do $$
begin
  comment on policy objects_entry_audio_delete_no_connector on storage.objects is
    'GOO-1040 / GOO-629: a token carrying client_id (the ChatGPT connector''s) cannot delete an '
    'entry-audio object. The owner''s own session can, which is how the app removes a deleted '
    'entry''s audio. RESTRICTIVE, so it only narrows.';
exception when insufficient_privilege then
  raise notice 'objects_entry_audio_delete_no_connector: comment refused (%), policy kept', sqlerrm;
end;
$$;

-- Nor move or overwrite it. "entry-audio: update own prefix" (20260724000005) lets any session of
-- the owner update an object, and a Storage move (a rename) or an upload with upsert is an update:
-- either would put the recording beyond the entry's key, which is a delete by another name.
drop policy if exists objects_entry_audio_update_no_connector on storage.objects;
create policy objects_entry_audio_update_no_connector on storage.objects
  as restrictive
  for update to authenticated
  using (bucket_id is distinct from 'entry-audio' or (select auth.jwt() ->> 'client_id') is null)
  with check (bucket_id is distinct from 'entry-audio' or (select auth.jwt() ->> 'client_id') is null);

do $$
begin
  comment on policy objects_entry_audio_update_no_connector on storage.objects is
    'GOO-1040 / GOO-629: a token carrying client_id (the ChatGPT connector''s) cannot update an '
    'entry-audio object (a Storage move or an upsert upload), so it cannot move or overwrite a '
    'recording either. RESTRICTIVE, so it only narrows.';
exception when insufficient_privilege then
  raise notice 'objects_entry_audio_update_no_connector: comment refused (%), policy kept', sqlerrm;
end;
$$;

-- 7. The admit and retry guards ------------------------------------------------------------------
-- Rewritten from the current definitions (20260926000013 for the two admits, 20260926000014 for
-- reanalyze_entry, each with 20261008000130's app guard): only the GOO-1040 lines are new.

create or replace function public.submit_entry(p_transcript text, p_audio_duration numeric, p_prompt_id uuid, p_client_key text, p_subject_kind text default NULL::text, p_subject_id uuid default NULL::uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public', 'pgmq', 'extensions'
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid             uuid := auth.uid();
  v_sub             public.subscription_status;
  v_expires         timestamptz;
  v_trial           integer;
  v_in_flight       integer;
  v_subscribed      boolean;
  v_count           integer;
  v_entry_id        uuid;
  v_existing_status text;
  v_re_admit        boolean := false;
  v_deleting_at     timestamptz;
  -- GOO-630. True when the key came from the MCP connector, whose namespace is a
  -- server-minted 'mcp:' prefix no other surface can produce.
  v_mcp_key         boolean := btrim(p_client_key) like 'mcp:%';
  -- GOO-651. True when the caller holds a token minted by Supabase's OAuth server -- the
  -- ChatGPT connector's -- rather than a user session. Read from the signed JWT, so the
  -- caller can neither forge it nor strip it; v_mcp_key is only the caller's own claim.
  v_oauth_client    boolean := (auth.jwt() ->> 'client_id') is not null;
  v_today           date := current_date;
  c_trial_limit     constant integer := 5;
  c_daily_limit     constant integer := 50;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- GOO-594: serialise against claim_anonymous_data before writing anything. Taken here rather
  -- than lower down so it covers the profiles upsert too, which is where a post-claim submit
  -- previously failed as a raw 23503.
  perform public.lock_account_for_write(v_uid);

  -- GOO-684: refuse new collection once this account has withdrawn it. Placed immediately after
  -- the account lock, for the same reason the claim check is: the lock serialises this against a
  -- withdrawal landing mid-flight, so the check cannot race an in-flight submit and answer for a
  -- state that has already moved.
  --
  -- At the DATABASE rather than in the client because that is the only layer old builds reach. A
  -- store build on an older runtime version never receives an OTA, so a client-side check alone
  -- could never satisfy GOO-669's "mobile devices and old builds" requirement.
  --
  -- Gated on 'collection' ALONE. Withdrawing optional sharing is a separate scope in GOO-669 and
  -- must not stop a plain submit; collapsing the two here would silently widen the withdrawal the
  -- user actually asked for.
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.users where id = v_uid) then
    -- The account was claimed and deleted while this request was in flight. Raised before any
    -- write, which is what lets the manifest mark this provesNoEntryRow.
    raise exception 'account_claimed' using errcode = '28000';
  end if;
  if coalesce(btrim(p_transcript), '') = '' then
    raise exception 'empty_transcript' using errcode = '22023';
  end if;

  if coalesce(btrim(p_client_key), '') <> '' then
    -- Same reasoning as the audio path's lock, one key over: `v_re_admit` is derived from
    -- a non-locking SELECT, so without this a concurrent submit of the same client key
    -- could insert between the lookup and the assert, and the `_no_entry` suffix would
    -- state that no row exists at a moment when one does.
    --
    -- Lower stakes here — this path has no uploaded object, so no client deletes anything
    -- on the strength of it — but the suffix is defined as a PROOF and the client's
    -- whitelist keys on the code rather than on which RPC raised it. A code that is only
    -- true on one of its two call paths is the kind of claim this ticket exists to stop.
    -- It also makes the client-key replay genuinely idempotent under concurrency, which
    -- the lookup alone never was.
    perform pg_advisory_xact_lock(hashtextextended(v_uid::text || ':' || btrim(p_client_key), 0));

    -- GOO-1040: this key's entry was deleted (delete_entry). Checked under the key lock and
    -- the account lock, BEFORE the replay lookup and so before the failed, MCP and OAuth
    -- re-admit branches: with the row gone, the lookup would find nothing and the insert
    -- below would admit the deleted take again as a new entry.
    if exists (select 1 from public.entry_deletions d
                where d.user_id = v_uid and d.client_submit_key = btrim(p_client_key)) then
      raise exception 'entry_deleted' using errcode = 'P0001';
    end if;

    select e.id, e.status, e.deleting_at
      into v_entry_id, v_existing_status, v_deleting_at
      from public.entries e
      where e.user_id = v_uid and e.client_submit_key = btrim(p_client_key);

    if v_entry_id is not null then
      -- GOO-630/651: the connector NEVER re-admits. The re-admit branch below rewrites
      -- an existing row in place -- transcript, subject, audio duration -- and /chatgpt
      -- tells users the connector cannot edit an entry. v_oauth_client is the guard that
      -- holds against a forged key; v_mcp_key alone was a string the caller chose.
      -- Returning the existing id keeps the call idempotent, the row untouched.
      if v_existing_status <> 'failed' or v_mcp_key or v_oauth_client then
        return v_entry_id;
      end if;
      if v_deleting_at is not null then
        -- GOO-1040: a delete of this entry has begun (begin_entry_delete). Re-admitting it would
        -- put it back in flight under the delete; the row still exists, so the audio is kept.
        raise exception 'entry_deleting' using errcode = 'P0001';
      end if;
      v_re_admit := true;
    end if;
  end if;

  -- Validated HERE, not at the top of the function: above this point a replay of an
  -- already-admitted client key returns the existing entry with no side effects, and a
  -- retry must not start failing because it re-sent a subject the server now dislikes.
  -- Below this point the subject is about to be written, which is the only moment the
  -- check protects anything.
  --
  -- `v_re_admit` says which side of that line we are on, and it changes only the message
  -- (GOO-429). False means no row exists yet, so the codes carry `_no_entry` and the
  -- client may delete the audio it just uploaded. True means a failed row committed by an
  -- earlier transaction is about to be UPDATED with this subject — that update is as much
  -- an IDOR surface as the insert, so the check is just as strict here, but the client
  -- must keep the audio because that row already points at it.
  perform public.assert_subject_owned(p_subject_kind, p_subject_id, v_uid, v_re_admit);

  -- GOO-548: count non-whitespace tokens, after replay and ownership checks but before
  -- any write. Failed-entry re-admits also pass here; never erase their saved transcript.
  if (select count(*) from regexp_matches(p_transcript, '\S+', 'g')) < 5 then
    raise exception 'transcript_too_short' using errcode = '22023';
  end if;

  if not v_re_admit then
    insert into public.profiles (user_id) values (v_uid)
      on conflict (user_id) do nothing;

    -- GOO-767: trial_entries_used counts only takes the worker has finished and charged
    -- (chargeTrialOnce, at completion), so a take admitted while earlier ones were still in
    -- the pipeline passed the gate below on a count that left them out. v_in_flight holds
    -- those against the trial too: this account's takes (imports are exempt, 017) that
    -- are not charged yet and not failed. A failed take never uses the trial; 'enriched'
    -- stays in because the worker marks a take enriched before it charges it.
    --
    -- Read in the SAME statement as the counter. chargeTrialOnce stamps trial_counted_at
    -- and increments trial_entries_used in one transaction, and one snapshot sees both
    -- halves or neither, so a charge landing now moves a take from one term to the other
    -- without changing the sum. The account lock above orders this against every other
    -- admit, so the take a concurrent admit just committed is already counted here.
    select subscription_status, subscription_expires_at, trial_entries_used,
           (select count(*)::integer
              from public.entries e
             where e.user_id = v_uid
               and e.source = 'take'
               and e.trial_counted_at is null
               and e.status <> 'failed')
      into v_sub, v_expires, v_trial, v_in_flight
      from public.profiles where user_id = v_uid;

    -- GOO-764: a NULL status is an account that has never subscribed. Without the coalesce
    -- the IN is NULL for it, the whole condition below is NULL, plpgsql reads that as false,
    -- and trial_exhausted is never raised.
    v_subscribed := coalesce(v_sub in ('active', 'inGracePeriod'), false)
                    and (v_expires is null or v_expires > now());

    if not v_subscribed and v_trial + v_in_flight >= c_trial_limit then
      raise exception 'trial_exhausted' using errcode = 'P0001';
    end if;

    insert into public.entries (user_id, transcript, audio_duration, status, client_submit_key,
                                subject_kind, subject_id)
      values (v_uid, btrim(p_transcript), p_audio_duration, 'received',
              nullif(btrim(p_client_key), ''), p_subject_kind, p_subject_id)
      on conflict (user_id, client_submit_key) where client_submit_key is not null
      do nothing
      returning id into v_entry_id;

    if v_entry_id is null then
      select e.id, e.status, e.deleting_at
        into v_entry_id, v_existing_status, v_deleting_at
        from public.entries e
        where e.user_id = v_uid and e.client_submit_key = btrim(p_client_key);
      if v_entry_id is null then
        raise exception 'entry_conflict_unresolved' using errcode = '40001';
      end if;
      -- GOO-630/651: the connector NEVER re-admits. The re-admit branch below rewrites
      -- an existing row in place -- transcript, subject, audio duration -- and /chatgpt
      -- tells users the connector cannot edit an entry. v_oauth_client is the guard that
      -- holds against a forged key; v_mcp_key alone was a string the caller chose.
      -- Returning the existing id keeps the call idempotent, the row untouched.
      if v_existing_status <> 'failed' or v_mcp_key or v_oauth_client then
        return v_entry_id;
      end if;
      if v_deleting_at is not null then
        -- GOO-1040: a delete of this entry has begun (begin_entry_delete). Re-admitting it would
        -- put it back in flight under the delete; the row still exists, so the audio is kept.
        raise exception 'entry_deleting' using errcode = 'P0001';
      end if;
      v_re_admit := true;
    end if;
  end if;

  if v_re_admit then
    update public.entries
       set transcript = btrim(p_transcript),
           status = 'received',
           analysis_error = null,
           -- Cleared WITH the sentence, never after it. The pair going out of step is
           -- what GOO-430 exists to prevent: an entry retried after a timeout would
           -- carry no error while still saying `transcription_timeout`, which means "a
           -- late AssemblyAI webhook may overwrite this". Only expressible here because
           -- this migration was renumbered to run AFTER 20260812000002, which adds the
           -- column — at 0001 it did not exist yet.
           analysis_error_code = null,
           audio_duration = coalesce(p_audio_duration, audio_duration),
           -- Preserved as a PAIR when the caller sends neither, so a re-admit from an
           -- older build — which sends no subject at all — cannot erase the reference a
           -- newer one already stored. Not two independent coalesces: those could keep an
           -- old kind beside a new null id and violate the both-or-neither constraint.
           subject_kind = case when p_subject_kind is null and p_subject_id is null
                               then subject_kind else p_subject_kind end,
           subject_id   = case when p_subject_kind is null and p_subject_id is null
                               then subject_id   else p_subject_id   end,
           updated_at = now()
     where id = v_entry_id
       and user_id = v_uid
       and status = 'failed';

    if not found then
      select status into v_existing_status
        from public.entries where id = v_entry_id;
      if v_existing_status is distinct from 'failed' then
        return v_entry_id;
      end if;
      raise exception 'entry_readmit_failed' using errcode = '40001';
    end if;

    insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, error)
      values (v_entry_id, v_uid, 'received', 'pending', 0, null)
    on conflict (entry_id) do update
      set stage = 'received', status = 'pending', attempt = 0, error = null,
          updated_at = now();

    if p_prompt_id is not null then
      update public.prompts
        set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
        where id = p_prompt_id and user_id = v_uid and status = 'open';
      if found then
        update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
      end if;
    end if;

    perform pgmq.send('entry_pipeline',
      jsonb_build_object(
        'entry_id', v_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = v_entry_id)
      ));

    return v_entry_id;
  end if;

  insert into public.rate_limits (user_id, bucket, count, day_key)
    values (v_uid, 'entries', 1, v_today)
  on conflict (user_id, bucket) do update
    set count   = case when public.rate_limits.day_key = v_today
                       then public.rate_limits.count + 1 else 1 end,
        day_key = v_today,
        updated_at = now()
  returning count into v_count;

  if v_count > c_daily_limit then
    raise exception 'daily_quota_exceeded' using errcode = 'P0001';
  end if;

  insert into public.pipeline_jobs (entry_id, user_id)
    values (v_entry_id, v_uid)
    on conflict (entry_id) do nothing;

  if p_prompt_id is not null then
    update public.prompts
      set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
      where id = p_prompt_id and user_id = v_uid and status = 'open';
    if found then
      update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
    end if;
  end if;

  perform pgmq.send('entry_pipeline',
    jsonb_build_object(
        'entry_id', v_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = v_entry_id)
      ));

  return v_entry_id;
end;
$function$;

create or replace function public.submit_audio_entry(p_storage_path text, p_audio_duration numeric default NULL::numeric, p_prompt_id uuid default NULL::uuid, p_subject_kind text default NULL::text, p_subject_id uuid default NULL::uuid)
 returns uuid
 language plpgsql
 security definer
 set search_path to 'public', 'pgmq', 'extensions'
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid             uuid := auth.uid();
  v_sub             public.subscription_status;
  v_expires         timestamptz;
  v_trial           integer;
  v_in_flight       integer;
  v_subscribed      boolean;
  v_count           integer;
  v_entry_id        uuid;
  v_existing_status text;
  v_re_admit        boolean := false;
  v_deleting_at     timestamptz;
  -- GOO-651: an OAuth-client token (the ChatGPT connector's) never re-admits; see
  -- submit_entry. Here the re-admit also NULLs the transcript and takes the caller's
  -- subject, so a forged storage path could wipe a failed voice entry's words.
  v_oauth_client    boolean := (auth.jwt() ->> 'client_id') is not null;
  v_today           date := current_date;
  c_trial_limit     constant integer := 5;
  c_daily_limit     constant integer := 50;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  -- GOO-594: serialise against claim_anonymous_data before writing anything. Taken here rather
  -- than lower down so it covers the profiles upsert too, which is where a post-claim submit
  -- previously failed as a raw 23503.
  perform public.lock_account_for_write(v_uid);

  -- GOO-684: refuse new collection once this account has withdrawn it. Placed immediately after
  -- the account lock, for the same reason the claim check is: the lock serialises this against a
  -- withdrawal landing mid-flight, so the check cannot race an in-flight submit and answer for a
  -- state that has already moved.
  --
  -- At the DATABASE rather than in the client because that is the only layer old builds reach. A
  -- store build on an older runtime version never receives an OTA, so a client-side check alone
  -- could never satisfy GOO-669's "mobile devices and old builds" requirement.
  --
  -- Gated on 'collection' ALONE. Withdrawing optional sharing is a separate scope in GOO-669 and
  -- must not stop a plain submit; collapsing the two here would silently widen the withdrawal the
  -- user actually asked for.
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;
  if not exists (select 1 from auth.users where id = v_uid) then
    -- The account was claimed and deleted while this request was in flight. Raised before any
    -- write, which is what lets the manifest mark this provesNoEntryRow.
    raise exception 'account_claimed' using errcode = '28000';
  end if;
  if coalesce(btrim(p_storage_path), '') = '' then
    raise exception 'empty_storage_path' using errcode = '22023';
  end if;

  if not starts_with(btrim(p_storage_path), v_uid::text || '/') then
    raise exception 'storage_path_not_owned' using errcode = '42501';
  end if;

  -- Serialize admits per audio object, because the `_no_entry` codes are a PROOF and not
  -- merely a hint. The client deletes the object it just uploaded when it sees one, and
  -- the proof is "the lookup below found no row". Under READ COMMITTED that lookup
  -- describes the instant it ran: without this lock a concurrent admit for the same
  -- (user_id, audio_object_key) could commit between the lookup and the client acting on
  -- the rejection, and the client would then delete an object a committed row references.
  -- That is the one failure this manifest calls unacceptable — "a wrong true costs the
  -- user their recording".
  --
  -- Transaction-scoped, taken before the lookup and released on commit or abort, so the
  -- lookup, the re-admit decision and the insert are one indivisible unit per key. The key
  -- is the pair the proof is about, so contention only ever arises between two concurrent
  -- admits of the SAME object — which is a duplicate submission, never legitimate
  -- concurrency. It is the first lock taken and nothing else is held, so it cannot
  -- participate in a deadlock cycle.
  perform pg_advisory_xact_lock(hashtextextended(v_uid::text || '/' || btrim(p_storage_path), 0));

  -- GOO-1040: the entry this object belonged to was deleted (delete_entry). Under the object
  -- lock and the account lock, before the replay lookup and the failed/OAuth re-admit branch:
  -- with the row gone the insert below would admit the deleted take again.
  if exists (select 1 from public.entry_deletions d
              where d.user_id = v_uid and d.audio_object_key = btrim(p_storage_path)) then
    raise exception 'entry_deleted' using errcode = 'P0001';
  end if;

  select e.id, e.status, e.deleting_at
    into v_entry_id, v_existing_status, v_deleting_at
    from public.entries e
    where e.user_id = v_uid and e.audio_object_key = btrim(p_storage_path);

  if v_entry_id is not null then
    if v_existing_status <> 'failed' or v_oauth_client then
      return v_entry_id;
    end if;
    if v_deleting_at is not null then
      -- GOO-1040: a delete of this entry has begun (begin_entry_delete). Re-admitting it would
      -- put it back in flight under the delete; the row still exists, so the audio is kept.
      raise exception 'entry_deleting' using errcode = 'P0001';
    end if;
    v_re_admit := true;
  end if;

  -- After the replay return, for the same reason as submit_entry: a retry of an
  -- already-admitted storage path must keep returning the existing id rather than start
  -- raising over a subject. Note the scope of that: it is the replay RETURN above that
  -- writes nothing. The re-admit branch below very much does write the subject, so this
  -- check still has to run for it.
  --
  -- `v_re_admit` changes only the message (GOO-429). False means no row exists yet and the
  -- codes carry `_no_entry`, which is the client's proof that deleting the audio object it
  -- just uploaded strands nothing. True means a failed row already references that object.
  perform public.assert_subject_owned(p_subject_kind, p_subject_id, v_uid, v_re_admit);

  if not v_re_admit then
    insert into public.profiles (user_id) values (v_uid)
      on conflict (user_id) do nothing;

    -- GOO-767: trial_entries_used counts only takes the worker has finished and charged
    -- (chargeTrialOnce, at completion), so a take admitted while earlier ones were still in
    -- the pipeline passed the gate below on a count that left them out. v_in_flight holds
    -- those against the trial too: this account's takes (imports are exempt, 017) that
    -- are not charged yet and not failed. A failed take never uses the trial; 'enriched'
    -- stays in because the worker marks a take enriched before it charges it.
    --
    -- Read in the SAME statement as the counter. chargeTrialOnce stamps trial_counted_at
    -- and increments trial_entries_used in one transaction, and one snapshot sees both
    -- halves or neither, so a charge landing now moves a take from one term to the other
    -- without changing the sum. The account lock above orders this against every other
    -- admit, so the take a concurrent admit just committed is already counted here.
    select subscription_status, subscription_expires_at, trial_entries_used,
           (select count(*)::integer
              from public.entries e
             where e.user_id = v_uid
               and e.source = 'take'
               and e.trial_counted_at is null
               and e.status <> 'failed')
      into v_sub, v_expires, v_trial, v_in_flight
      from public.profiles where user_id = v_uid;

    -- GOO-764: a NULL status is an account that has never subscribed. Without the coalesce
    -- the IN is NULL for it, the whole condition below is NULL, plpgsql reads that as false,
    -- and trial_exhausted is never raised.
    v_subscribed := coalesce(v_sub in ('active', 'inGracePeriod'), false)
                    and (v_expires is null or v_expires > now());

    if not v_subscribed and v_trial + v_in_flight >= c_trial_limit then
      raise exception 'trial_exhausted' using errcode = 'P0001';
    end if;

    insert into public.entries
        (user_id, transcript, audio_path, audio_object_key, audio_duration, status,
         subject_kind, subject_id)
      values (v_uid, null, btrim(p_storage_path), btrim(p_storage_path),
              p_audio_duration, 'transcribing', p_subject_kind, p_subject_id)
      on conflict (user_id, audio_object_key) where audio_object_key is not null
      do nothing
      returning id into v_entry_id;

    if v_entry_id is null then
      select e.id, e.status, e.deleting_at
        into v_entry_id, v_existing_status, v_deleting_at
        from public.entries e
        where e.user_id = v_uid and e.audio_object_key = btrim(p_storage_path);
      if v_entry_id is null then
        raise exception 'audio_entry_conflict_unresolved' using errcode = '40001';
      end if;
      if v_existing_status <> 'failed' or v_oauth_client then
        return v_entry_id;
      end if;
      if v_deleting_at is not null then
        -- GOO-1040: a delete of this entry has begun (begin_entry_delete). Re-admitting it would
        -- put it back in flight under the delete; the row still exists, so the audio is kept.
        raise exception 'entry_deleting' using errcode = 'P0001';
      end if;
      v_re_admit := true;
    end if;
  end if;

  if v_re_admit then
    update public.entries
       set status = 'transcribing',
           transcript = null,
           audio_path = btrim(p_storage_path),
           transcript_provider_id = null,
           analysis_error = null,
           -- Cleared WITH the sentence, never after it. The pair going out of step is
           -- what GOO-430 exists to prevent: an entry retried after a timeout would
           -- carry no error while still saying `transcription_timeout`, which means "a
           -- late AssemblyAI webhook may overwrite this". Only expressible here because
           -- this migration was renumbered to run AFTER 20260812000002, which adds the
           -- column — at 0001 it did not exist yet.
           analysis_error_code = null,
           audio_duration = coalesce(p_audio_duration, audio_duration),
           -- Preserved as a pair — see the same case expression in submit_entry.
           subject_kind = case when p_subject_kind is null and p_subject_id is null
                               then subject_kind else p_subject_kind end,
           subject_id   = case when p_subject_kind is null and p_subject_id is null
                               then subject_id   else p_subject_id   end,
           updated_at = now()
     where id = v_entry_id
       and user_id = v_uid
       and status = 'failed';

    if not found then
      select status into v_existing_status
        from public.entries where id = v_entry_id;
      if v_existing_status is distinct from 'failed' then
        return v_entry_id;
      end if;
      raise exception 'audio_entry_readmit_failed' using errcode = '40001';
    end if;

    insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, error)
      values (v_entry_id, v_uid, 'transcribing', 'pending', 0, null)
    on conflict (entry_id) do update
      set stage = 'transcribing', status = 'pending', attempt = 0, error = null,
          updated_at = now();

    if p_prompt_id is not null then
      update public.prompts
        set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
        where id = p_prompt_id and user_id = v_uid and status = 'open';
      if found then
        update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
      end if;
    end if;

    perform pgmq.send('transcription',
      jsonb_build_object(
        'entry_id', v_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = v_entry_id)
      ));

    return v_entry_id;
  end if;

  insert into public.rate_limits (user_id, bucket, count, day_key)
    values (v_uid, 'entries', 1, v_today)
  on conflict (user_id, bucket) do update
    set count   = case when public.rate_limits.day_key = v_today
                       then public.rate_limits.count + 1 else 1 end,
        day_key = v_today,
        updated_at = now()
  returning count into v_count;

  if v_count > c_daily_limit then
    raise exception 'daily_quota_exceeded' using errcode = 'P0001';
  end if;

  insert into public.pipeline_jobs (entry_id, user_id, stage)
    values (v_entry_id, v_uid, 'transcribing')
    on conflict (entry_id) do nothing;

  if p_prompt_id is not null then
    update public.prompts
      set status = 'answered', answered_entry_id = v_entry_id, updated_at = now()
      where id = p_prompt_id and user_id = v_uid and status = 'open';
    if found then
      update public.entries set prompt_id = p_prompt_id where id = v_entry_id;
    end if;
  end if;

  perform pgmq.send('transcription',
    jsonb_build_object(
        'entry_id', v_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = v_entry_id)
      ));

  return v_entry_id;
end;
$function$;

create or replace function public.reanalyze_entry(p_entry_id uuid)
 returns void
 language plpgsql
 security definer
 set search_path to 'public', 'pgmq', 'extensions'
as $function$
declare
  goo856_app constant boolean := private.require_app('goodparts');
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_status public.entry_status;
  v_count integer;
  c_daily_limit constant integer := 5;
  -- GOO-769: the take was never submitted to AssemblyAI and its recording is still in Storage,
  -- so the retry starts at transcription rather than at entry_pipeline.
  v_untranscribed boolean;
  -- GOO-1040: a delete of this entry has begun.
  v_deleting boolean;
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;

  -- Account lock first, and before the ownership read, matching submit_entry and the
  -- other user-scoped writers, so this call and a concurrent claim_anonymous_data have
  -- a defined order rather than interleaving mid-write.
  --
  -- Ordering alone does NOT preserve the cap across a claim, and it would be wrong to
  -- read it that way: the claim used to delete the anonymous rate_limits rows outright,
  -- so a retry that committed first still had its consumption forgiven. That is fixed
  -- where it actually lives, in 20260920000004, which sums the counters and rewrites
  -- the queued uid instead of dropping them.
  perform public.lock_account_for_write(v_uid);

  -- GOO-684: refuse new collection once this account has withdrawn it. Placed immediately after
  -- the account lock, for the same reason the claim check is: the lock serialises this against a
  -- withdrawal landing mid-flight, so the check cannot race an in-flight submit and answer for a
  -- state that has already moved.
  --
  -- At the DATABASE rather than in the client because that is the only layer old builds reach. A
  -- store build on an older runtime version never receives an OTA, so a client-side check alone
  -- could never satisfy GOO-669's "mobile devices and old builds" requirement.
  --
  -- Gated on 'collection' ALONE. Withdrawing optional sharing is a separate scope in GOO-669 and
  -- must not stop a plain submit; collapsing the two here would silently widen the withdrawal the
  -- user actually asked for.
  if public.has_withdrawn_processing(v_uid, 'collection') then
    raise exception 'processing_withdrawn' using errcode = 'P0001';
  end if;

  -- Then lock the entry row before deciding the exemption: concurrent callers must
  -- observe the first retry changing failed to received, rather than all receiving a
  -- free retry.
  -- GOO-1040: and only while the recording is in Storage. A begun delete hands the app the key and
  -- the app removes the object; if the delete is then called off, a retry sent to transcription
  -- would fail to open it on every attempt until recover_unsubmitted_transcriptions gives up
  -- (about 3 h 20 min, holding a free-trial in-flight place). Without it the take starts at
  -- entry_pipeline, which fails a take with no transcript at once.
  select e.status,
         e.transcript is null and e.transcript_provider_id is null and e.audio_path is not null
           and exists (select 1 from storage.objects o
                        where o.bucket_id = 'entry-audio' and o.name = e.audio_path),
         e.deleting_at is not null
    into v_status, v_untranscribed, v_deleting from public.entries e
    where e.id = p_entry_id and e.user_id = v_uid
    for update of e;
  if not found then
    raise exception 'entry_not_found' using errcode = 'P0002';
  end if;
  -- GOO-1040: begin_entry_delete stamped this entry. A retry would put it back in flight
  -- under the delete, so it is refused until the delete is cancelled.
  if v_deleting then
    raise exception 'entry_deleting' using errcode = 'P0001';
  end if;

  if v_status <> 'failed' then
    insert into public.rate_limits (user_id, bucket, count, day_key)
      values (v_uid, 'reanalyze', 1, current_date)
    on conflict (user_id, bucket) do update
      set count = case when public.rate_limits.day_key = current_date
                       then public.rate_limits.count + 1 else 1 end,
          day_key = current_date,
          updated_at = now()
    returning count into v_count;
    if v_count > c_daily_limit then
      -- The transaction rolls back this increment; no entry/job/queue mutation occurs.
      raise exception 'reanalyze_daily_quota_exceeded' using errcode = 'P0001';
    end if;
  end if;

  -- GOO-769: an untranscribed take goes back to 'transcribing', the way submit_audio_entry
  -- re-admits one. entry_pipeline cannot help it: processEntry fails a take with no transcript
  -- ("transcript missing"). It is the take recover_unsubmitted_transcriptions fails at its cap.
  update public.entries
    set status = case when v_untranscribed then 'transcribing'::public.entry_status
                      else 'received'::public.entry_status end,
        analysis_error = null, analysis_error_code = null, updated_at = now()
    where id = p_entry_id and user_id = v_uid;
  -- Reset the job so the worker's claim (status not in ('done')) re-processes it.
  --
  -- attempt is ADVANCED, never reset to 0. It is the generation the
  -- worker's terminal writes are guarded on: claimJob returns the attempt it incremented
  -- to, and completeJob/failJob only apply to that same number. Resetting to 0 made the
  -- generation non-unique -- an in-flight worker holding attempt 1 and the fresh run that
  -- claims 1 after the reset are indistinguishable, so the stale worker could mark the NEW
  -- run terminal and the retry would be skipped. Leaving it alone is not enough either:
  -- between this reset and the replacement's claim the row still carries the generation the
  -- stale worker holds, so its terminal write would match and bury the fresh job before it
  -- ever ran. Incrementing closes that window -- the reset itself invalidates every
  -- generation currently in flight, and the next claim is strictly greater again.
  insert into public.pipeline_jobs (entry_id, user_id, stage, status, attempt, error)
    values (p_entry_id, v_uid, case when v_untranscribed then 'transcribing' else 'received' end,
            'pending', 0, null)
  on conflict (entry_id) do update
    set stage = excluded.stage, status = 'pending', error = null,
        attempt = public.pipeline_jobs.attempt + 1, updated_at = now();

  perform pgmq.send(case when v_untranscribed then 'transcription' else 'entry_pipeline' end,
    jsonb_build_object(
        'entry_id', p_entry_id,
        'user_id', v_uid,
        'generation', (select attempt from public.pipeline_jobs where entry_id = p_entry_id)
      ));
end;
$function$;

-- delete_app_data_goodparts (latest: 20261007000120): the tombstones and the epoch.
create or replace function public.delete_app_data_goodparts(p_uid uuid)
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_rows jsonb := '{}'::jsonb;
  v_n bigint;
  v_queued bigint;
  v_residue integer;
begin
  -- Before any delete: the residue inserts read entries and storage, and the queue purge's
  -- entry-based branch matches messages through entries.
  perform public.register_goodparts_residue(p_uid);
  v_queued := public.purge_pgmq_for_user(p_uid);

  delete from public.insight_entries where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('insight_entries', v_n);
  -- insight_parts has no user_id and cascades from insights.
  delete from public.insights where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('insights', v_n);

  delete from public.part_suggestions where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_suggestions', v_n);
  delete from public.part_suggestion_run_entries where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_suggestion_run_entries', v_n);
  delete from public.part_suggestion_runs where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_suggestion_runs', v_n);

  delete from public.pipeline_jobs where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('pipeline_jobs', v_n);
  delete from public.entry_parts where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('entry_parts', v_n);
  delete from public.entry_persons where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('entry_persons', v_n);
  -- entries before entry_imports: entries_import_id_fkey is NO ACTION. prompts and entries
  -- point at each other ON DELETE SET NULL, so their order is free.
  delete from public.part_relationship_evidence where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_relationship_evidence', v_n);
  delete from public.entries where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('entries', v_n);
  delete from public.entry_imports where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('entry_imports', v_n);
  -- GOO-1040: the single-entry delete tombstones. They hold no content, but they are GoodParts'
  -- record of this account's entries, and every entry they fence is gone above.
  delete from public.entry_deletions where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('entry_deletions', v_n);
  delete from public.prompts where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('prompts', v_n);

  delete from public.part_visits where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_visits', v_n);
  delete from public.part_relationships where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_relationships', v_n);
  delete from public.part_depth_consents where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_depth_consents', v_n);
  delete from public.part_merge_history where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('part_merge_history', v_n);
  delete from public.parts_knowledge_base where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('parts_knowledge_base', v_n);
  -- After insights, so parts_expire_insights_on_delete finds nothing left to expire.
  delete from public.parts where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('parts', v_n);
  delete from public.persons where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('persons', v_n);

  delete from public.forecasts where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('forecasts', v_n);
  delete from public.memory where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('memory', v_n);
  delete from public.push_tokens where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('push_tokens', v_n);
  delete from public.live_activity_tokens where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('live_activity_tokens', v_n);
  -- No FK: per-user LLM telemetry from GoodParts' pipeline.
  delete from public.llm_calls where user_id = p_uid;
  get diagnostics v_n = row_count; v_rows := v_rows || jsonb_build_object('llm_calls', v_n);

  v_rows := v_rows || jsonb_build_object('queue_messages', v_queued);

  -- The shared profile keeps the account's quota, subscription and analytics id, but two of its
  -- columns describe GoodParts alone, and a user who comes back should start GoodParts afresh:
  --   * prompts_seeded_at: seed_prompts enqueues only while it is null, and the prompts it seeded
  --     and its queue are gone above, so leaving it set would never seed the user again;
  --   * last_forecast_notified: the forecast it refers to is gone.
  -- trial_entries_used is kept on purpose: it is a quota, and resetting it on a data delete would
  -- hand out a fresh trial for the asking. An update, not a delete: profiles stays shared.
  update public.profiles
     set prompts_seeded_at = null, last_forecast_notified = null,
         -- GOO-1040: content this account's synthesis read is gone; a run that started before
         -- this delete sees the epoch move and aborts its write.
         content_epoch = content_epoch + 1
   where user_id = p_uid;

  -- GoodParts' own residue still owed: the kinds register_goodparts_residue writes, including
  -- any left from an earlier delete or withdrawal. Account-level vendor records (PostHog person,
  -- RevenueCat subscriber) are not GoodParts copies and are not counted here.
  select count(*) into v_residue
    from public.deletion_register
   where user_id = p_uid
     and erased_at is null
     and artifact_kind in ('storage_object', 'assemblyai_transcript', 'assemblyai_upload');

  -- GOO-861: goodparts_data_deleted_at is the fence record_transcribe_egress and
  -- record_edge_llm_call check, so a request that was in flight when this ran cannot write its
  -- telemetry row afterwards. An upsert: profiles is created lazily on the first entry, and an
  -- account that has only transcribed has none, which would leave its fence unset. Every other
  -- column defaults.
  -- GOO-998: the last statement, stamped with clock_timestamp(), not now(). now() is this
  -- transaction's start, so a request that started while the delete ran slipped under the fence.
  insert into public.profiles (user_id, goodparts_data_deleted_at)
  values (p_uid, clock_timestamp())
  on conflict (user_id) do update set goodparts_data_deleted_at = excluded.goodparts_data_deleted_at;

  return jsonb_build_object('rows', v_rows, 'residue', v_residue);
end;
$function$;

-- Internal: only delete_app_data calls it, as owner. CREATE OR REPLACE keeps its grants; stated
-- again so this migration says what the client roles hold (20261002000018 revoked service_role).
revoke all on function public.delete_app_data_goodparts(uuid) from public, anon, authenticated, service_role;

-- 8. A claim carries the tombstones and the queued resynthesis with the entries ----------------------
-- claim_anonymous_data re-owns the anonymous account's entries to the signed-in one; their
-- tombstones go with them, or a queued take for a deleted anonymous entry would be admitted again
-- under the destination account. Its parts and persons go too, with the summaries delete_entry
-- cleared, so a resynthesis message queued for the anonymous account must follow them: the claim
-- moves its other queues by name and would leave this one naming a deleted user, so the cleared
-- text would never be rebuilt.
-- Rewritten in place (20261008000130's method): the body is read with pg_get_functiondef, which
-- keeps the oid, owner, grants and settings, and each statement is inserted after its anchor. Each
-- is skipped when already present; a moved anchor fails loudly rather than leaving the claim
-- without it.
do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_entries_anchor constant text :=
    'update public.entries              set user_id = v_uid where user_id = v_anon;';
  v_seed_anchor constant text := '  select count(*) into v_seeded from resent;';
  v_changed boolean := false;
begin
  if position('public.entry_deletions' in v_def) = 0 then
    if position(v_entries_anchor in v_def) = 0 then
      raise exception 'GOO-1040: the entries re-own statement in claim_anonymous_data was not found';
    end if;
    v_def := replace(v_def, v_entries_anchor, v_entries_anchor || E'\n'
      || '  -- GOO-1040: the deleted entries'' tombstones, so a replay of a deleted take stays refused.'
      || E'\n'
      || '  update public.entry_deletions      set user_id = v_uid where user_id = v_anon;');
    v_changed := true;
  end if;

  if position('pgmq.q_resynthesis' in v_def) = 0 then
    if position(v_seed_anchor in v_def) = 0 then
      raise exception 'GOO-1040: the seed_prompts re-send in claim_anonymous_data was not found';
    end if;
    -- Leased messages are taken too, as seed_prompts' are: a resynthesis run has no re-own
    -- handoff, and one left to its worker would rebuild nothing under the dead uid. The epoch is
    -- the destination's, which is the account the message now speaks for.
    v_def := replace(v_def, v_seed_anchor, v_seed_anchor || E'\n'
      || '  -- GOO-1040: a resynthesis queued by a single-entry delete follows the parts and persons it'
      || E'\n'
      || '  -- rebuilds. Deleted and re-sent, at the destination''s content epoch.'
      || E'\n'
      || '  with taken as ('
      || E'\n'
      || '    delete from pgmq.q_resynthesis'
      || E'\n'
      || '     where public.pgmq_payload(message)->>''user_id'' = v_anon::text'
      || E'\n'
      || '    returning public.pgmq_payload(message) as message'
      || E'\n'
      || '  ), resent as ('
      || E'\n'
      || '    select pgmq.send(''resynthesis'', message'
      || E'\n'
      || '             || jsonb_build_object(''user_id'', v_uid::text, ''epoch'','
      || E'\n'
      || '                  coalesce((select p.content_epoch from public.profiles p where p.user_id = v_uid), 0)))'
      || E'\n'
      || '      from taken'
      || E'\n'
      || '  )'
      || E'\n'
      || '  select count(*) into v_seeded from resent;');
    v_changed := true;
  end if;

  if v_changed then
    execute v_def;
  end if;
end;
$$;

-- 9. A removed link still names the part the entry fed --------------------------------------------
-- delete_entry scrubs the model text on the parts the entry mentions, read from entry_parts. A link
-- can go while the entry stays: analyze's crisis branch deletes the entry's links on a later
-- generation (GOO-659) after an earlier one wrote a part's summary, triggers, beliefs and
-- description from it; so do a re-run that no longer names the part, a merge and a user unlinking
-- it. The part keeps that text and nothing links it to the entry any more. entry_part_unlinks keeps
-- each removed (entry, part) pair, and delete_entry scrubs those parts too. A link removed with its
-- entry or its part records nothing (the row is already gone when this statement trigger reads).
-- A pair goes with its entry by cascade, but not with its part: a part absorbed by a merge stays
-- whole in the merge snapshot, and undo_merge brings it back under the same id, so the pair still
-- names both (eighth review). The text the absorbed part carried moves to the survivor, so
-- merge_parts and claim_anonymous_data's fold record the same pair for it (below). No user key:
-- the entry's cascade carries every account path. RLS on, no client grant.

create table if not exists public.entry_part_unlinks (
  entry_id    uuid not null references public.entries (id) on delete cascade,
  part_id     uuid not null,
  unlinked_at timestamptz not null default clock_timestamp(),
  primary key (entry_id, part_id)
);
-- An earlier draft cascaded the pair with its part.
alter table public.entry_part_unlinks drop constraint if exists entry_part_unlinks_part_id_fkey;

comment on table public.entry_part_unlinks is
  'GOO-1040: an entry_parts link removed while its entry and part both exist (analyze''s crisis '
  'branch, a re-run, a merge, a user unlink), and the same pair for the part a merge or a claim''s '
  'fold absorbed it into. Kept while the entry exists, the part gone or not (a merge snapshot and '
  'undo_merge keep its id). delete_entry scrubs these parts with the linked ones. Written only by '
  'the entry_parts_record_unlinks trigger, merge_parts and claim_anonymous_data; no client grant.';

create index if not exists entry_part_unlinks_part_idx on public.entry_part_unlinks (part_id);

alter table public.entry_part_unlinks enable row level security;
revoke all on table public.entry_part_unlinks from public, anon, authenticated, service_role;

create or replace function private.entry_parts_record_unlinks()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.entry_part_unlinks (entry_id, part_id)
  select distinct o.entry_id, o.part_id
    from removed o
   where o.part_id is not null
     and exists (select 1 from public.entries e where e.id = o.entry_id)
     and exists (select 1 from public.parts p where p.id = o.part_id)
  on conflict (entry_id, part_id) do nothing;
  return null;
end;
$$;

alter function private.entry_parts_record_unlinks() owner to postgres;
revoke all on function private.entry_parts_record_unlinks() from public, anon, authenticated, service_role;

drop trigger if exists entry_parts_record_unlinks on public.entry_parts;
create trigger entry_parts_record_unlinks
  after delete on public.entry_parts
  referencing old table as removed
  for each statement execute function private.entry_parts_record_unlinks();

-- A merge or a claim's fold moves the absorbed part's model text (description, triggers, beliefs)
-- onto the survivor, so each pair naming the absorbed part is recorded for the survivor too, before
-- the absorbed row goes. Rewritten in place as above; skipped when already present; fails loudly
-- when the anchor has moved or repeats.
do $$
declare
  v_def text := pg_get_functiondef('public.merge_parts(uuid,uuid,text,text)'::regprocedure);
  v_anchor constant text := E'  -- STEP 6 — delete the absorbed secondary.\n';
begin
  if position('entry_part_unlinks' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) then
    raise exception 'GOO-1040: an anchor in merge_parts was not found exactly once: %', v_anchor;
  end if;
  v_def := replace(v_def, v_anchor,
    E'  -- GOO-1040: a link the entry lost to the secondary still names the text it moves here.\n'
    || E'  insert into public.entry_part_unlinks (entry_id, part_id)\n'
    || E'  select u.entry_id, p_primary_part_id from public.entry_part_unlinks u\n'
    || E'   where u.part_id = p_secondary_part_id\n'
    || E'  on conflict (entry_id, part_id) do nothing;\n\n'
    || v_anchor);
  execute v_def;
end;
$$;

do $$
declare
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
  v_anchor constant text := E'  delete from public.parts\n   where id in (select anon_id from _part_fold);\n';
begin
  if position('entry_part_unlinks' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) <> length(v_anchor) then
    raise exception 'GOO-1040: an anchor in claim_anonymous_data was not found exactly once: %', v_anchor;
  end if;
  v_def := replace(v_def, v_anchor,
    E'  -- GOO-1040: a link an entry lost to a folded part still names the text the fold moved.\n'
    || E'  insert into public.entry_part_unlinks (entry_id, part_id)\n'
    || E'  select u.entry_id, f.target_id from public.entry_part_unlinks u\n'
    || E'    join _part_fold f on f.anon_id = u.part_id\n'
    || E'  on conflict (entry_id, part_id) do nothing;\n\n'
    || v_anchor);
  execute v_def;
end;
$$;

reset lock_timeout;
reset statement_timeout;
