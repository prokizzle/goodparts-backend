-- GOO-952: retain the source entries for every relationship edge. No backfill: the old
-- `evidence` text has no reliable entry provenance, and existing edges gain evidence on
-- their next mapping run.
set lock_timeout = '5s';
set statement_timeout = '30s';

create table public.part_relationship_evidence (
  relationship_id uuid not null references public.part_relationships(id) on delete cascade,
  entry_id uuid not null references public.entries(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  source_kind text not null check (source_kind in (
    'lived_take', 'journal_export', 'other_seed', 'unsent_letter'
  )),
  first_seen_at timestamptz not null default now(),
  primary key (relationship_id, entry_id)
);

create index part_relationship_evidence_entry_idx
  on public.part_relationship_evidence (entry_id);
create index part_relationship_evidence_user_idx
  on public.part_relationship_evidence (user_id, relationship_id);

alter table public.part_relationship_evidence enable row level security;
create policy part_relationship_evidence_select_own
  on public.part_relationship_evidence for select to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.part_relationships r
       where r.id = relationship_id and r.user_id = (select auth.uid())
    )
    and exists (
      select 1 from public.entries e
       where e.id = entry_id and e.user_id = (select auth.uid())
    )
  );
create policy part_relationship_evidence_connector_session_live
  on public.part_relationship_evidence as restrictive for all to authenticated
  using ((auth.jwt() ->> 'client_id') is null or public.connector_session_live())
  with check ((auth.jwt() ->> 'client_id') is null or public.connector_session_live());
revoke all on public.part_relationship_evidence from public, anon, authenticated;
grant select on public.part_relationship_evidence to authenticated;

comment on table public.part_relationship_evidence is
  'GOO-952: owned source entries for a part relationship; unsent-letter rows are recorded but distinguishable for read-time exclusion.';

reset lock_timeout;
reset statement_timeout;
