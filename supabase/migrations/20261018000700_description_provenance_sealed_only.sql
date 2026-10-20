-- GOO-1146 B1 — a sealed-only description is a description to its provenance (decision 031).
--
-- WHY
--   A model answer whose prompt showed an opened value is written sealed-only: the plaintext
--   column null, its `_enc` set (GOO-1146 PR-B2). parts_track_description_provenance stamped
--   description_model_written_at only when the plaintext description was set, so a sealed-only
--   model description went unmarked, and delete_entry, which clears a part's description only
--   when that stamp proves the model wrote it, would leave it behind after the entry it came from
--   is deleted.
--
-- WHAT THIS DOES
--   The live trigger function (pg_get_functiondef) with three changes:
--   * an UPDATE under app.seal_only (the sealer, a reseal, verify-and-repair) keeps the stamp,
--     before anything else: it writes no new text, and rule S2 refuses it changing the stamp;
--   * a description is its plaintext or a sealed copy the seal guard will keep: no stamp only when
--     both are null. The guard runs after this trigger (zz_), so a sealed copy it is about to null
--     does not count: on a re-own (rule B), or a plaintext change that does not rewrite it (rule A);
--   * "the text did not change" also compares the sealed copy when the plaintext is null.
--   Every in-sync row behaves as before: its plaintext decides, and the sealer already ran under
--   app.seal_only with the plaintext unchanged.
--
-- SAFE TO MERGE BEFORE THE WORKER DEPLOYS
--   Nothing writes a sealed-only description yet. A trigger function replaced in place.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

create or replace function private.parts_track_description_provenance()
returns trigger
language plpgsql
set search_path = ''
as $function$
declare
  v_model_write constant boolean :=
    coalesce(current_setting('app.part_corrections', true), '') <> 'rpc'
    and current_user not in ('authenticated', 'anon');
  -- The sealed copy as the seal guard (zz_seal_guard, after this trigger) will leave it: nulled
  -- on a change of owner (rule B), and on a plaintext change that does not rewrite it (rule A).
  v_sealed_kept constant boolean :=
    new.description_enc is not null
    and (tg_op = 'INSERT'
         or (new.user_id is not distinct from old.user_id
             and (new.description is not distinct from old.description
                  or new.description_enc is distinct from old.description_enc)));
begin
  if tg_op = 'UPDATE' and coalesce(current_setting('app.seal_only', true), '') = 'on' then
    -- A seal-only write (the sealer, a reseal, verify-and-repair) writes no new description, and
    -- rule S2 refuses it changing this column: the stamp stays.
    new.description_model_written_at := old.description_model_written_at;
  -- A description is its plaintext or, written sealed-only (GOO-1146), its sealed copy alone.
  elsif (new.description is null and not v_sealed_kept)
     or new.description_set_by is distinct from 'model' then
    new.description_model_written_at := null;
  elsif tg_op = 'UPDATE' and new.description is not distinct from old.description
        and (new.description is not null or new.description_enc is not distinct from old.description_enc) then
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
$function$;
