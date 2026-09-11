-- GOO-453: record the gateway's reasoning-token breakdown per call.
--
-- Every worker call requests reasoning suppression (effort:"none"), so a
-- nonzero value here means the serving provider IGNORED it — the signal behind
-- the 2026-08-14 incident, where reasoning burn truncated every stage of the
-- first organic entry after the gateway cutover and failed it terminally.
-- Nullable on purpose: null = provider reported no breakdown, 0 = reported and
-- truly none. The dashboard warn (next migration) keys on > 0.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.llm_calls
  add column if not exists reasoning_tokens integer;
