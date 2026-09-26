# 018 — The worker's database sockets carry a silence bound

Decided 2026-09-25 (GOO-759, PR #617). Delegated to the implementer; the reasoning is below so a
later change can hold to it or reverse it knowingly.

## Context

A socket the network black-holes (packets dropped, no RST) holds the query on it until TCP gives
up: about 15 minutes with Linux defaults, and unknown under gVisor. Nothing throws, so the
GOO-756 dropped-connection streak stays quiet, and #610's stale-loop check reports it only
after 20 minutes. No transcription, pipeline, prompt or deletion work runs meanwhile.

## Decision

`backend/worker/src/db-socket.ts` opens the worker's database sockets (postgres.js's `socket`
option, spread in by `db.ts`). A socket that has moved no byte in either direction for
**60 s** is destroyed with an `ETIMEDOUT` error. postgres.js fails the queries on it and opens
a new socket for the next one. `isTransientConnectionError` counts `ETIMEDOUT` as a dropped
connection, so the GOO-756 streak logs a one-off and reports a run.

Silence is read by polling `bytesRead + bytesWritten` four times per window, not with
`socket.setTimeout`.

The socket also negotiates TLS itself: it sends the SSLRequest, fails on anything but `S` (as
sslmode=require does), completes the handshake without verifying the certificate (as
postgres.js's `ssl: "require"` did), and hands postgres.js the TLS socket with `ssl: false`. So
the socket the bound destroys is the one postgres.js holds (see Consequences). Checked against the
production Supavisor pooler: `S`, TLS 1.3, SNI set to the pooler host.

## Alternatives rejected

- **`statement_timeout`**. The server enforces it, and its error travels back on the dead
  socket. Behind the Supavisor transaction pooler, a session `SET` would also not persist.
- **postgres.js's own timeout.** Version 3.4.9 has none per query. `connect_timeout` covers
  only the connect, and `idle_timeout` only a socket with nothing in flight.
- **`query.cancel()` from a timer.** It sends a CancelRequest on a new connection, but the
  query settles only when the server answers on the old socket, which never happens here.
- **TCP keepalive** (postgres.js sets 60 s). It probes an idle socket only, not one waiting on
  unacknowledged data.
- **`socket.setTimeout`.** postgres.js removes every listener from a socket: its TLS upgrade
  (`secure()`) did so before wrapping, and its `close` handler does so on every close. A
  `timeout` listener then fires into nothing. I checked this against a local TLS server. A unit
  test strips the listeners and still sees the socket destroyed.
- **Leaving TLS to postgres.js and destroying the raw socket under it** (the first version,
  #617). The TLS socket postgres.js held still read as open for one I/O phase after the kill, and
  a write it made there failed with `EBADF` after its `close` handler had removed every listener:
  an uncaught exception. Shutdown's `sql.end()` could land there (review of #620).
- **Patching or forking postgres.js.** That means more to carry than one supported option.

## Why 60 s

- The worker's slowest statements in production `pg_stat_statements` (2026-09-25) take about
  100 ms.
- No `sql.begin` transaction awaits anything but queries. All LLM, embedding and HTTP calls
  finish before the transaction opens (audit of all 23 sites and the entry-owner lock bodies,
  GOO-759).
- An idle pooled socket is closed by `idle_timeout` (20 s) first.

## Consequences

- **A lock wait past 60 s is cut.** The one legitimate silence is a wait on the blocking account
  advisory lock (`lock_account_for_write`, `pg_advisory_xact_lock`). The server rolls the
  transaction back, pgmq redelivers the message, and the event is reported as a dropped
  connection, not as lock contention. A lock held that long is itself a fault, and before this
  it hung the loop.
- **No write lands on a killed socket.** The bound destroys the socket postgres.js holds, which
  reads as closed at once, and postgres.js writes (`terminate()` included) only to a socket that
  reads as open. A test ends the client straight after a kill over TLS, five times, with nothing
  left unhandled; vitest fails a run on any unhandled error.
- **The worker owns the TLS negotiation.** SNI, the SSLRequest and the no-verify policy now live in
  `db-socket.ts` rather than postgres.js. `DB_SSL=disable` (the local stack) still turns TLS off.
- **Reversible, in two edits that go together.** In `db.ts`, remove the `dbSocketOption` spread
  AND restore `ssl: process.env.DB_SSL === "disable" ? false : "require"` in place of `ssl: false`.
  Removing only the spread leaves `ssl: false`, and postgres.js would then connect over plain TCP:
  the database connection would silently lose encryption.
- **Re-check on a postgres.js upgrade.** Confirm the `socket` option is still called per
  connection, that `ssl: false` with it still skips postgres.js's own SSLRequest, and that
  `terminate()` still checks `readyState` before writing. If a per-query timeout ships upstream,
  prefer it.
