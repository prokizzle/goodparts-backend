export function medDocToRow(id, d) {
  return {
    id, title: d.title ?? null, theme: d.theme ?? null, has_chunks: !!d.hasChunks,
    duration: d.duration ?? null, audio_url: d.audioUrl ?? null,
    cover_asset: d.coverAsset ?? null, mantra: d.mantra ?? null, author: d.author ?? null,
    ambient_url: d.ambientUrl ?? null, ambient_label: d.ambientLabel ?? null,
  };
}
export function chunkDocToRow(id, d) {
  return {
    id, meditation_id: d.meditationId ?? null, order_index: d.order ?? 0,
    function: d.function ?? null, text: d.text ?? null, audio_url: d.audioUrl ?? null, duration: d.duration ?? null,
  };
}
export function courseDocToRow(id, d) {
  return {
    id, title: d.title ?? null, meditation_ids: d.meditationIds ?? [], description: d.description ?? null,
    cover_asset: d.coverAsset ?? null, sort_order: d.order ?? null,
    published_at: d.publishedAt?.toDate ? d.publishedAt.toDate().toISOString() : null,
  };
}

export function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required when running with --live`);
  return value;
}

async function main() {
  const admin = (await import('firebase-admin')).default;
  const live = process.argv.includes('--live');

  // Firebase Admin: GOOGLE_APPLICATION_CREDENTIALS points at a goodparts-prod
  // service-account JSON with Firestore read access.
  admin.initializeApp({ credential: admin.credential.applicationDefault() });
  const fs = admin.firestore();

  let supabase = null;
  if (live) {
    const { createClient } = await import('@supabase/supabase-js');
    // Service-role key required: bypasses RLS to seed content (clients can't INSERT).
    supabase = createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'));
  }

  try {
    for (const [coll, fn, table] of [
      ['meditations', medDocToRow, 'meditations'],
      ['chunks', chunkDocToRow, 'chunks'],
      ['courses', courseDocToRow, 'courses'],
    ]) {
      const snap = await fs.collection(coll).get();
      const rows = snap.docs.map((doc) => fn(doc.id, doc.data()));
      console.log(`${coll}: ${rows.length} docs`);
      if (!live) continue;
      const { error } = await supabase.from(table).upsert(rows, { onConflict: 'id' });
      if (error) throw error;
      console.log(`  -> upserted into ${table}`);
    }
    console.log(live ? 'done' : 'dry run done; pass --live to upsert');
  } finally {
    await Promise.all(admin.apps.map((app) => app.delete()));
  }
}

// Only run when invoked directly, never on import (keeps unit tests pure).
if (process.argv[1] && process.argv[1].endsWith('seed-becomingone-content.mjs')) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
