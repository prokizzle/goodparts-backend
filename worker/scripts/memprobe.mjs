#!/usr/bin/env node
/**
 * Measures the worker's peak memory on the audio path, under a container memory limit.
 *
 * Written for GOO-338, which proposed downsizing goodparts-worker from 1vCPU/1Gi to
 * 0.5/512Mi and asked for the 512Mi ceiling to be verified first. Keeping this here so the
 * next person who proposes a downsize has the harness rather than the argument.
 *
 * THE ANSWER CHANGED. Read this before quoting the results below.
 *
 * The first run said no, and that was correct for the code in front of it: `buffer` mode
 * OOM-killed at 512Mi every time. But `buffer` was the audio path only until GOO-342 landed
 * the same day, hours later, and replaced it with the streaming upload — which this probe had
 * already measured, as `stream`, at well under half of 512Mi.
 *
 * So the downsize was blocked by a measurement of code that no longer exists, and stayed
 * blocked for two days because GOO-338 was closed on the conclusion rather than reopened when
 * its premise moved. The commit that landed this file said as much in its own message —
 * "GOO-342 tracks the streaming fix that would make a downsize possible later" — and later
 * arrived without anyone noticing.
 *
 * The lesson worth keeping is narrow and mechanical: a probe result is only ever true of one
 * revision. `stream` is what pipeline.ts:openAudioStream ships today, so `stream` is the row
 * that describes this service. If you change the audio path again, this file is stale until
 * you re-run it.
 *
 * WHAT IT MODELS
 *
 * The transcription drain is the only place this worker touches anything large:
 *
 *   storage.ts:downloadAudio          .download() -> Blob, then
 *                                     new Uint8Array(await blob.arrayBuffer())
 *   assemblyai.ts:submitTranscription fetch(..., { body: audio })
 *
 * `.download()` returns a Blob that has already buffered every byte, and arrayBuffer() then
 * makes a SECOND full copy. Both are live at once, so a take costs ~2x its size.
 *
 * Sizing is set by the longest possible take, not by load: RECORDING_MAX_DURATION_SEC is 30
 * minutes, which is ~57 MB of 16 kHz mono 16-bit WAV, and the entry-audio bucket caps
 * objects at 60 MiB. Concurrency does not multiply it — PGMQ_BATCH is 1 and
 * drainTranscription iterates with `for...of` + await, so exactly one take is ever in
 * flight. This probe is serial for the same reason.
 *
 * The payload is served from disk by a local server via createReadStream, so the serving
 * side stays O(chunk) and what you measure is the client-side cost — which is what the
 * worker actually pays, its bytes arriving over the network from Supabase Storage.
 *
 * RESULTS (2026-08-05, node 22.23.2, 60 MiB payload, 3 consecutive takes)
 *
 *   mode         512Mi                       256Mi
 *   buffer       OOM-killed (137), always    OOM-killed
 *   blobstream   survives, 453 MB peak       OOM-killed
 *   stream       181 MB peak                 196 MB peak
 *
 * RE-RUN (2026-08-07, same image, same 60 MiB payload, 3 runs per cell) — confirms the above
 * and settles the downsize, since `stream` is now the shipped path:
 *
 *   mode         512Mi                       256Mi
 *   buffer       OOM-killed 3/3              (not re-run)
 *   stream       183.6 / 196.0 / 182.1 MB    184.7 / 191.8 / 192.9 MB
 *
 * RE-RUN (2026-08-18, node:24-slim = node 24.19.0, GOO-468 runtime move, same 60 MiB payload,
 * 3 rounds per cell, `stream` only — the shipped path) — the runtime changed under the code,
 * so the row above stopped being true of the image that ships:
 *
 *   mode         512Mi                       256Mi
 *   stream       210.1 MB peak               211.9 MB peak
 *
 * ~15 MB above the Node 22 numbers (V8 13.6, undici 7); the 512Mi ceiling still holds with
 * >2x headroom, and 256Mi still survives.
 *
 * 512Mi was taken rather than 256Mi. Not because 256 failed — it did not — but because 193 of
 * 256 MB is 75% of the cap against a kernel OOM-killer with no swap, on a payload fixed at the
 * bucket's hard limit, and the extra step is worth about a dollar a month (see below).
 * Buying a dollar with the headroom that absorbs an unexpected allocation is the wrong trade.
 *
 * Calibrate what this probe can be worth before spending another afternoon on it. Memory is
 * the small half of the bill and always will be: an always-allocated vCPU costs on the order
 * of ten times the memory beside it, and that vCPU has a hard floor of 1 for as long as this
 * is a polling worker in a warm Cloud Run service — sub-1 vCPU requires request-based
 * billing, which throttles CPU between requests, which is the only place runLoop ever
 * executes.
 *
 * Concretely, at us-central1 list price as of 2026-08: ~$6 of a ~$64/mo bill is memory and
 * ~$59 is the vCPU, so the largest downsize this file can ever justify is about $3/mo, and
 * the 256Mi step above is about $1.20 of that. Those figures are dated and the ratio is not.
 *
 * So: worth running to keep a memory regression from OOM-killing the audio path in
 * production. Not a cost lever. See worker/service.yaml for the constraint in full.
 *
 * At 57 MB rather than the 60 MiB cap, `buffer` is marginal rather than hopeless: one run in
 * three survived at 483 MB and two were killed. Non-deterministic at the edge, which is
 * worse to operate than a clean failure.
 *
 * TWO THINGS THAT MISLEAD
 *
 * RSS adapts to the cgroup. The same code peaks at 558 MB given 1Gi and 483 MB given 512Mi,
 * because V8 sizes its heap from the limit. So "it currently uses 558 MB" is not evidence
 * that it needs 558 MB — and it is not evidence 512Mi is safe either. Only the OOMs settle
 * that.
 *
 * Node does read the cgroup limit: heap_size_limit came back 259 MB under a 512Mi cap. But
 * the audio buffers are `external`/`arrayBuffers`, which live outside the V8 heap and are
 * not bounded by heap_size_limit. V8's ceiling does not protect the container; the kernel
 * OOM-killer is what fires, and a SIGKILL is not catchable.
 *
 * USAGE
 *
 *   docker build -t goodparts-worker:memtest worker/
 *   docker run --rm --memory=512m --memory-swap=512m \
 *     -v "$PWD/worker/scripts/memprobe.mjs:/app/memprobe.mjs:ro" \
 *     -e MODE=buffer -e ROUNDS=3 -e PAYLOAD_BYTES=62914560 \
 *     --entrypoint node goodparts-worker:memtest /app/memprobe.mjs
 *
 * --memory-swap equal to --memory matters: without it Docker grants swap and the OOM never
 * fires, so the probe reports a pass that Cloud Run would not give you.
 *
 * Exit 137 from `docker run` is the SIGKILL. There is no output on that path, by definition.
 *
 * MODE=buffer     what the code does today
 * MODE=blobstream keeps .download() but hands blob.stream() to the upload (drops one copy)
 * MODE=stream     pipes the response body straight through (see GOO-342)
 *
 * Deliberately not wired into CI: it needs Docker and takes minutes. pgtap.yml is already
 * the only workflow that needs Docker, and it is on ubuntu-latest for that reason.
 */
import http from 'node:http';
import fs from 'node:fs';
import v8 from 'node:v8';

const SIZE = Number(process.env.PAYLOAD_BYTES ?? 60 * 1024 * 1024);
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const MODE = process.env.MODE ?? 'buffer';
const FILE = '/tmp/memprobe-payload.bin';

const mb = (b) => Number((b / 1024 / 1024).toFixed(1));

let peakRss = 0;
const sample = () => {
  const { rss } = process.memoryUsage();
  if (rss > peakRss) peakRss = rss;
};
// 10ms sampling: the peak is a transient between allocating the second copy and the first
// becoming collectable, and a coarser interval walks straight past it.
const ticker = setInterval(sample, 10);
ticker.unref();

// Chunked so building the fixture does not itself allocate the payload.
if (!fs.existsSync(FILE) || fs.statSync(FILE).size !== SIZE) {
  const chunk = Buffer.alloc(1024 * 1024, 0x41);
  const fd = fs.openSync(FILE, 'w');
  for (let written = 0; written < SIZE; written += chunk.length) {
    fs.writeSync(fd, chunk, 0, Math.min(chunk.length, SIZE - written));
  }
  fs.closeSync(fd);
}

const server = http.createServer((req, res) => {
  if (req.url === '/sink') {
    // Stands in for AssemblyAI's /v2/upload: drain without buffering, so the server side
    // never shows up in the measurement.
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"upload_url":"https://example.invalid/x"}');
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(SIZE) });
  fs.createReadStream(FILE).pipe(res);
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

console.log(JSON.stringify({
  event: 'start',
  mode: MODE,
  payloadMB: mb(SIZE),
  rounds: ROUNDS,
  nodeVersion: process.version,
  v8HeapSizeLimitMB: mb(v8.getHeapStatistics().heap_size_limit),
  rssAtStartMB: mb(process.memoryUsage().rss),
}));

for (let i = 1; i <= ROUNDS; i++) {
  const before = process.memoryUsage();
  let afterDownload;

  if (MODE === 'stream') {
    const res = await fetch(`${base}/audio`);
    afterDownload = process.memoryUsage();
    sample();
    const up = await fetch(`${base}/sink`, { method: 'POST', body: res.body, duplex: 'half' });
    await up.json();
  } else if (MODE === 'blobstream') {
    const res = await fetch(`${base}/audio`);
    const blob = await res.blob();
    sample();
    afterDownload = process.memoryUsage();
    const up = await fetch(`${base}/sink`, { method: 'POST', body: blob.stream(), duplex: 'half' });
    await up.json();
  } else {
    const res = await fetch(`${base}/audio`);
    const blob = await res.blob();
    const audio = new Uint8Array(await blob.arrayBuffer());
    sample();
    afterDownload = process.memoryUsage();
    const up = await fetch(`${base}/sink`, { method: 'POST', body: audio });
    await up.json();
  }

  sample();
  const afterUpload = process.memoryUsage();
  console.log(JSON.stringify({
    event: 'round',
    i,
    rssBeforeMB: mb(before.rss),
    rssAfterDownloadMB: mb(afterDownload.rss),
    rssAfterUploadMB: mb(afterUpload.rss),
    externalAfterDownloadMB: mb(afterDownload.external),
    arrayBuffersAfterDownloadMB: mb(afterDownload.arrayBuffers),
    peakRssSoFarMB: mb(peakRss),
  }));
}

sample();
console.log(JSON.stringify({
  event: 'done',
  mode: MODE,
  peakRssMB: mb(peakRss),
  finalRssMB: mb(process.memoryUsage().rss),
}));
server.close();
