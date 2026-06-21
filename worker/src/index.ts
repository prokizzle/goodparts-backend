import http from "node:http";
import { config } from "./config.ts";
import { closeDb } from "./db.ts";
import { runLoop, stop } from "./worker.ts";

// Cloud Run requires the container to listen on $PORT; this also serves health.
const server = http.createServer((req, res) => {
  if (req.url === "/health" || req.url === "/") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(config.port, () => console.log(`worker: health server on :${config.port}`));

const loop = runLoop().catch((err) => {
  console.error("worker: fatal loop error", err);
  process.exitCode = 1;
});

async function shutdown(signal: string): Promise<void> {
  console.log(`worker: ${signal} received, shutting down`);
  stop();
  server.close();
  await loop;
  await closeDb();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
