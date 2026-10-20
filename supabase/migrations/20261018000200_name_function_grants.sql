-- GOO-1134: the name functions keep only the EXECUTE grants something uses.
--
-- The GOO-1031 mapping found two kinds of leftover default grant (supabase/tests/
-- name_function_grants_test.sql pins the result):
--
--   1. service_role still holds Supabase's default EXECUTE on the name helpers (the
--      replace_name_occurrences pair, union_capped_text, the relationship helpers) and on three
--      client RPCs (merge_parts, merge_persons, confirm_part_suggestion). 20261002000018 (GOO-926)
--      revoked the same default from the uid-taking helpers; these were not in its set. Nothing
--      calls any of them with a service key: the worker connects as postgres, which owns them,
--      and every other caller is a SECURITY DEFINER function, which runs as its owner. The three
--      RPCs act only on auth.uid(), so a service key gets nothing from them but a refusal.
--   2. canonicalize_part_name was revoked from public and anon only (20260703000001), so
--      authenticated kept the default EXECUTE that migration's comment said it did not have. The
--      function is pure, so the grant exposed nothing, but the comment was wrong.
--
-- Grants only: no function body changes, so no caller behaves differently. reconcile_person and
-- reconcile_person_sealed call the relationship helpers and canonicalize_part_name, but as their
-- owner, for whom a grant is never checked.

set lock_timeout = '5s';
set statement_timeout = '30s';

revoke all on function public.replace_name_occurrences(text, text, text) from service_role;
revoke all on function public.regex_quote(text) from service_role;
revoke all on function public.union_capped_text(text[], text[], integer) from service_role;
revoke all on function public.relationship_normalize(text) from service_role;
revoke all on function public.relationship_class(text) from service_role;
revoke all on function public.relationship_display(text) from service_role;
revoke all on function public.relationships_conflict(text, text) from service_role;
revoke all on function public.relationships_conflict_named(text, text) from service_role;
revoke all on function public.relationship_qualified(text, text) from service_role;
revoke all on function public.person_merge_relationship_aliases(text, text, text, text) from service_role;

revoke all on function public.merge_parts(uuid, uuid, text, text) from service_role;
revoke all on function public.merge_persons(uuid, uuid, text) from service_role;
revoke all on function public.confirm_part_suggestion(uuid, text) from service_role;

revoke all on function public.canonicalize_part_name(text) from public, anon, authenticated, service_role;
comment on function public.canonicalize_part_name(text) is
  'Owner-only: the definer RPCs and reconcile functions call it as their owner, and the worker '
  'connects as postgres. No client or service role holds EXECUTE (GOO-1134).';

reset statement_timeout;
reset lock_timeout;
