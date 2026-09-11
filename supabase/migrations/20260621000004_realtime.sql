-- Enable Supabase Realtime on entries so the client can watch pipeline progress
-- (replaces the Firestore onSnapshot). RLS still applies — a user only receives
-- change events for their own rows. Idempotent.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'entries'
  ) then
    alter publication supabase_realtime add table public.entries;
  end if;
end $$;
