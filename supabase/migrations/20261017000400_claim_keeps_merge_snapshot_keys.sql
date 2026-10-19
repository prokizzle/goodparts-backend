-- GOO-1135 — claim_anonymous_data keeps every key of a merge snapshot it re-owns.
--
-- WHY
--   merge_parts records the secondary part's Visit ids under the snapshot's 'visits' key
--   (GOO-607), and undo_merge points exactly those Visits back at the recreated secondary.
--   claim_anonymous_data rebuilt each snapshot it re-owned with jsonb_build_object from four
--   named keys (primary, secondary, entry_parts, relationships), so every other key was dropped.
--   'relationship_evidence' came back only because its preserve trigger restores it. 'visits'
--   was lost: undoing, after sign-in, a merge made before it left the secondary's Visits on the
--   survivor. The rewrite's own comment says "a key added later is left alone, which is the safe
--   direction"; the code did the opposite.
--
-- WHAT THIS DOES
--   The rebuilt object is merged onto the original snapshot (v_hist.snapshot || ...). The four
--   rewritten keys still replace their originals; every other key, 'visits' included, is kept
--   verbatim. Visit ids need no remapping: the claim re-owns part_visits rows in place and moves
--   a folded part's Visits to the target, keeping their ids, and the primary_part_id repoint
--   above already sends undo_merge to the part they now sit on.
--   Rewritten in place from the live definition (20261002000008 and every guard since), as
--   20261009012000 does for export_account_data. CREATE OR REPLACE keeps the oid, owner, grants
--   and comment. The anchor must occur exactly once, and a re-run is a no-op.
--
-- SAFE TO MERGE
--   No signature, result or error changes. Only snapshots claimed after it applies change.
--   A snapshot claimed earlier has already lost its 'visits' key and still restores no Visits,
--   as a merge recorded before GOO-607 does. Order: merge (auto-applies), no deploy needed.
set lock_timeout = '5s';
set statement_timeout = '60s';

do $$
declare
  c_anchor constant text := E'       set snapshot = jsonb_build_object(\n';
  c_fixed constant text :=
    E'       -- GOO-1135: merged onto the original, so a key not rewritten here (visits) is kept.\n'
    || E'       set snapshot = v_hist.snapshot || jsonb_build_object(\n';
  v_def text := pg_get_functiondef('public.claim_anonymous_data(uuid)'::regprocedure);
begin
  if position('v_hist.snapshot || jsonb_build_object(' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, c_anchor, ''))) / length(c_anchor) <> 1 then
    raise exception 'GOO-1135: claim_anonymous_data(uuid) does not rebuild its merge snapshot exactly once';
  end if;
  execute replace(v_def, c_anchor, c_fixed);
end $$;

reset statement_timeout;
reset lock_timeout;
