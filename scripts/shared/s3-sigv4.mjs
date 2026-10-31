/**
 * AWS Signature Version 4 for S3 requests, header-based, with node:crypto only (GOO-916).
 *
 * The daily Supabase log archive (supabase-log-archive.mjs) runs on a self-hosted Actions
 * runner from backend/scripts, which has no package.json and no AWS SDK, and adding one to the
 * worker's lockfile for a cron would widen the license gate and the Dependabot surface for a
 * few PUTs a day. The S3 REST API needs one signed header, so the signer lives here, pinned to
 * the worked example in the S3 documentation by its test.
 *
 * Secrets: the secret key is used to derive the signing key and never appears in a header, a
 * URL or a log line. Callers pass it in; nothing here reads the environment.
 */
import { createHash, createHmac } from 'node:crypto';

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function hmac(key, data, encoding) {
  return createHmac('sha256', key).update(data, 'utf8').digest(encoding);
}

/** RFC 3986 encoding, the form SigV4 wants for each path segment and each query part. */
function rfc3986(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function amzDate(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** The query string with parameters sorted by name, each name and value RFC 3986 encoded. */
function canonicalQuery(query) {
  if (!query) return '';
  return query
    .split('&')
    .filter(Boolean)
    .map((part) => {
      const [name, value = ''] = part.split('=');
      return [rfc3986(decodeURIComponent(name)), rfc3986(decodeURIComponent(value))];
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');
}

/**
 * The canonical request text. `headers` must already hold host, x-amz-date and
 * x-amz-content-sha256; names are lower-cased and sorted, values trimmed.
 */
export function canonicalRequest({ method, path, query, headers, payloadHash }) {
  const names = Object.keys(headers).map((n) => n.toLowerCase()).sort();
  const canonicalHeaders = names.map((n) => `${n}:${String(headers[n] ?? headers[Object.keys(headers).find((k) => k.toLowerCase() === n)]).trim()}\n`).join('');
  return [
    method,
    path.split('/').map(rfc3986).join('/'),
    canonicalQuery(query),
    canonicalHeaders,
    names.join(';'),
    payloadHash,
  ].join('\n');
}

/**
 * Sign one S3 request. Returns the headers to send (the caller's plus host, x-amz-date,
 * x-amz-content-sha256 and authorization). `body` is the exact bytes that will be sent.
 */
export function signS3Request({ accessKeyId, secretAccessKey, region, method, host, path, query = '', headers = {}, body = new Uint8Array(0), date = new Date() }) {
  const payloadHash = sha256Hex(body);
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);
  const all = {};
  for (const [k, v] of Object.entries(headers)) all[k.toLowerCase()] = v;
  all.host = host;
  all['x-amz-date'] = stamp;
  all['x-amz-content-sha256'] = payloadHash;
  const request = canonicalRequest({ method, path, query, headers: all, payloadHash });
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256Hex(request)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, day);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign, 'hex');
  const signed = Object.keys(all).sort().join(';');
  all.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
  return { headers: all, payloadHash };
}
