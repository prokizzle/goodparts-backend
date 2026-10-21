-- GOO-1132 — an undo while a claim rekey is outstanding lists the rows it restores (decision 031).
--
-- WHY
--   The claim rekey reseals the claimed live rows first, then the destination's merge snapshots
--   (claim-snapshots.ts). Between the two, undo_merge can put a snapshot's rows back as live rows,
--   sealed values under the source's key included, and nothing listed them for the reseal: the
--   rekey would finish and shred the key those rows still need (review of #1133).
--
-- WHAT THIS DOES
--   undo_merge, after it has restored the snapshot's rows, lists each of them in
--   private.claim_sealed_reowns under every claim source whose rekey is still outstanding for the
--   account (a deletion_register claim_rekey row not yet erased). The rekey's guard
--   (claim_rekey_waits_for_listed_rows) then keeps it outstanding, and its next pass reseals them;
--   a listed row already under the destination's key is simply unlisted. With no rekey outstanding
--   nothing is listed. An anchored splice of the live function body, after the relationships
--   restore and inside the same exception block.
--
-- Statement by statement; every statement is safe to re-run.
set lock_timeout = '5s';
set statement_timeout = '60s';

do $$
declare
  v_def text := pg_get_functiondef('public.undo_merge(uuid)'::regprocedure);
  v_anchor constant text :=
       E'    insert into public.part_relationships\n'
    || E'      select * from jsonb_populate_recordset(null::public.part_relationships,\n'
    || E'                                             v_hist.snapshot->''relationships'');\n';
  v_splice constant text :=
       E'\n'
    || E'    -- GOO-1132: rows restored while a claim rekey is outstanding may hold sealed values under\n'
    || E'    -- that claim''s source key again. List them for the reseal, under each outstanding source;\n'
    || E'    -- the rekey waits for them (claim_rekey_waits_for_listed_rows).\n'
    || E'    insert into private.claim_sealed_reowns (table_name, row_id, source_id, destination_id)\n'
    || E'    select t.table_name, t.row_id, d.artifact_ref::uuid, v_uid\n'
    || E'      from public.deletion_register d\n'
    || E'      cross join (\n'
    || E'        select ''parts''::text as table_name, (v_hist.snapshot->''primary''->>''id'')::uuid as row_id\n'
    || E'        union all select ''parts'', (v_hist.snapshot->''secondary''->>''id'')::uuid\n'
    || E'        union all select ''entry_parts'', (e->>''id'')::uuid\n'
    || E'          from jsonb_array_elements(coalesce(v_hist.snapshot->''entry_parts'', ''[]''::jsonb)) e\n'
    || E'        union all select ''part_relationships'', (r->>''id'')::uuid\n'
    || E'          from jsonb_array_elements(coalesce(v_hist.snapshot->''relationships'', ''[]''::jsonb)) r\n'
    || E'      ) t\n'
    || E'     where d.user_id = v_uid and d.artifact_kind = ''claim_rekey'' and d.erased_at is null\n'
    || E'       and t.row_id is not null\n'
    || E'    on conflict do nothing;\n';
begin
  if position('insert into private.claim_sealed_reowns' in v_def) > 0 then
    return;
  end if;
  if (length(v_def) - length(replace(v_def, v_anchor, ''))) / length(v_anchor) <> 1 then
    raise exception 'undo_merge: the relationships restore anchor is not there exactly once';
  end if;
  execute replace(v_def, v_anchor, v_anchor || v_splice);
end
$$;

reset statement_timeout;
reset lock_timeout;
