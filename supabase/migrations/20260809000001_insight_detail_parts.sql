-- GOO-413: store genuinely expanded insight copy and the parts the model explicitly
-- cited. The short body remains the card summary; detail_body is nullable so existing
-- insights and a sparse model response degrade to today's UI.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.insights add column detail_body text;

create table public.insight_parts (
  insight_id uuid        not null references public.insights(id) on delete cascade,
  part_id    uuid        not null references public.parts(id)    on delete cascade,
  created_at timestamptz not null default now(),
  primary key (insight_id, part_id)
);

alter table public.insight_parts enable row level security;

create policy insight_parts_select_own on public.insight_parts
  for select to authenticated using (
    exists (
      select 1 from public.insights
       where insights.id = insight_parts.insight_id
         and insights.user_id = (select auth.uid())
    )
  );

-- Model-derived evidence is server-written. Clients may read their rows but cannot
-- manufacture a link between an insight and a part.
grant select on table public.insight_parts to authenticated;
