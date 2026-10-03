-- Repair prompts.payload rows stored as a JSON string instead of an object (GOO-939).
--
-- Four worker writers bound `JSON.stringify(x)` to a bare `$n::jsonb`. postgres.js resolves that
-- parameter as jsonb and serializes the JS string a second time, so the column held the string
-- "{\"suggestedName\": ...}" rather than the document. All 23 payload rows in production were
-- strings (2026-10-03). The worker now binds `::text::jsonb`; this converts the rows already
-- written.
--
-- What the strings broke, and what this turns back on:
--   * the app's payload reader (journalPrompts.ts toPayload) accepts only objects, so every
--     shipped bundle dropped the payload: rename suggestions never showed, and merges ignored the
--     suggested name and reason. Object rows work on those bundles as they are; no app change;
--   * suggest-prompts' category-gap guard (`payload->>'kind' = 'role_category_gap'`) never
--     matched, so a dismissed or answered category question came back. It now matches, and a
--     user who already dealt with a question moves on to the next one in the pool.
--
-- Converts only a string whose text is a JSON object; anything else is left as it is rather than
-- failing the migration. The CASE fixes the order of evaluation, so the cast runs only on text
-- pg_input_is_valid has accepted.
--
-- Not a constraint yet. This applies on merge, while the old worker revision is still serving
-- and still writing strings; a CHECK (jsonb_typeof(payload) = 'object') would fail its inserts
-- until the worker deploy. A follow-up migration, after the deploy, re-runs this repair and adds
-- the constraint.
--
-- The repair resets updated_at on the rows it touches (prompts_set_updated_at), which for a
-- dismissed or answered row is the only record of when the user resolved it. Accepted: 23 rows,
-- and the only reader, suggest-prompts' asked history, is ordered by it but not filtered by it.
-- Disabling the trigger around the UPDATE would risk leaving it off if the statement failed,
-- because the CLI does not run this file in a transaction.
--
-- Second step: an open part merge question whose suggestedName merge_parts would now refuse loses
-- that key. With string payloads the app never saw the name and merged under the primary's; once
-- the payload is readable it passes the name as p_name, and merged_name_collision (a third part
-- has that canonical) or invalid_part_name ('' canonical) would fail every tap. Without the key
-- the app keeps the primary's name, as it did before. The worker applies the same rule to new
-- prompts (detect-duplicates mergeableSuggestedName).
--
-- Plain `set`, not `set local`: the CLI applies migrations outside a transaction block, where
-- `set local` only warns (25P01) and bounds nothing (20261001000002 has the detail). Both are
-- reset at the end.
set lock_timeout = '5s';
set statement_timeout = '30s';

update public.prompts
   set payload = (payload #>> '{}')::jsonb
 where case
         when jsonb_typeof(payload) = 'string' and pg_input_is_valid(payload #>> '{}', 'jsonb')
           then jsonb_typeof((payload #>> '{}')::jsonb) = 'object'
         else false
       end;

update public.prompts q
   set payload = q.payload - 'suggestedName'
 where q.status = 'open' and q.type = 'disambiguate' and q.target_kind = 'part'
   and jsonb_typeof(q.payload) = 'object'
   and jsonb_typeof(q.payload -> 'suggestedName') = 'string'
   and (public.canonicalize_part_name(q.payload ->> 'suggestedName') = ''
        or exists (
          select 1 from public.parts p
           where p.user_id = q.user_id
             and p.canonical_name = public.canonicalize_part_name(q.payload ->> 'suggestedName')
             and p.id is distinct from q.target_id
             and p.id is distinct from q.target_id_2));

reset lock_timeout;
reset statement_timeout;
