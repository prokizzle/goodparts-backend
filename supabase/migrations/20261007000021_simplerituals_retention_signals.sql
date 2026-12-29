-- Simple Rituals rows are signals of use for the orphaned anonymous account sweep (GOO-848,
-- GOO-898).
--
-- app_simplerituals is client-writable (authenticated CRUD, adopted by 20261007000020), so its
-- rows count as use, like the meditation, reflection and security-notice tables. Leaving them out
-- would make an account that used only Simple Rituals look idle, which is the direction that
-- leads to deletion. completions.updated_at and profile.updated_at are set by the client on every
-- upsert (default now() fires only on insert), so they follow the device clock; a skewed clock
-- either keeps data or is no worse than no signal. rituals has no updated_at, so only creating a
-- ritual counts; daily completions carry the regular signal. Must land before the schema is
-- exposed to PostgREST.
--
-- The body is 20261002000013's with the three Simple Rituals reads appended. create or replace
-- keeps the function's ACL and comment; the revoke is restated defensively.

set lock_timeout = '5s';
set statement_timeout = '30s';

create or replace function public.account_last_seen_at(p_uid uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(
    (select greatest(u.created_at, u.updated_at, u.last_sign_in_at)
       from auth.users u where u.id = p_uid),
    -- refreshed_at is a timestamp without time zone that GoTrue writes in UTC.
    (select max(greatest(s.created_at, s.updated_at, s.refreshed_at at time zone 'UTC'))
       from auth.sessions s where s.user_id = p_uid),
    (select max(greatest(r.created_at, r.updated_at))
       from auth.refresh_tokens r where r.user_id = p_uid::text),
    (select max(greatest(e.created_at, e.updated_at))
       from public.entries e where e.user_id = p_uid),
    (select greatest(p.created_at, p.updated_at, p.subscription_updated_at)
       from public.profiles p where p.user_id = p_uid),
    (select max(greatest(r.received_at, r.appeal_received_at))
       from public.rights_requests r where r.account_uid = p_uid),
    (select max(c.recorded_at) from public.consents c where c.user_id = p_uid),
    (select max(greatest(w.requested_at, w.reinstated_at))
       from public.processing_withdrawals w where w.user_id = p_uid),
    (select max(m.created_at) from public.meditation_sessions m where m.user_id = p_uid),
    (select max(r.created_at) from public.reflections r where r.user_id = p_uid),
    (select max(m.created_at) from public.meditation_meditation_sessions m where m.user_id = p_uid),
    (select max(r.created_at) from public.meditation_reflections r where r.user_id = p_uid),
    (select max(a.acked_at) from public.security_notice_acks a where a.user_id = p_uid),
    (select max(r.created_at) from app_simplerituals.rituals r where r.user_id = p_uid),
    (select max(c.updated_at) from app_simplerituals.completions c where c.user_id = p_uid),
    (select p.updated_at from app_simplerituals.profile p where p.user_id = p_uid)
  );
$$;

revoke all on function public.account_last_seen_at(uuid) from public, anon, authenticated, service_role;

reset lock_timeout;
reset statement_timeout;
