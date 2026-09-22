-- GOO-710 — per-part, revocable consent for exile-forward reflection.
-- The worker reads this table with service credentials. Clients may change consent only through
-- the account-scoped RPC below; direct table privileges stay revoked.

set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table public.part_depth_consents (
  user_id    uuid not null references auth.users(id) on delete cascade,
  part_id    uuid not null references public.parts(id) on delete cascade,
  status     text not null check (status in ('not_yet', 'granted', 'revoked')),
  granted_at timestamptz,
  revoked_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (user_id, part_id),
  constraint part_depth_consents_timestamps check (
    (status = 'granted' and granted_at is not null and revoked_at is null)
    or (status = 'revoked' and revoked_at is not null)
    or (status = 'not_yet' and granted_at is null and revoked_at is null)
  )
);

create index part_depth_consents_part_idx on public.part_depth_consents (part_id, user_id);
alter table public.part_depth_consents enable row level security;

create or replace function public.set_part_depth_consent(p_part_id uuid, p_status text)
returns void
language plpgsql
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
  perform public.lock_account_for_write(v_uid);

  if p_status not in ('not_yet', 'granted', 'revoked') then
    raise exception 'invalid_depth_consent' using errcode = '22023';
  end if;
  if not exists (select 1 from public.parts where id = p_part_id and user_id = v_uid) then
    raise exception 'part_not_found' using errcode = 'P0002';
  end if;

  insert into public.part_depth_consents (user_id, part_id, status, granted_at, revoked_at)
  values (
    v_uid,
    p_part_id,
    p_status,
    case when p_status = 'granted' then now() end,
    case when p_status = 'revoked' then now() end
  )
  on conflict (user_id, part_id) do update set
    status = excluded.status,
    granted_at = case
      when excluded.status = 'granted' then excluded.granted_at
      when excluded.status = 'revoked' then public.part_depth_consents.granted_at
      else null
    end,
    revoked_at = excluded.revoked_at,
    updated_at = now();
end;
$$;

revoke all on table public.part_depth_consents from public, anon, authenticated;
revoke all on function public.set_part_depth_consent(uuid, text) from public, anon, authenticated;
grant execute on function public.set_part_depth_consent(uuid, text) to authenticated;
