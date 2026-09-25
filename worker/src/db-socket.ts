import net from "node:net";

/**
 * The database socket, opened here rather than by postgres.js so it can carry a silence bound
 * (GOO-759).
 *
 * A socket the network black-holes (packets dropped, no RST) leaves the query on it waiting
 * until TCP gives up: about 15 minutes with Linux defaults, and unknown under gVisor. Nothing
 * throws in that time, so the GOO-756 streak stays quiet, and only #610's stale-loop check
 * notices, after 20 minutes. None of the usual bounds reach it:
 * - postgres.js 3.4.9 has no per-query timeout.
 * - `statement_timeout` is enforced by the server, and its error travels back on the same dead
 *   socket. Behind the Supavisor transaction pooler a session `SET` would not stick either.
 * - `query.cancel()` sends a CancelRequest on a new connection, but the query's promise only
 *   settles when the server answers on the old one, which never happens.
 * - TCP keepalive probes only an idle socket, not one with a query in flight.
 *
 * So the socket itself is destroyed once no byte has crossed it for DB_SOCKET_SILENCE_MS.
 * postgres.js then fails every query on it with that error, and opens a new socket for the
 * next. The error's code is ETIMEDOUT, which isTransientConnectionError counts as a dropped
 * connection, so a one-off is logged and a run is reported by the GOO-756 streak.
 *
 * Silence, not query time: any byte in either direction, TLS records included, starts the count
 * again. An idle pooled socket is ended by postgres.js's `idle_timeout` (20 s, db.ts) long
 * before this fires.
 *
 * Watched by polling the socket's byte counters, not with `socket.setTimeout`: postgres.js's
 * TLS upgrade calls `removeAllListeners()` on this socket before wrapping it, which strips a
 * 'timeout' listener, and the timeout then fires into nothing. The counters keep moving under
 * TLS, and destroying this socket fails the TLS socket on top of it with the same error.
 */
export const DB_SOCKET_SILENCE_MS = 60_000;

/**
 * postgres.js's `socket` option: a function that returns a connected socket. Supported at
 * runtime (3.4.9, src/connection.js createSocket) but missing from its type definitions, so
 * callers spread this in.
 */
export const dbSocketOption = { socket: connectDbSocket } as Record<string, unknown>;

/** What postgres.js passes its `socket` option: the connection's parsed hosts and ports. */
export interface DbSocketTarget {
  readonly host: readonly string[];
  readonly port: readonly number[];
  /** Seconds, as postgres.js's own option. It starts its timer only once this resolves. */
  readonly connect_timeout: number;
}

export interface DbSocketOptions {
  readonly silenceMs?: number;
  /** Opens the raw socket; tests pass one that never connects. */
  readonly connect?: (port: number, host: string) => net.Socket;
}

function timeoutError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** How many times per silence window the counters are read. */
const CHECKS_PER_WINDOW = 4;

/** Destroy `socket` once its byte counters have not moved for `silenceMs`. */
function watchSilence(socket: net.Socket, silenceMs: number): void {
  let seen = -1;
  let quietSince = Date.now();
  const check = setInterval(() => {
    if (socket.destroyed) {
      clearInterval(check);
      return;
    }
    const bytes = socket.bytesRead + socket.bytesWritten;
    if (bytes !== seen) {
      seen = bytes;
      quietSince = Date.now();
      return;
    }
    if (Date.now() - quietSince < silenceMs) return;
    clearInterval(check);
    socket.destroy(timeoutError(`database socket silent for ${silenceMs} ms`, "ETIMEDOUT"));
  }, Math.max(1, Math.floor(silenceMs / CHECKS_PER_WINDOW)));
  // Never the reason the process stays up.
  check.unref();
}

/**
 * Open a TCP socket to the first host, bounded by `connect_timeout`, and arm the silence bound
 * on it. postgres.js does the TLS upgrade on top (its `secure()` wraps this socket, and reads
 * `socket.host` for SNI), so a TLS connection is covered too. One host only: the worker's
 * DATABASE_URL names one.
 */
export function connectDbSocket(
  target: DbSocketTarget,
  { silenceMs = DB_SOCKET_SILENCE_MS, connect = (port, host) => net.connect(port, host) }: DbSocketOptions = {},
): Promise<net.Socket> {
  const host = target.host[0];
  const port = target.port[0];
  if (host === undefined || port === undefined) {
    return Promise.reject(new Error("database socket: no host to connect to"));
  }
  return new Promise((resolve, reject) => {
    const socket = connect(port, host);
    const connectTimer = setTimeout(() => {
      socket.destroy();
      reject(timeoutError(`database connect to ${host}:${port} timed out`, "CONNECT_TIMEOUT"));
    }, target.connect_timeout * 1000);
    socket.once("error", (error) => {
      clearTimeout(connectTimer);
      reject(error);
    });
    socket.once("connect", () => {
      clearTimeout(connectTimer);
      // The one-shot error listener above stays: postgres.js adds its own only after this
      // resolves, and an error in between must not go unhandled.
      Object.assign(socket, { host });
      watchSilence(socket, silenceMs);
      resolve(socket);
    });
  });
}
