import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "./config.ts";
import { captureError } from "./sentry.ts";

// Service-role client: bypasses the entry-audio RLS to read/delete a user's object.
//
// Built LAZILY, not at module scope. config.supabaseUrl/supabaseServiceKey default to
// "" when unset (this codebase's fail-closed convention — see config.ts), and
// createClient("", "") throws SYNCHRONOUSLY ("supabaseUrl is required."). The import
// chain is index.ts -> worker.ts -> pipeline.ts -> storage.ts, so an eager client would
// crash the ENTIRE worker process before the HTTP health server binds — taking down the
// RevenueCat webhook, the admin backfill endpoint, and every pre-existing drain loop
// along with it, none of which touch transcription. Mirrors the no-op/lazy convention
// established in sentry.ts: an unconfigured deployment only fails once a transcription
// job actually runs, with a clear, actionable error — not at process boot.
let client: SupabaseClient | null = null;

function getClient(): SupabaseClient {
  if (client) return client;
  // Trim before testing AND before constructing. A whitespace-only env var is truthy,
  // so an untrimmed check would treat it as configured and hand it to createClient —
  // reintroducing the synchronous supabase-js throw this lazy getter exists to avoid,
  // and losing the actionable error below that names the two variables.
  const url = config.supabaseUrl?.trim();
  const serviceKey = config.supabaseServiceKey?.trim();
  if (!url || !serviceKey) {
    throw new Error(
      "storage: SUPABASE_URL and/or SUPABASE_SERVICE_ROLE_KEY are not configured — " +
        "cannot download/delete transcription audio. Set both env vars on the worker.",
    );
  }
  client = createClient(url, serviceKey, {
    auth: { persistSession: false },
  });
  return client;
}

export async function downloadAudio(path: string): Promise<Uint8Array> {
  const { data, error } = await getClient().storage.from("entry-audio").download(path);
  if (error || !data) throw new Error(`storage download failed: ${error?.message ?? "no data"}`);
  return new Uint8Array(await data.arrayBuffer());
}

/**
 * Delete the uploaded audio object. Non-throwing by contract — callers must not fail
 * the transcription submission just because cleanup failed — but a swallowed failure
 * here would silently leave user audio resident indefinitely, defeating the
 * transient-residency guarantee the whole feature rests on. Report it instead of
 * discarding it: Sentry (matching processEntry's captureError usage) plus a console
 * error so it's visible in Cloud Run logs even when Sentry is unconfigured.
 */
export async function deleteAudio(path: string): Promise<void> {
  try {
    const { error } = await getClient().storage.from("entry-audio").remove([path]);
    if (error) throw error;
  } catch (err) {
    captureError(err, { flow: "deleteAudio", path });
    console.error("storage: deleteAudio failed — audio object may remain resident", path, err);
  }
}
