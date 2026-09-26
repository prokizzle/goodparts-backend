-- GOO-706 — list_visits takes an optional kind, so "the last five practices" is five practices.
--
-- WHY. The self-finding screen lists the caller's newest self-finding practices. list_visits
-- (20260925000003_part_visits.sql) could filter by part but not by kind, so the app asked for
-- every Visit (p_part_id null) in a window of 50 and dropped the part Visits itself. A user with
-- more than 50 part Visits newer than their last practice saw none, and the server's cap of 200
-- means no window size fixes that. The filter belongs where the limit is applied.
--
-- THE PARAMETER. `p_kind text default null`: null lists every kind, as before; 'part' or
-- 'self_finding' lists only that kind. Any other value raises invalid_visit_kind (22023), the
-- same refusal create_visit gives, rather than quietly returning nothing. It comes last, so
-- every existing call (positional or named, with or without p_limit) resolves unchanged and
-- app bundles that never send it keep working.
--
-- WHY DROP, NOT REPLACE. A new parameter is a new signature. CREATE OR REPLACE would add an
-- overload beside list_visits(uuid, integer), and a call naming only p_part_id and p_limit would
-- then be ambiguous between the two. The old one is dropped, so exactly one list_visits exists.
-- DROP takes its grants with it, so they are restated exactly as 20260925000003 set them:
-- nothing for public or anon, EXECUTE for authenticated. supabase/tests/client_grant_surface_test.sql
-- asserts the new signature.
--
-- The body is otherwise the 20260925000003 definition verbatim: security definer, the same
-- search_path, the expected-caller check, the same order and the same 1..200 limit. A read, so
-- it stays open after a withdrawal of collection (GOO-669).

set lock_timeout = '5s';
set statement_timeout = '30s';

drop function public.list_visits(uuid, integer);

create function public.list_visits(
  p_part_id uuid default null,
  p_limit   integer default 50,
  p_kind    text default null
)
returns table (
  id uuid, kind text, part_id uuid, prompt_id text, stance text, label text, note text,
  started_at timestamptz, completed_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public, pgmq, extensions
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  perform public.assert_expected_caller(v_uid);
  if p_kind is not null and p_kind not in ('part', 'self_finding') then
    raise exception 'invalid_visit_kind' using errcode = '22023';
  end if;
  return query
    select v.id, v.kind, v.part_id, v.prompt_id, v.stance, v.label, v.note, v.started_at, v.completed_at
      from public.part_visits v
     where v.user_id = v_uid
       and (p_part_id is null or v.part_id = p_part_id)
       and (p_kind is null or v.kind = p_kind)
     order by v.completed_at desc, v.id
     limit least(greatest(coalesce(p_limit, 50), 1), 200);
end;
$$;

revoke all on function public.list_visits(uuid, integer, text) from public, anon, authenticated;
grant execute on function public.list_visits(uuid, integer, text) to authenticated;

reset lock_timeout;
reset statement_timeout;
