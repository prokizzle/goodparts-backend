import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { connectDbSocket, DB_SOCKET_SILENCE_MS, type DbSocketTarget } from "../db-socket.ts";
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

  it("returns a connected socket that names its host, as postgres.js's TLS upgrade expects", async () => {
    const port = await listen();
    const socket = await connectDbSocket(at(port));
    expect(socket.remoteAddress).toBe("127.0.0.1");
    expect((socket as net.Socket & { host?: string }).host).toBe("127.0.0.1");
    socket.destroy();
  });

  it("destroys a socket that goes silent, with an error the GOO-756 streak counts as a dropped connection", async () => {
    const port = await listen();
    const socket = await connectDbSocket(at(port), { silenceMs: 50 });
    const failure = await closed(socket);
    expect(failure).toMatchObject({ code: "ETIMEDOUT" });
    expect(isTransientConnectionError(failure)).toBe(true);
  });

  // postgres.js's TLS upgrade strips every listener off this socket before wrapping it.
  it("still times out after every listener has been removed, as postgres.js's TLS upgrade does", async () => {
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
