// Temporary compatibility ingress for callbacks whose URL was fixed before GOO-945.
// This image contains no worker, database client, credentials or queue loop.
import http from 'node:http';

export function relayTarget(base, path) {
  const target = new URL(base);
  if (target.protocol !== 'https:' || target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    throw new Error('RELAY_TARGET must be an HTTPS origin');
  }
  // Concatenate rather than URL-resolve: a // path must not choose an arbitrary host.
  return new URL(target.origin + path);
}

export function createRelay(base) {
  relayTarget(base, '/');
  return http.createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    if (req.method !== 'POST' || !['/webhooks/transcription', '/webhooks/revenuecat'].includes(req.url?.split('?')[0])) {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) { res.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const headers = {};
      for (const name of ['authorization', 'content-type', 'x-transcription-secret']) {
        if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
      }
      const upstream = await fetch(relayTarget(base, req.url), {
        method: 'POST', headers, body: Buffer.concat(chunks),
        redirect: 'error', signal: AbortSignal.timeout(25_000),
      });
      // Preserve retry semantics, without logging callback bodies or authentication headers.
      res.writeHead(upstream.status).end(await upstream.text());
    } catch {
      if (!res.headersSent) res.writeHead(502).end();
    }
  });
}

if (process.argv[1]?.endsWith('/relay/index.mjs')) {
  createRelay(process.env.RELAY_TARGET).listen(Number(process.env.PORT ?? 8080));
}
