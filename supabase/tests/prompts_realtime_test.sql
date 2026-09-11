-- prompts must be published to Supabase Realtime, or the client's live prompt-swap is
-- silently inert. This is a publication/replication property with no runtime error when
-- absent — the subscription simply never fires — so nothing else would catch its loss.
begin;
select plan(4);

select is(
  (select count(*)::int from pg_publication_tables
     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'prompts'),
  1,
  'prompts is published to supabase_realtime so prompt changes reach subscribers'
);

-- Without FULL, a DELETE writes only the primary key, leaving Realtime unable to
-- evaluate user_id = auth.uid() against the old row — so it withholds the event and a
-- client showing a deleted prompt never learns to drop it.
select is(
  (select relreplident::text from pg_class where oid = 'public.prompts'::regclass),
  'f',
  'prompts uses REPLICA IDENTITY FULL so DELETE events survive the RLS check'
);

-- The guarantee that makes publishing this table safe: subscribers only ever receive
-- their own rows. Asserting the POLICY'S PREDICATE, not just that a policy exists —
-- counting policies would pass unchanged if the qualifier were widened to `using (true)`,
-- which is precisely the change that would turn this publication into a leak. Matched
-- with LIKE rather than exact text because Postgres reformats the stored expression
-- (it renders as `user_id = ( SELECT auth.uid() AS uid)`).
select is(
  (select count(*)::int from pg_policies
     where schemaname = 'public' and tablename = 'prompts' and cmd = 'SELECT'
       and qual like '%user_id%' and qual like '%auth.uid()%'),
  1,
  'the SELECT policy scopes rows to the owner via auth.uid(), not merely exists'
);

-- Realtime honours RLS per subscriber, so a SELECT policy granted to anon would publish
-- every user's prompts to an unauthenticated socket.
select is(
  (select count(*)::int from pg_policies
     where schemaname = 'public' and tablename = 'prompts' and cmd = 'SELECT'
       and 'anon' = any(roles)),
  0,
  'no SELECT policy exposes prompts to anon'
);

select * from finish();
rollback;
