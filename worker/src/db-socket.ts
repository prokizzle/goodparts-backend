import net from "node:net";
import tls from "node:tls";

/**
 * The database socket, opened here rather than by postgres.js so it can carry a silence bound
 * (GOO-759; the alternatives and consequences are in decision 018).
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
 * So the socket postgres.js talks to is destroyed once no byte has crossed the connection for
 * DB_SOCKET_SILENCE_MS. postgres.js then fails every query on it with that error, and opens a
 * new socket for the next. The error's code is ETIMEDOUT, which isTransientConnectionError
 * counts as a dropped connection, so a one-off is logged and a run is reported by the GOO-756
 * streak.
 *
 * Silence, not query time: any byte in either direction, TLS records included, starts the count
 * again. An idle pooled socket is ended by postgres.js's `idle_timeout` (20 s, db.ts) long
 * before this fires. Watched by polling byte counters, which no listener removal can disarm.
 *
 * The TLS upgrade is done here too, and postgres.js is given the TLS socket with `ssl: false`.
 * Left to postgres.js, its `secure()` wraps the raw socket in a TLS socket this module never
 * sees, so the only thing to destroy was the raw socket underneath. The TLS socket then still
 * read as open for one I/O phase, and a write postgres.js made in it (shutdown's `sql.end()`
 * Terminate) failed with EBADF after its `close` handler had removed every listener: an
 * uncaught exception. Destroying the socket postgres.js holds marks it closed at once, and
 * postgres.js writes to a socket only while it reads as open.
 */
export const DB_SOCKET_SILENCE_MS = 60_000;

/** What postgres.js passes its `socket` option: the connection's parsed hosts and ports. */
export interface DbSocketTarget {
  readonly host: readonly string[];
  readonly port: readonly number[];
  /** Seconds, as postgres.js's own option. It starts its timer only once this resolves. */
  readonly connect_timeout: number;
}

export interface DbSocketOptions {
  readonly silenceMs?: number;
  /**
   * Negotiate TLS as libpq's sslmode=require does: ask with an SSLRequest, fail if the server
   * refuses, and do not verify the certificate. Extra options go to `tls.connect`. False for a
   * plain TCP connection, like the local stack's.
   */
  readonly tls?: false | tls.ConnectionOptions;
  /** Opens the raw socket; tests pass one that never connects. */
  readonly connect?: (port: number, host: string) => net.Socket;
}

/**
 * postgres.js's `socket` option, which returns a connected socket. Supported at runtime (3.4.9,
 * src/connection.js createSocket) but missing from its type definitions, so callers spread this
 * in. Pass postgres.js `ssl: false` with it: the socket arrives with TLS already negotiated.
 */
export function dbSocketOption(options: DbSocketOptions): Record<string, unknown> {
  return { socket: (target: DbSocketTarget) => connectDbSocket(target, options) };
}

function codedError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

/** How many times per silence window the counters are read. */
const CHECKS_PER_WINDOW = 4;

/**
 * Destroy `socket` once `wire`'s byte counters have not moved for `silenceMs`. They are the same
 * socket on plain TCP; under TLS, `wire` is the raw socket, whose counters include TLS records.
 */
function watchSilence(socket: net.Socket, wire: net.Socket, silenceMs: number): void {
  let seen = -1;
  let quietSince = Date.now();
  const check = setInterval(() => {
    if (socket.destroyed) {
      clearInterval(check);
      return;
    }
    const bytes = wire.bytesRead + wire.bytesWritten;
    if (bytes !== seen) {
      seen = bytes;
      quietSince = Date.now();
      return;
    }
    if (Date.now() - quietSince < silenceMs) return;
    clearInterval(check);
    socket.destroy(codedError(`database socket silent for ${silenceMs} ms`, "ETIMEDOUT"));
  }, Math.max(1, Math.floor(silenceMs / CHECKS_PER_WINDOW)));
  // Never the reason the process stays up.
  check.unref();
}

/** Postgres's SSLRequest: length 8, then the request code 80877103. */
const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);

/** Ask the server for TLS on `raw` and wrap it. Resolves with the TLS socket once it is secure. */
function negotiateTls(raw: net.Socket, host: string, options: tls.ConnectionOptions): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    raw.once("data", (answer) => {
      // 'S' is yes. 'N', or anything else, is no, and sslmode=require does not fall back.
      if (answer[0] !== 0x53) {
        reject(codedError("database server refused TLS", "SSL_REFUSED"));
        return;
      }
      // The answer is exactly one byte. In TLS the server speaks only after the client's hello,
      // which is sent below, so nothing legitimate can follow the 'S' in this chunk. Bytes that do
      // arrived before encryption and could be injected by anyone on the path: libpq refuses them
      // too (CVE-2021-23222). Refuse rather than hand them to the TLS layer or drop them.
      if (answer.length !== 1) {
        reject(codedError("database server sent data before the TLS handshake", "SSL_UNEXPECTED_DATA"));
        return;
      }
      const secure = tls.connect({
        socket: raw,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: false,
        ...options,
      });
      // Left attached: postgres.js adds its own listener only after the socket is handed over.
      secure.once("error", reject);
      secure.once("secureConnect", () => resolve(secure));
    });
    raw.write(SSL_REQUEST);
  });
}

/**
 * Open a socket to the first host, negotiate TLS on it when asked, and arm the silence bound on
 * the socket postgres.js will hold. `connect_timeout` bounds all of it, the TLS handshake
 * included. One host only: the worker's DATABASE_URL names one.
 */
export function connectDbSocket(
  target: DbSocketTarget,
  {
    silenceMs = DB_SOCKET_SILENCE_MS,
    tls: tlsOptions = false,
    connect = (port, host) => net.connect(port, host),
  }: DbSocketOptions = {},
): Promise<net.Socket> {
  const host = target.host[0];
  const port = target.port[0];
  if (host === undefined || port === undefined) {
    return Promise.reject(new Error("database socket: no host to connect to"));
  }
  const raw = connect(port, host);
  const opened = new Promise<net.Socket>((resolve, reject) => {
    // Left attached for the same reason as the TLS socket's.
    raw.once("error", reject);
    raw.once("connect", () => {
      if (tlsOptions === false) resolve(raw);
      else negotiateTls(raw, host, tlsOptions).then(resolve, reject);
    });
  });
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    connectTimer = setTimeout(
      () => reject(codedError(`database connect to ${host}:${port} timed out`, "CONNECT_TIMEOUT")),
      target.connect_timeout * 1000,
    );
  });
  return Promise.race([opened, timedOut]).then(
    (socket) => {
      clearTimeout(connectTimer);
      watchSilence(socket, raw, silenceMs);
      return socket;
    },
    (error: unknown) => {
      clearTimeout(connectTimer);
      raw.destroy();
      throw error;
    },
  );
}
