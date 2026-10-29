/**
 * The vault on node:http: building it from the environment, and the thin adapter index.ts
 * dispatches `/vault/` paths to.
 *
 * Off by default. Unless `VAULT_ENABLED` is exactly "true", `createVaultFromEnv` returns null
 * before reading any other variable or building anything (no JWKS, no limiters), and index.ts
 * never dispatches, so every `/vault/*` path gets the worker's ordinary bare 404.
 *
 * When on, a bad configuration throws and fails the boot (config.ts names the variable).
 */
import type http from "node:http";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { createTokenVerifier, jwksUrl } from "./auth.ts";
import { isSealingEnabled } from "../sealing/enabled.ts";
import type { NameKeys } from "../sealing/name-keys.ts";
import { sharedKeyring } from "../sealing/shared-keyring.ts";
import { exportCodecFor } from "./codec.ts";
import { countingCodec, DecryptVolume, type PublishVolume, startDecryptVolumePublisher } from "./decrypt-volume.ts";
import { isVaultEnabled, readVaultConfig, type VaultEnv } from "./config.ts";
import {
  BodyBudget,
  type BodyLimits,
  bodyClassFor,
  bodyRateDeadlineMs,
  createVaultLimiters,
  maxBodyBytesFor,
  startLimiterSweep,
  VAULT_LIMITS,
} from "./limits.ts";
import { captureError } from "../sentry.ts";
import { defaultVaultLog, type VaultLog, type VaultReport } from "./log.ts";
import { createCloudWatchPublisher } from "./metrics.ts";
import { PostgrestClient } from "./postgrest.ts";
import { createVaultHandler, type VaultHead, type VaultResponse } from "./routes.ts";
import type { SealOwner } from "./sealed-call.ts";

export type VaultNodeHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

export interface VaultOverrides {
  /** Builds the key set. Defaults to jose's remote JWKS (fetched lazily, cached). */
  readonly remoteJwks?: (url: URL) => JWTVerifyGetKey;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly log?: VaultLog;
  readonly report?: VaultReport;
  /** Each defaults to its VAULT_LIMITS value. */
  readonly bodyLimits?: Partial<BodyLimits>;
  /** Where each minute's decrypt volume goes. Defaults to CloudWatch (metrics.ts). */
  readonly publishVolume?: PublishVolume;
  /** The caller's keys for the writes; defaults to loadNameKeys over the process keyring. Tests inject a ring. */
  readonly nameKeys?: (userId: string) => Promise<NameKeys>;
  /** Seals a caller's pending rows for a name edit (goodparts-b7f). index.ts passes sealUser. */
  readonly sealOwner?: SealOwner;
}

/** The address Caddy appended: the last X-Forwarded-For entry. Earlier ones are client-supplied. */
export function clientIp(req: http.IncomingMessage): string {
  const forwarded = req.headers["x-forwarded-for"];
  const header = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
  const last = header?.split(",").pop()?.trim();
  if (last) return last;
  return req.socket?.remoteAddress ?? "unknown";
}

/** Exported for the LLM proxy's adapter (goodparts-2td), which reads its bodies the same way. */
export class BodyTooLarge extends Error {}
export class BodyTimedOut extends Error {}

/**
 * The bytes a request's body can occupy, to reserve before reading it: its Content-Length,
 * or the cap for a chunked body. Null when it declares more than the cap. Node never delivers
 * more than a declared Content-Length, and a request with neither header has no body.
 */
export function declaredBodyBytes(headers: http.IncomingHttpHeaders, cap: number): number | null {
  if (headers["transfer-encoding"] !== undefined) return cap;
  const raw = headers["content-length"];
  if (raw === undefined) return 0;
  const declared = Number(raw);
  if (!Number.isSafeInteger(declared) || declared < 0) return null;
  return declared > cap ? null : declared;
}

export interface ReadTimeouts {
  /** No byte for this long: abandoned. */
  readonly idleMs: number;
  /** Ms after the first byte by which a body with this many bytes so far must send more. */
  readonly rateDeadlineMs: (receivedBytes: number) => number;
}

/**
 * Read the body up to the cap, abandoning it when idle too long or when, after the grace, its
 * average rate since the first byte falls below the floor; stop reading (not destroy) beyond the
 * cap so a 413 can still go out.
 */
export function readCappedBody(req: http.IncomingMessage, maxBytes: number, timeouts: ReadTimeouts): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const timeOut = () => {
      req.pause();
      settle(() => reject(new BodyTimedOut()));
    };
    let firstByteAt: number | null = null;
    let rate: NodeJS.Timeout | undefined;
    let idle = setTimeout(timeOut, timeouts.idleMs);
    idle.unref();
    const settle = (fn: () => void) => {
      if (!done) {
        done = true;
        clearTimeout(rate);
        clearTimeout(idle);
        fn();
      }
    };
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      clearTimeout(idle);
      idle = setTimeout(timeOut, timeouts.idleMs);
      idle.unref();
      size += chunk.length;
      if (size > maxBytes) {
        req.pause();
        settle(() => reject(new BodyTooLarge()));
        return;
      }
      chunks.push(chunk);
      // Re-armed on each chunk: fires once the average since the first byte drops below the floor.
      firstByteAt ??= Date.now();
      clearTimeout(rate);
      rate = setTimeout(timeOut, Math.max(0, firstByteAt + timeouts.rateDeadlineMs(size) - Date.now()));
      rate.unref();
    });
    req.on("end", () => settle(() => resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", (err) => settle(() => reject(err)));
    req.on("close", () => {
      if (!req.complete) settle(() => reject(new Error("client closed")));
    });
  });
}

function write(res: http.ServerResponse, response: VaultResponse): void {
  if (res.headersSent || res.writableEnded) return;
  try {
    res.writeHead(response.status, response.headers);
    res.end(response.body);
  } catch {
    /* socket already gone */
  }
}

function closing(status: number, error: string): VaultResponse {
  return {
    status,
    headers: { "cache-control": "no-store", "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ error }),
  };
}

const TOO_LARGE = closing(413, "payload_too_large");
/** The shared body budget is spent: try again shortly. */
const BUSY = closing(503, "busy");
/** The caller already holds its own share of the budget in other requests. */
const SUB_BUSY: VaultResponse = {
  ...closing(429, "rate_limited"),
  headers: { ...closing(429, "rate_limited").headers, "retry-after": "5" },
};
const TIMED_OUT = closing(408, "request_timeout");

/** The members of a ServerResponse that releaseWhenSent reads. */
export interface SentResponse {
  readonly headersSent: boolean;
  readonly writableFinished: boolean;
  readonly destroyed: boolean;
  once(event: "finish" | "close", listener: () => void): unknown;
}

/**
 * Run `release` once the response has left: on 'finish' (flushed to the socket) or 'close' (the
 * connection went first), or at once when nothing was written or it is already done. A
 * backpressured response keeps its body in memory until then, so its reservation stays held.
 * The release is idempotent, so both events may call it.
 */
export function releaseWhenSent(res: SentResponse, release: () => void): void {
  if (!res.headersSent || res.writableFinished || res.destroyed) {
    release();
    return;
  }
  res.once("finish", release);
  res.once("close", release);
}

/** Answer, then drop the connection, so a sender still trickling a body is cut off. */
function writeAndClose(req: http.IncomingMessage, res: http.ServerResponse, response: VaultResponse): void {
  write(res, response);
  if (res.writableFinished) req.socket?.destroy();
  else res.once("finish", () => req.socket?.destroy());
}

/**
 * The server's dispatch: the vault handler for a `/vault/` path when the vault is on, else null,
 * so the request falls through to the worker's bare 404 exactly like an unknown route.
 */
export function vaultRoute(vault: VaultNodeHandler | null, url: string | undefined): VaultNodeHandler | null {
  return vault && url?.startsWith("/vault/") ? vault : null;
}

/** A plaintext fallback, to Sentry: the code as the error and the tag, nothing else. */
const defaultVaultReport: VaultReport = (code) => {
  captureError(new Error(`vault_plaintext_fallback:${code}`), { vault_fallback: code }, "warning");
};

export function createVaultFromEnv(env: VaultEnv, overrides: VaultOverrides = {}): VaultNodeHandler | null {
  if (!isVaultEnabled(env)) return null;
  const config = readVaultConfig(env);
  const log = overrides.log ?? defaultVaultLog;
  const now = overrides.now ?? Date.now;

  const getKey = (overrides.remoteJwks ?? ((url: URL) => createRemoteJWKSet(url)))(jwksUrl(config));

  const limiters = createVaultLimiters(now);
  startLimiterSweep(limiters);
  // GOO-1166: DecryptVolumeAlarm's signal. Started with the vault, so the metric exists exactly
  // while the routes do.
  const volume = new DecryptVolume({ log });
  startDecryptVolumePublisher(volume, overrides.publishVolume ?? createCloudWatchPublisher(), log);
  const bodyLimits: BodyLimits = { ...VAULT_LIMITS, ...overrides.bodyLimits };
  const budget = new BodyBudget({
    totalBytes: bodyLimits.bodyBudgetBytes,
    importBytes: bodyLimits.importBudgetBytes,
    perSubBytes: bodyLimits.perSubBodyBytes,
  });
  const handler = createVaultHandler({
    verify: createTokenVerifier(config, { getKey, now }),
    postgrest: new PostgrestClient({
      supabaseUrl: config.supabaseUrl,
      anonKey: config.anonKey,
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
    }),
    // GOO-1034 PR1 (step 13): every read opens sealed values while sealing is on, as the export has
    // since GOO-1153; the select lists carry the `_enc` siblings (queries.ts).
    codec: countingCodec(exportCodecFor(isSealingEnabled(), sharedKeyring), volume),
    ...(overrides.nameKeys ? { nameKeys: overrides.nameKeys } : {}),
    ...(overrides.sealOwner ? { sealOwner: overrides.sealOwner } : {}),
    limiters,
    now,
    log,
    report: overrides.report ?? defaultVaultReport,
  });

  return (req, res) => {
    res.on("error", () => {});
    void (async () => {
      const head: VaultHead = { method: req.method ?? "GET", url: req.url ?? "/", headers: req.headers, ip: clientIp(req) };
      // Verified before a byte of the body is read: a refused request's body is never buffered,
      // and the connection closes rather than drain it.
      const admitted = await handler.admit(head);
      if (!admitted.ok) {
        req.pause();
        write(res, { ...admitted.response, headers: { ...admitted.response.headers, connection: "close" } });
        return;
      }
      const { admission } = admitted;
      const cap = maxBodyBytesFor(head.url);
      const declared = declaredBodyBytes(req.headers, cap);
      if (declared === null) {
        req.pause();
        writeAndClose(req, res, TOO_LARGE);
        return;
      }
      // Reserved before a byte is read, and held until the response has left: the body and
      // what the handler builds from it stay in memory until then.
      const bodyClass = bodyClassFor(head.url);
      const reserved = budget.tryReserve(admission.caller.sub, declared, bodyClass === "import");
      if (!reserved.ok) {
        req.pause();
        log("vault_busy", { uid: admission.caller.sub, code: reserved.refusal === "sub" ? "rate_limited" : "busy" });
        writeAndClose(req, res, reserved.refusal === "sub" ? SUB_BUSY : BUSY);
        return;
      }
      try {
        // The route's own bucket only now: a request refused for space never spends it.
        const bucketRefusal = handler.takeRouteBucket(admission);
        if (bucketRefusal) {
          req.pause();
          writeAndClose(req, res, bucketRefusal);
          return;
        }
        let body: string;
        try {
          body = await readCappedBody(req, cap, {
            idleMs: bodyLimits.bodyIdleTimeoutMs,
            rateDeadlineMs: (received) => bodyRateDeadlineMs(received, bodyClass, bodyLimits),
          });
        } catch (err) {
          // Refused unread: the allowance goes back. A body that timed out or whose client went
          // away keeps it spent, so stalling a reservation is not free.
          if (err instanceof BodyTooLarge) {
            handler.refundRouteBucket(admission);
            write(res, TOO_LARGE);
          }
          if (err instanceof BodyTimedOut) writeAndClose(req, res, TIMED_OUT);
          return;
        }
        write(res, await handler({ ...head, body }, admission));
      } finally {
        // Not before the response has left: its buffers are still held until then.
        releaseWhenSent(res, reserved.release);
      }
    })().catch(() => {
      log("vault_error", { code: "internal" });
      write(res, { status: 500, headers: { "cache-control": "no-store" }, body: "" });
    });
  };
}
