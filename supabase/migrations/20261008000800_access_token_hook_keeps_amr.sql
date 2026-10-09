-- GOO-1042: record on the access-token hook that it must never change amr.
--
-- The vault (GOO-1028, decision 031 item 6) admits a token only when every amr method is
-- anonymous or oauth (the id_token grant). That refusal is what keeps a session minted with the
-- service-role key (admin generate_link: magiclink, otp, recovery) away from content. The hook
-- runs on every token GoTrue issues; if it ever rewrote or dropped amr it would silently defeat
-- that allowlist. session_apps_test.sql section F pins the behaviour; this restates the function
-- comment so the rule sits next to the code. Comment only: no behaviour, grant or owner changes.

-- Session-level: migrations apply outside a transaction block, where `set local` is a no-op.
set lock_timeout = '5s';
set statement_timeout = '30s';

comment on function private.custom_access_token_hook(jsonb) is
  'GOO-855: GoTrue''s custom access token hook. Sets claims.app from private.session_apps (asserted '
  'rows only while is_anonymous is true), or, for a token with a client_id, from that client''s '
  'private.oauth_client_apps row when auth.oauth_clients holds it live, confidential and with an '
  'auth method other than none, and otherwise not at all (a public client never). Read-only; never raises, a cancel '
  'included. supabase_auth_admin only. Disable the hook before dropping or renaming this. '
  'It must never change any claim but app, and above all never amr: the vault (GOO-1028, decision '
  '031) refuses tokens by their amr methods, and a rewritten amr would defeat that allowlist '
  '(GOO-1042; pinned by session_apps_test.sql section F).';

reset statement_timeout;
reset lock_timeout;
