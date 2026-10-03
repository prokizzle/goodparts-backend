-- prompts.payload is a JSON object or null, enforced (GOO-939 follow-up).
--
-- 20261003000002 converted the jsonb-string payloads that four worker writers produced (a
-- postgres.js bare `::jsonb` bind) and the worker now binds `::text::jsonb`. This makes the shape a
-- constraint, so the next writer that gets the bind wrong fails at its insert instead of silently
-- storing a value every `payload->>` reader and the app's payload reader treat as absent.
--
-- Lands after the worker deploy on purpose: revision goodparts-worker-00090-bnm (from 04d52656,
-- the GOO-939 merge) took 100% of traffic at 19:14Z on 2026-10-03, and the revision before it
-- still wrote strings. Production had 0 string payloads at that point and no prompt rows were
-- written between the repair and the deploy; the repair below is re-run anyway, for any row an old
-- instance wrote while draining.
--
-- The repair converts only a string whose text is a JSON object. A payload that is any other
-- non-object (a string of non-JSON, an array, a scalar) is left alone and fails the VALIDATE,
-- which fails this migration loudly rather than discarding data; there were none in production
-- (checked before this was pushed).
--
-- Plain `set`, not `set local`: the CLI applies migrations outside a transaction block, where
-- `set local` only warns (25P01) and bounds nothing. Both are reset at the end.
set lock_timeout = '5s';
set statement_timeout = '30s';

update public.prompts
   set payload = (payload #>> '{}')::jsonb
 where case
         when jsonb_typeof(payload) = 'string' and pg_input_is_valid(payload #>> '{}', 'jsonb')
           then jsonb_typeof((payload #>> '{}')::jsonb) = 'object'
         else false
       end;

-- NOT VALID first: the ADD takes its lock without scanning. The VALIDATE then scans under a
-- SHARE UPDATE EXCLUSIVE lock, which does not block the worker's inserts and updates. Because the
-- CLI runs each statement in its own transaction, the two are already separate.
alter table public.prompts drop constraint if exists prompts_payload_is_object;
alter table public.prompts add constraint prompts_payload_is_object
  check (payload is null or jsonb_typeof(payload) = 'object') not valid;
-- Even if an apply path ran this file as one transaction, the VALIDATE would hold the ADD's lock
-- only for a scan of prompts (125 rows in production on 2026-10-03), so it is instant.
-- squawk-ignore constraint-missing-not-valid
alter table public.prompts validate constraint prompts_payload_is_object;

reset lock_timeout;
reset statement_timeout;
