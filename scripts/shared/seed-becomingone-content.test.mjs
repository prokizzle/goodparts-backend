import { test } from 'node:test';
import assert from 'node:assert/strict';
import { medDocToRow, chunkDocToRow, courseDocToRow, requireEnv } from './seed-becomingone-content.mjs';

test('medDocToRow maps Firestore fields to snake_case row, preserving id', () => {
  const row = medDocToRow('med-1', {
    title: 'Calm', theme: 'rest', hasChunks: true, duration: 600,
    audioUrl: 'a.mp3', coverAsset: 'c.png', mantra: 'be', author: 'BO',
    ambientUrl: 'r.mp3', ambientLabel: 'Rain',
  });
  assert.deepEqual(row, {
    id: 'med-1', title: 'Calm', theme: 'rest', has_chunks: true, duration: 600,
    audio_url: 'a.mp3', cover_asset: 'c.png', mantra: 'be', author: 'BO',
    ambient_url: 'r.mp3', ambient_label: 'Rain',
  });
});

test('medDocToRow keeps missing title explicit as null', () => {
  assert.equal(medDocToRow('med-missing-title', {}).title, null);
});

test('chunkDocToRow maps order -> order_index and defaults missing meditationId to null', () => {
  const row = chunkDocToRow('ch-1', { meditationId: 'med-1', order: 2, function: 'body', text: 't', audioUrl: 'a.mp3', duration: 30 });
  assert.equal(row.order_index, 2);
  assert.equal(row.meditation_id, 'med-1');
  const standalone = chunkDocToRow('ch-2', { order: 0 });
  assert.deepEqual(standalone, {
    id: 'ch-2',
    meditation_id: null,
    order_index: 0,
    function: null,
    text: null,
    audio_url: null,
    duration: null,
  });
});

test('courseDocToRow maps order -> sort_order and Firestore Timestamp -> ISO', () => {
  const row = courseDocToRow('co-1', {
    title: 'Course', meditationIds: ['med-1'], description: 'd', coverAsset: 'c.png',
    order: 1, publishedAt: { toDate: () => new Date('2026-01-01T00:00:00Z') },
  });
  assert.equal(row.sort_order, 1);
  assert.deepEqual(row.meditation_ids, ['med-1']);
  assert.equal(row.published_at, '2026-01-01T00:00:00.000Z');
});

test('courseDocToRow keeps missing title explicit as null', () => {
  assert.equal(courseDocToRow('course-missing-title', {}).title, null);
});

test('requireEnv fails fast with a clear missing-variable error', () => {
  const original = process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  assert.throws(
    () => requireEnv('SUPABASE_SERVICE_ROLE_KEY'),
    /SUPABASE_SERVICE_ROLE_KEY is required when running with --live/,
  );
  if (original === undefined) {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  } else {
    process.env.SUPABASE_SERVICE_ROLE_KEY = original;
  }
});
