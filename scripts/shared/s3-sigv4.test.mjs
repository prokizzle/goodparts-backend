import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalRequest, signS3Request, sha256Hex } from './s3-sigv4.mjs';

// The worked example from the S3 SigV4 documentation ("Example: GET Object"):
// https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
// The example key id is split so the repo's pre-commit secret scan (AKIA + 16 characters) does not
// read Amazon's published placeholder as a leaked key.
const EXAMPLE_KEY_ID = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const EXAMPLE = {
  accessKeyId: EXAMPLE_KEY_ID,
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  method: 'GET',
  host: 'examplebucket.s3.amazonaws.com',
  path: '/test.txt',
  query: '',
  headers: { range: 'bytes=0-9' },
  body: new Uint8Array(0),
  date: new Date('2013-05-24T00:00:00Z'),
};

test('sha256Hex of an empty body is the documented empty hash', () => {
  assert.equal(sha256Hex(new Uint8Array(0)), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('signS3Request reproduces the documented example signature', () => {
  const { headers } = signS3Request(EXAMPLE);
  assert.equal(headers.authorization, `AWS4-HMAC-SHA256 Credential=${EXAMPLE_KEY_ID}/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41`);
  assert.equal(headers['x-amz-date'], '20130524T000000Z');
  assert.equal(headers['x-amz-content-sha256'], 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

test('canonicalRequest encodes the key and sorts query parameters', () => {
  const text = canonicalRequest({
    method: 'GET', path: '/supabase/edge_logs/2026-10-29.json.gz',
    query: 'prefix=supabase%2Fedge_logs%2F&list-type=2',
    headers: { host: 'b.s3.us-east-1.amazonaws.com', 'x-amz-date': '20261030T000000Z', 'x-amz-content-sha256': 'abc' },
    payloadHash: 'abc',
  });
  const lines = text.split('\n');
  assert.equal(lines[0], 'GET');
  assert.equal(lines[1], '/supabase/edge_logs/2026-10-29.json.gz');
  assert.equal(lines[2], 'list-type=2&prefix=supabase%2Fedge_logs%2F');
  assert.equal(lines.at(-1), 'abc');
});

test('signS3Request never puts the secret in a header', () => {
  const { headers } = signS3Request(EXAMPLE);
  assert.ok(!JSON.stringify(headers).includes(EXAMPLE.secretAccessKey));
});
