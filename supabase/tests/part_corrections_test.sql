begin;
select plan(29);
insert into auth.users(id) values ('66100000-0000-0000-0000-000000000001'), ('66100000-0000-0000-0000-000000000002');
insert into public.entries(id,user_id,transcript) values ('66100000-0000-0000-0000-000000000010','66100000-0000-0000-0000-000000000001','A synthetic reflection about my parts.');
insert into public.parts(id,user_id,name,canonical_name,role_category) values
('66100000-0000-0000-0000-000000000011','66100000-0000-0000-0000-000000000001','Critic','critic','MANAGER'),
('66100000-0000-0000-0000-000000000012','66100000-0000-0000-0000-000000000001','Planner','planner','MANAGER');
set local role authenticated;
set local "request.jwt.claims" = '{"sub":"66100000-0000-0000-0000-000000000002","role":"authenticated"}';
select throws_ok($$select public.set_part_overrides('66100000-0000-0000-0000-000000000011','EXILE','rest')$$,'P0002','part_not_found','cross-user override refused');
set local "request.jwt.claims" = '{"sub":"66100000-0000-0000-0000-000000000001","role":"authenticated"}';
set local request.headers = '{"x-goodparts-expected-uid":"66100000-0000-0000-0000-000000000002"}';
select throws_ok($$select public.set_part_overrides('66100000-0000-0000-0000-000000000011','EXILE','rest')$$,'28000','session_mismatch','stale-session override refused');
-- rename and merge are account-scoped writes too, so they carry the same guard: a client
-- on a stale session must not apply a correction to whichever account its token now
-- resolves to (review catch on #482).
select throws_ok($$select public.rename_part('66100000-0000-0000-0000-000000000011','Renamed')$$,'28000','session_mismatch','stale-session rename refused');
select throws_ok($$select public.merge_parts('66100000-0000-0000-0000-000000000012','66100000-0000-0000-0000-000000000011')$$,'28000','session_mismatch','stale-session merge refused');
set local request.headers = '{}';
select lives_ok($$select public.rename_part('66100000-0000-0000-0000-000000000011','Tender Part')$$,'rename accepted');
select lives_ok($$select public.set_part_overrides('66100000-0000-0000-0000-000000000011','EXILE','Needs rest')$$,'overrides accepted');
set local role postgres;
select is((select name_aliases from public.parts where id='66100000-0000-0000-0000-000000000011'),array['Critic'],'old name retained');
select lives_ok($$select public.reconcile_part('66100000-0000-0000-0000-000000000001','66100000-0000-0000-0000-000000000010','Critic','MANAGER','wrong',0,null,null)$$,'old name redirects');
select is((select count(*)::int from public.parts where user_id='66100000-0000-0000-0000-000000000001'),2,'no duplicate minted');
select is((select role_category::text from public.parts where id='66100000-0000-0000-0000-000000000011'),'EXILE','user role preserved');
select is((select description from public.parts where id='66100000-0000-0000-0000-000000000011'),'Needs rest','user description preserved');
select is((select name from public.entry_parts where entry_id='66100000-0000-0000-0000-000000000010'),'Tender Part','appearance uses current name');
set local role authenticated;
select public.merge_parts('66100000-0000-0000-0000-000000000012','66100000-0000-0000-0000-000000000011');
set local role postgres;
select lives_ok($$select public.reconcile_part('66100000-0000-0000-0000-000000000001','66100000-0000-0000-0000-000000000010','Critic','MANAGER','wrong',0,null,null)$$,'merge carries aliases');
select is((select role_category::text from public.parts where id='66100000-0000-0000-0000-000000000012'),'EXILE','secondary user role carried into model-owned primary');
set local role authenticated;
select public.set_part_overrides('66100000-0000-0000-0000-000000000012',null,null);
set local role postgres;
select public.reconcile_part('66100000-0000-0000-0000-000000000001','66100000-0000-0000-0000-000000000010','Critic','FIREFIGHTER','new evidence',0,null,null);
select is((select role_category::text from public.parts where id='66100000-0000-0000-0000-000000000012'),'FIREFIGHTER','clear returns role to model');
select is((select description from public.parts where id='66100000-0000-0000-0000-000000000012'),'new evidence','clear returns description to model');
select throws_ok($$select public.reconcile_part('66100000-0000-0000-0000-000000000002','66100000-0000-0000-0000-000000000010','Critic','MANAGER',null,0,null,null)$$,'P0002','entry_not_found','cross-user reconciliation refused');
set local role authenticated;
select lives_ok($$select public.undo_merge((select merge_id from public.get_undoable_merge('66100000-0000-0000-0000-000000000012')))$$,'undo restores correction metadata');
set local role postgres;
select is((select role_category_set_by from public.parts where id='66100000-0000-0000-0000-000000000011'),'user','restored secondary retains ownership');
set local role authenticated;
select public.set_part_overrides('66100000-0000-0000-0000-000000000012','PROTECTOR','Primary verdict');
select public.merge_parts('66100000-0000-0000-0000-000000000012','66100000-0000-0000-0000-000000000011');
set local role postgres;
select is((select role_category::text from public.parts where id='66100000-0000-0000-0000-000000000012'),'PROTECTOR','primary user role wins conflicting secondary verdict');
select is((select description from public.parts where id='66100000-0000-0000-0000-000000000012'),'Primary verdict','primary user description wins');
-- Old persisted snapshots predate these columns. Undo must supply their defaults.
update public.part_merge_history set snapshot = jsonb_set(jsonb_set(snapshot, '{primary}',
  (snapshot->'primary') - 'name_aliases' - 'role_category_set_by' - 'description_set_by'), '{secondary}',
  (snapshot->'secondary') - 'name_aliases' - 'role_category_set_by' - 'description_set_by')
where user_id='66100000-0000-0000-0000-000000000001' and undone_at is null;
set local role authenticated;
select lives_ok($$select public.undo_merge((select merge_id from public.get_undoable_merge('66100000-0000-0000-0000-000000000012')))$$,'pre-migration snapshots remain undoable');
set local role postgres;
select is((select name_aliases from public.parts where id='66100000-0000-0000-0000-000000000011'),array[]::text[],'legacy undo uses empty aliases');
select is((select role_category_set_by from public.parts where id='66100000-0000-0000-0000-000000000012'),'model','legacy undo restores model ownership');
-- Clearing an override must return the part to the reclassifier, not just to model
-- ownership: REVIEWABLE needs set_by = 'model' AND reviewed_at is null, so a stamp left
-- behind retires the part from review permanently (review catch on #482).
set local role postgres;
update public.parts set role_category_reviewed_at = now()
  where id = '66100000-0000-0000-0000-000000000012';
set local role authenticated;
select public.set_part_overrides('66100000-0000-0000-0000-000000000012','PROTECTOR','Owned again');
set local role postgres;
select is((select role_category_reviewed_at is null from public.parts
            where id = '66100000-0000-0000-0000-000000000012'),
          false, 'setting an override leaves an existing review stamp alone');
set local role authenticated;
select public.set_part_overrides('66100000-0000-0000-0000-000000000012',null,null);
set local role postgres;
select is((select role_category_reviewed_at is null and role_category_set_by = 'model'
             from public.parts where id = '66100000-0000-0000-0000-000000000012'),
          true, 'clearing it makes the part reviewable again');

-- The rollout guard: a writer that is not one of the correction RPCs -- an old worker
-- binary still running the former direct UPSERT during a migration-first rollout -- must
-- not be able to revert a correction.
set local role authenticated;
select public.set_part_overrides('66100000-0000-0000-0000-000000000012','PROTECTOR','Primary verdict');
set local role postgres;
create temp table guard_before as
  select frequency from public.parts where id='66100000-0000-0000-0000-000000000012';
-- The bypass is transaction-local and the RPC above just set it. Clear it to stand where
-- that old binary stands: its own transaction, having called none of these RPCs.
select set_config('app.part_corrections', '', true);
update public.parts set role_category = 'MANAGER', description = 'stale model guess',
       name_aliases = '{}', frequency = frequency + 1
  where id = '66100000-0000-0000-0000-000000000012';
select is((select role_category::text from public.parts where id='66100000-0000-0000-0000-000000000012'),
          'PROTECTOR','a non-RPC write cannot revert a user-owned role');
select is((select description from public.parts where id='66100000-0000-0000-0000-000000000012'),
          'Primary verdict','a non-RPC write cannot revert a user-owned description');
-- The appearance bump alongside it still lands: the trigger drops the clobber, not the
-- statement. Failing the statement would fail the analyze stage, and ENTRY_STAGES is
-- terminal -- defending a description would cost the whole entry.
select is((select frequency from public.parts where id='66100000-0000-0000-0000-000000000012'),
          (select frequency + 1 from guard_before),
          'the legitimate columns of the same write still apply');
select * from finish();
rollback;
