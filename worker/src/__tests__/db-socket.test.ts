import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { connectDbSocket, DB_SOCKET_SILENCE_MS, dbSocketOption, type DbSocketTarget } from "../db-socket.ts";
import { isTransientConnectionError } from "../db-transient.ts";

// GOO-759: a socket the network has black-holed (packets dropped, no RST) leaves postgres.js
// waiting on a query until TCP gives up, about 15 minutes. These run against a real localhost
// server that accepts and then says nothing, which is what such a socket looks like from here.

const servers: net.Server[] = [];
const peers: net.Socket[] = [];

afterEach(async () => {
  for (const peer of peers.splice(0)) peer.destroy();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** A server that accepts connections and answers `onConnection` for each. */
async function listen(onConnection: (peer: net.Socket) => void = () => {}): Promise<number> {
  const server = net.createServer((peer) => {
    peers.push(peer);
    onConnection(peer);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

const at = (port: number) => ({ host: ["127.0.0.1"], port: [port], connect_timeout: 30 });

function closed(socket: net.Socket): Promise<Error | undefined> {
  return new Promise((resolve) => {
    let failure: Error | undefined;
    socket.on("error", (e) => (failure = e));
    socket.on("close", () => resolve(failure));
  });
}

describe("connectDbSocket", () => {
  it("bounds silence well above the worker's slowest query", () => {
    // pg_stat_statements on 2026-09-25: the worker's slowest statements finish in about 100 ms.
    expect(DB_SOCKET_SILENCE_MS).toBe(60_000);
  });

  it("returns a connected plain socket when TLS is off", async () => {
    const port = await listen();
    const socket = await connectDbSocket(at(port));
    expect(socket.remoteAddress).toBe("127.0.0.1");
    expect(socket).not.toBeInstanceOf(tls.TLSSocket);
    socket.destroy();
  });

  it("destroys a socket that goes silent, with an error the GOO-756 streak counts as a dropped connection", async () => {
    const port = await listen();
    const socket = await connectDbSocket(at(port), { silenceMs: 50 });
    const failure = await closed(socket);
    expect(failure).toMatchObject({ code: "ETIMEDOUT" });
    expect(isTransientConnectionError(failure)).toBe(true);
  });

  // Listener-free on purpose: postgres.js's close handler strips every listener, and its own
  // TLS upgrade (no longer used) did so before wrapping, which disarmed a socket.setTimeout.
  it("still times out after every listener has been removed", async () => {
    const port = await listen();
    const socket = await connectDbSocket(at(port), { silenceMs: 50 });
    socket.removeAllListeners();
    const failure = await closed(socket);
    expect(failure).toMatchObject({ code: "ETIMEDOUT" });
  });

  it("keeps a socket while bytes keep arriving, and times it out once they stop", async () => {
    const port = await listen((peer) => {
      let sent = 0;
      const tick = setInterval(() => {
        peer.write("x");
        sent += 1;
        if (sent === 6) clearInterval(tick);
      }, 25);
    });
    const socket = await connectDbSocket(at(port), { silenceMs: 60 });
    socket.resume();
    const started = Date.now();
    const failure = await closed(socket);
    // Six writes 25 ms apart keep it alive for about 150 ms; only the silence after ends it.
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(failure).toMatchObject({ code: "ETIMEDOUT" });
  });

  it("rejects a refused connection with Node's own error", async () => {
    const port = await listen();
    await new Promise((r) => servers.pop()!.close(r));
    await expect(connectDbSocket(at(port))).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });

  it("bounds the connect by connect_timeout", async () => {
    // A socket that never connects, like a SYN the network drops.
    const connect = () => new net.Socket();
    await expect(
      connectDbSocket({ ...at(1), connect_timeout: 0.05 }, { connect }),
    ).rejects.toMatchObject({ code: "CONNECT_TIMEOUT" });
  });
});

describe("postgres.js on a silent database", () => {
  it("fails the query with a dropped-connection error instead of waiting", async () => {
    const port = await listen(); // accepts, never answers the startup message
    const sql = postgres({
      host: "127.0.0.1",
      port,
      ssl: false,
      max: 1,
      connect_timeout: 30,
      ...{ socket: (options: DbSocketTarget) => connectDbSocket(options, { silenceMs: 50 }) },
    } as postgres.Options<Record<string, never>>);
    try {
      const failure = await sql`select 1`.catch((e: unknown) => e);
      expect(isTransientConnectionError(failure)).toBe(true);
    } finally {
      await sql.end({ timeout: 0 });
    }
  });
});

// Production negotiates TLS (sslmode=require). connectDbSocket does the SSLRequest and the TLS
// handshake itself and hands postgres.js the TLS socket, so the socket the silence bound destroys
// is the one postgres.js holds. These drive a server that answers the SSLRequest with 'S',
// completes a real TLS handshake, and then says nothing.
describe("postgres.js on a silent database over TLS", () => {
  let dir: string;
  let key: Buffer;
  let cert: Buffer;

  beforeAll(() => {
    // A throwaway self-signed certificate, made per run so no key is committed.
    dir = mkdtempSync(join(tmpdir(), "db-socket-tls-"));
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
    ], { stdio: "ignore" });
    key = readFileSync(join(dir, "key.pem"));
    cert = readFileSync(join(dir, "cert.pem"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** A server that grants TLS, completes the handshake, then says nothing. Counts handshakes. */
  async function silentTlsServer(): Promise<{ port: number; handshakes: () => number }> {
    let handshakes = 0;
    const port = await listen((peer) => {
      peer.once("data", () => {
        peer.write("S");
        const secure = new tls.TLSSocket(peer, { isServer: true, key, cert });
        secure.on("secure", () => (handshakes += 1));
        secure.on("error", () => {});
      });
    });
    return { port, handshakes: () => handshakes };
  }

  function client(port: number) {
    return postgres({
      host: "127.0.0.1",
      port,
      ssl: false,
      max: 1,
      connect_timeout: 30,
      ...dbSocketOption({ silenceMs: 50, tls: {} }),
    } as postgres.Options<Record<string, never>>);
  }

  it("hands postgres.js a TLS socket", async () => {
    const { port } = await silentTlsServer();
    const socket = await connectDbSocket(at(port), { tls: {} });
    // Read on the client: under TLS 1.3 it finishes before the server's 'secure' event.
    expect(socket).toBeInstanceOf(tls.TLSSocket);
    expect((socket as tls.TLSSocket).getProtocol()).toMatch(/^TLSv1\.[23]$/);
    socket.destroy();
  });

  it("fails the query with a dropped-connection error", async () => {
    const { port, handshakes } = await silentTlsServer();
    const sql = client(port);
    try {
      const failure = await sql`select 1`.catch((e: unknown) => e);
      expect(handshakes()).toBe(1);
      expect(failure).toMatchObject({ code: "ETIMEDOUT" });
      expect(isTransientConnectionError(failure)).toBe(true);
    } finally {
      await sql.end({ timeout: 0 });
    }
  });

  // The window #620's review found: ending the client at once after a kill used to write a
  // Terminate into a TLS socket whose raw socket was already destroyed, and its EBADF reached no
  // listener. Vitest fails the run on any unhandled error, so no wait belongs here.
  it("ends the client straight after a kill with nothing left unhandled", async () => {
    for (let round = 0; round < 5; round += 1) {
      const { port } = await silentTlsServer();
      const sql = client(port);
      const failure = await sql`select 1`.catch((e: unknown) => e);
      expect(failure).toMatchObject({ code: "ETIMEDOUT" });
      await sql.end({ timeout: 0 });
    }
  });

  // CVE-2021-23222: bytes after the 'S', before the handshake, are unencrypted and could be
  // injected on the path. libpq refuses them; so does this.
  it("rejects bytes sent after the TLS answer and before the handshake", async () => {
    const port = await listen((peer) => peer.once("data", () => peer.write("Sinjected")));
    await expect(connectDbSocket(at(port), { tls: {} })).rejects.toMatchObject({ code: "SSL_UNEXPECTED_DATA" });
  });

  it("rejects a server that refuses TLS, as sslmode=require does", async () => {
    const port = await listen((peer) => peer.once("data", () => peer.write("N")));
    await expect(connectDbSocket(at(port), { tls: {} })).rejects.toMatchObject({ code: "SSL_REFUSED" });
  });
});
