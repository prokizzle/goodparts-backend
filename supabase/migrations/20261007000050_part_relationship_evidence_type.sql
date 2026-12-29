-- GOO-975: each evidence row records the relationship type its entry asserted, and the system
-- read counts and lists only evidence whose type matches the edge (decisions 027 and 028).
--
-- The edge type is last-writer-wins (map-relationships upserts it), so before this column the
-- two-source floor counted entries that named the pair under any type. A null type is unknown and
-- never counts. Rows written by the current worker before it deploys the typed insert stay null:
-- the read fails closed until later entries assert the type. Production had no evidence rows when
-- this was written (2026-10-07 aggregate), so no visible edge disappears.
set lock_timeout = '5s';
set statement_timeout = '30s';

-- Migrations apply statement by statement, so each step can be re-run after a partial apply.
alter table public.part_relationship_evidence add column if not exists type text;
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'part_relationship_evidence_type_check'
       and conrelid = 'public.part_relationship_evidence'::regclass
  ) then
    alter table public.part_relationship_evidence
      add constraint part_relationship_evidence_type_check
        check (type is null or type in ('protective', 'triggering', 'blended', 'supportive', 'polarized')) not valid;
  end if;
end;
$$;

-- Backfill only what is provable: the mapping stage writes the edge (updated_at = now()) and inserts
-- the evidence row (first_seen_at = now()) in one transaction, so a row that shares both the
-- timestamp and the inserting transaction id with its edge was written by the run that last set
-- the edge type. Every other row stays null. Undo-restored rows never match (a subtransaction
-- re-inserts the edge), and an edge touched since by a verdict, merge or claim moved its
-- updated_at; both are left null on purpose. The statement is idempotent: re-run it after the
-- typed worker deploys to tag rows the previous worker revision wrote in between.
update public.part_relationship_evidence re
   set type = r.type
  from public.part_relationships r
 where r.id = re.relationship_id
   and re.type is null
   and re.first_seen_at = r.updated_at
   and re.xmin = r.xmin
   and r.type in ('protective', 'triggering', 'blended', 'supportive', 'polarized');

-- Carry the type through merges, claims and undo (the earlier bodies list columns explicitly).
create or replace function public.move_part_relationship_evidence_before_delete()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_source uuid := old.source_part_id;
  v_target uuid := old.target_part_id;
  v_owner uuid;
  v_survivor uuid;
  v_row record;
begin
  -- claim_anonymous_data folds anonymous part ids through this transaction-local map.
  if to_regclass('pg_temp._part_fold') is not null then
    execute 'select target_id from pg_temp._part_fold where anon_id = $1' into v_source using v_source;
    execute 'select target_id from pg_temp._part_fold where anon_id = $1' into v_target using v_target;
    v_source := coalesce(v_source, old.source_part_id);
    v_target := coalesce(v_target, old.target_part_id);
  else
    -- merge_parts records its complete pre-merge edge set before deleting duplicates.
    select case when v_source = h.secondary_part_id then h.primary_part_id else v_source end,
           case when v_target = h.secondary_part_id then h.primary_part_id else v_target end
      into v_source, v_target
      from public.part_merge_history h
     where h.user_id = old.user_id
       and h.undone_at is null
       and h.snapshot->'relationships' @> jsonb_build_array(jsonb_build_object('id', old.id))
     order by h.created_at desc limit 1;
    v_source := coalesce(v_source, old.source_part_id);
    v_target := coalesce(v_target, old.target_part_id);
  end if;

  if v_source = v_target then return old; end if;
  select p.user_id into v_owner from public.parts p where p.id = v_source;
  if v_owner is null then return old; end if;
  select r.id into v_survivor from public.part_relationships r
   where r.id <> old.id and r.user_id = v_owner
     and r.source_part_id = v_source and r.target_part_id = v_target
   limit 1;
  if v_survivor is null then return old; end if;

  for v_row in
    select entry_id, source_kind, first_seen_at, type
      from public.part_relationship_evidence where relationship_id = old.id
  loop
    insert into public.part_relationship_evidence
      (relationship_id, entry_id, user_id, source_kind, first_seen_at, type)
    values (v_survivor, v_row.entry_id, v_owner, v_row.source_kind, v_row.first_seen_at, v_row.type)
    on conflict (relationship_id, entry_id) do update
      set first_seen_at = least(public.part_relationship_evidence.first_seen_at, excluded.first_seen_at),
          -- One entry, two readings of the folded pair: a known type survives an unknown one, and two
          -- different known types cancel to null, which never counts (GOO-975).
          type = case
            when public.part_relationship_evidence.type is null then excluded.type
            when excluded.type is null or excluded.type = public.part_relationship_evidence.type
              then public.part_relationship_evidence.type
            else null
          end;
  end loop;
  return old;
end;
$$;

create or replace function public.restore_part_relationship_evidence_after_undo()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.undone_at is null and new.undone_at is not null then
    insert into public.part_relationship_evidence
      (relationship_id, entry_id, user_id, source_kind, first_seen_at, type)
    -- Snapshots taken before GOO-975 have no type key and restore null, which never counts.
    select e.relationship_id, e.entry_id, new.user_id, e.source_kind, e.first_seen_at,
           case when e.type in ('protective', 'triggering', 'blended', 'supportive', 'polarized') then e.type end
      from jsonb_to_recordset(coalesce(new.snapshot->'relationship_evidence', '[]'::jsonb))
        as e(relationship_id uuid, entry_id uuid, source_kind text, first_seen_at timestamptz, type text)
      join public.part_relationships r on r.id = e.relationship_id and r.user_id = new.user_id
      join public.entries en on en.id = e.entry_id and en.user_id = new.user_id
    on conflict (relationship_id, entry_id) do nothing;
  end if;
  return new;
end;
$$;

-- The export carries the type with each evidence row.
create or replace function public.export_account_data()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
set statement_timeout = '30s'
as $$
declare
  goo937_live constant boolean := public.refuse_dead_connector();
  v_uid uuid := auth.uid();
  v_account jsonb;
  -- Removed from every row. A new vector column on an exported table must be named here:
  -- export_covers_every_account_table_test.sql fails until it is.
  c_dropped constant text[] := array['embedding', 'embedding_hash', 'embedding_1024',
                                     'embedding_1024_hash', 'fcm_token'];
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if (auth.jwt() ->> 'client_id') is not null then
    raise exception 'export_refused_for_connector' using errcode = '42501';
  end if;
  perform public.assert_expected_caller(v_uid);

  select jsonb_build_object('id', u.id, 'created_at', u.created_at,
                            'is_anonymous', u.is_anonymous, 'email', u.email, 'phone', u.phone)
    into v_account
    from auth.users u
   where u.id = v_uid;
  if v_account is null then
    raise exception 'account_claimed' using errcode = '28000';
  end if;

  return jsonb_build_object(
    'format', 'goodparts-account-export',
    'format_version', 1,
    'exported_at', now(),
    'account', v_account,
    'profile', (select to_jsonb(t) - c_dropped from public.profiles t where t.user_id = v_uid),
    'entries', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.entries t where t.user_id = v_uid), '[]'::jsonb),
    'entry_imports', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.entry_imports t where t.user_id = v_uid), '[]'::jsonb),
    'entry_parts', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.entry_parts t where t.user_id = v_uid), '[]'::jsonb),
    'entry_persons', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.entry_persons t where t.user_id = v_uid), '[]'::jsonb),
    'parts', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.parts t where t.user_id = v_uid), '[]'::jsonb),
    'persons', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.persons t where t.user_id = v_uid), '[]'::jsonb),
    'part_relationships', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.part_relationships t where t.user_id = v_uid), '[]'::jsonb),
    -- The snapshot holds whole part rows as they were before a merge, embeddings included.
    'part_merge_history', coalesce((
      select jsonb_agg(
               (to_jsonb(t) - 'snapshot')
               || jsonb_build_object('snapshot',
                    (t.snapshot - 'primary' - 'secondary')
                    || case when t.snapshot ? 'primary'
                            then jsonb_build_object('primary', (t.snapshot -> 'primary') - c_dropped)
                            else '{}'::jsonb end
                    || case when t.snapshot ? 'secondary'
                            then jsonb_build_object('secondary', (t.snapshot -> 'secondary') - c_dropped)
                            else '{}'::jsonb end)
               order by t.created_at, t.id)
        from public.part_merge_history t where t.user_id = v_uid), '[]'::jsonb),
    'part_depth_consents', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.updated_at, t.part_id)
        from public.part_depth_consents t where t.user_id = v_uid), '[]'::jsonb),
    'part_visits', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.started_at, t.id)
        from public.part_visits t where t.user_id = v_uid), '[]'::jsonb),
    'part_suggestions', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.part_suggestions t where t.user_id = v_uid), '[]'::jsonb),
    'insights', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.insights t where t.user_id = v_uid), '[]'::jsonb),
    'insight_entries', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.insight_id, t.entry_id)
        from public.insight_entries t where t.user_id = v_uid), '[]'::jsonb),
    -- No user_id of its own: keyed through the caller's insights.
    'insight_parts', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.insight_id, t.part_id)
        from public.insight_parts t
        join public.insights i on i.id = t.insight_id
       where i.user_id = v_uid), '[]'::jsonb),
    'prompts', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.prompts t where t.user_id = v_uid), '[]'::jsonb),
    'forecast', (select to_jsonb(t) from public.forecasts t where t.user_id = v_uid),
    'memory', (select to_jsonb(t) from public.memory t where t.user_id = v_uid),
    -- The account's learned parts only: rows with no user_id are the shared corpus.
    'parts_knowledge_base', coalesce((
      select jsonb_agg(to_jsonb(t) - c_dropped order by t.created_at, t.id)
        from public.parts_knowledge_base t where t.user_id = v_uid), '[]'::jsonb),
    'reflections', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.reflections t where t.user_id = v_uid), '[]'::jsonb),
    'meditation_sessions', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.meditation_sessions t where t.user_id = v_uid), '[]'::jsonb),
    'meditation_reflections', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.meditation_reflections t where t.user_id = v_uid), '[]'::jsonb),
    'meditation_meditation_sessions', coalesce((
      select jsonb_agg(to_jsonb(t) order by t.created_at, t.id)
        from public.meditation_meditation_sessions t where t.user_id = v_uid), '[]'::jsonb),
    'processing_withdrawals', coalesce((
      select jsonb_agg(to_jsonb(t) - 'note' order by t.requested_at, t.id)
        from public.processing_withdrawals t where t.user_id = v_uid), '[]'::jsonb),
    -- The account's own privacy requests, from any channel, with exactly the fields
    -- my_rights_requests() returns: never the note, the reasons, handled_by, auth_method or the
    -- account id, which are the operator's record. No cap (my_rights_requests stops at 50).
    'rights_requests', coalesce((
      select jsonb_agg(jsonb_build_object(
               'ref', t.ref, 'kind', t.kind, 'channel', t.channel,
               'received_at', t.received_at, 'acknowledged_at', t.acknowledged_at,
               'ack_due_at', t.ack_due_at, 'due_at', coalesce(t.extended_due_at, t.due_at),
               'extended', t.extended_at is not null, 'responded_at', t.responded_at,
               'outcome', t.outcome, 'appeal_received_at', t.appeal_received_at,
               'appeal_due_at', t.appeal_due_at, 'appeal_decided_at', t.appeal_decided_at,
               'appeal_outcome', t.appeal_outcome)
             order by t.received_at, t.id)
        from public.rights_requests t where t.account_uid = v_uid), '[]'::jsonb),
    -- Which security notices the account acknowledged, and when, with the notice's app and the
    -- title it was shown. notice_id is the version: published text is never edited, a correction
    -- is a new notice. Never the operator's fields (created_by, published_by, ...) or account ids.
    -- Acks carried from a claimed anonymous journal are included and flagged, as consents are.
    'security_notice_acks', coalesce((
      select jsonb_agg(jsonb_build_object(
               'notice_id', t.notice_id, 'app', n.app, 'title', n.title,
               'acked_at', t.acked_at, 'carried', t.user_id <> v_uid)
             order by t.acked_at, t.id)
        from public.security_notice_acks t
        join public.security_notices n on n.id = t.notice_id
       where t.user_id = v_uid or t.carried_to = v_uid), '[]'::jsonb),
    -- Simple Rituals, from its app-owned schema when this database has it (see the function above).
    'part_relationship_evidence', coalesce((
      select jsonb_agg(jsonb_build_object(
               'relationship_id', e.relationship_id, 'entry_id', e.entry_id,
               'source_kind', e.source_kind, 'first_seen_at', e.first_seen_at, 'type', e.type)
             order by e.first_seen_at, e.relationship_id, e.entry_id)
        from public.part_relationship_evidence e where e.user_id = v_uid), '[]'::jsonb),
    'simplerituals', public.export_account_data_simplerituals(v_uid),
    -- Live rows first, then newest, as my_consents orders them; no cap.
    'consents', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', t.id, 'kind', t.kind, 'app', t.app, 'version', t.version,
               'disclosure_sha256', t.disclosure_sha256, 'channel', t.channel,
               'granted_at', t.granted_at, 'recorded_at', t.recorded_at,
               'revoked_at', t.revoked_at, 'revoked_by', t.revoked_by,
               'carried', t.user_id <> v_uid)
             order by (t.revoked_at is null) desc, t.recorded_at desc, t.id desc)
        from public.consents t where t.user_id = v_uid or t.carried_to = v_uid), '[]'::jsonb)
  );
end;
$$;

-- The system read counts and lists only evidence whose type matches the edge.
create or replace function private.system_relationship_candidates(p_uid uuid, p_part_id uuid default null)
returns setof public.system_edge_candidate
language sql stable security definer set search_path = '' as $$
  select r.id, r.type, r.user_verdict, r.user_verdict_type,
         s.id, s.name, s.role_category, s.description, s.summary, s.name_aliases, s.beliefs, s.triggers,
         t.id, t.name, t.role_category, t.description, t.summary, t.name_aliases, t.beliefs, t.triggers,
         coalesce((
           select jsonb_agg(jsonb_build_object(
             'entryId', e.id, 'createdAt', e.created_at, 'sourceKind', re.source_kind)
             order by e.created_at, e.id)
             from public.part_relationship_evidence re
             join public.entries e on e.id = re.entry_id and e.user_id = p_uid
            where re.relationship_id = r.id and re.user_id = p_uid and re.type = r.type
         ), '[]'::jsonb)
    from public.part_relationships r
    join public.parts s on s.id = r.source_part_id and s.user_id = p_uid
    join public.parts t on t.id = r.target_part_id and t.user_id = p_uid
   where r.user_id = p_uid
     and (p_part_id is null or s.id = p_part_id or t.id = p_part_id)
     and r.type = 'supportive'
     and upper(btrim(s.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
     and upper(btrim(t.role_category::text)) in ('EXILE', 'UNKNOWN')
     and not (upper(btrim(s.role_category::text)) = 'UNKNOWN' and upper(btrim(t.role_category::text)) = 'UNKNOWN')
     and upper(btrim(s.role_category::text)) <> 'SELF'
     and upper(btrim(t.role_category::text)) <> 'SELF'
     and (r.user_verdict is distinct from 'dismissed' or r.user_verdict_type is distinct from r.type)
     and (select count(distinct re.entry_id)
            from public.part_relationship_evidence re
            join public.entries e on e.id = re.entry_id and e.user_id = p_uid
           where re.relationship_id = r.id and re.user_id = p_uid and re.type = r.type
             and re.source_kind in ('lived_take', 'other_seed'))
         >= greatest(
              case when upper(btrim(s.role_category::text)) = 'UNKNOWN'
                     or upper(btrim(t.role_category::text)) = 'UNKNOWN' then 3 else 2 end
              - case when r.user_verdict = 'confirmed' and r.user_verdict_type = r.type then 1 else 0 end,
              1
            )

union all
select p.rep_id, 'polarized'::text,
       case when p.confirmed then 'confirmed' end, case when p.confirmed then 'polarized' end,
       s.id, s.name, s.role_category, s.description, s.summary, s.name_aliases, s.beliefs, s.triggers,
       t.id, t.name, t.role_category, t.description, t.summary, t.name_aliases, t.beliefs, t.triggers,
       coalesce((
         select jsonb_agg(jsonb_build_object(
           'entryId', e.id, 'createdAt', e.created_at, 'sourceKind', ev.source_kind)
           order by e.created_at, e.id)
           from (select distinct re.entry_id, re.source_kind
                   from public.part_relationship_evidence re
                  where re.relationship_id = any(p.rel_ids) and re.user_id = p_uid
                    and re.type = 'polarized') ev
           join public.entries e on e.id = ev.entry_id and e.user_id = p_uid
       ), '[]'::jsonb)
  from (
    select least(r.source_part_id, r.target_part_id) as a_id,
           greatest(r.source_part_id, r.target_part_id) as b_id,
           -- The row already oriented low id to high id represents the pair, so its id is stable.
           (array_agg(r.id order by (r.source_part_id < r.target_part_id) desc, r.id))[1] as rep_id,
           array_agg(r.id) as rel_ids,
           coalesce(bool_or(r.user_verdict = 'dismissed' and r.user_verdict_type = 'polarized'), false) as dismissed,
           coalesce(bool_or(r.user_verdict = 'confirmed' and r.user_verdict_type = 'polarized'), false) as confirmed
      from public.part_relationships r
     where r.user_id = p_uid and r.type = 'polarized' and r.source_part_id <> r.target_part_id
     group by 1, 2
  ) p
  join public.parts s on s.id = p.a_id and s.user_id = p_uid
  join public.parts t on t.id = p.b_id and t.user_id = p_uid
 where (p_part_id is null or p.a_id = p_part_id or p.b_id = p_part_id)
   and not p.dismissed
   and upper(btrim(s.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
   and upper(btrim(t.role_category::text)) in ('MANAGER', 'FIREFIGHTER', 'PROTECTOR', 'UNKNOWN')
   and not (upper(btrim(s.role_category::text)) = 'UNKNOWN' and upper(btrim(t.role_category::text)) = 'UNKNOWN')
   -- A pair whose other direction now carries another type is contested; hide it (GOO-975).
   and not exists (
     select 1 from public.part_relationships x
      where x.user_id = p_uid and x.type <> 'polarized'
        and least(x.source_part_id, x.target_part_id) = p.a_id
        and greatest(x.source_part_id, x.target_part_id) = p.b_id)
   and (select count(distinct re.entry_id)
          from public.part_relationship_evidence re
          join public.entries e on e.id = re.entry_id and e.user_id = p_uid
         where re.relationship_id = any(p.rel_ids) and re.user_id = p_uid
           and re.type = 'polarized'
           and re.source_kind in ('lived_take', 'other_seed'))
       >= greatest(
            case when upper(btrim(s.role_category::text)) = 'UNKNOWN'
                   or upper(btrim(t.role_category::text)) = 'UNKNOWN' then 3 else 2 end
            - case when p.confirmed then 1 else 0 end,
            1
          );
$$;

revoke all on function private.system_relationship_candidates(uuid, uuid) from public, anon, authenticated, service_role;

reset lock_timeout;
reset statement_timeout;
