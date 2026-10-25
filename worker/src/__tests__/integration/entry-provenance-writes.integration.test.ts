import { afterAll, beforeAll, expect, it } from "vitest";
import { recordAudioDeleted, sql } from "../../db.ts";
import { buildLlmCallRow, recordLlmCall } from "../../observability.ts";
import { describeDb, seedUser, teardown, type Fixture } from "./harness.ts";

/**
 * The worker's two writes behind an entry's provenance line (GOO-596), against the real schema:
 * the confirmed delete time of an uploaded take, and the region of a model call.
 */

let fx: Fixture;

/** An uploaded take this run handed off: its key, and the provider transcript id it recorded. */
async function seedUpload(key: string, transcriptId = "t-596"): Promise<string> {
  const rows = await sql<{ id: string }[]>`
    insert into public.entries (user_id, status, audio_object_key, transcript_provider_id)
    values (${fx.userId}, 'transcribing', ${key}, ${transcriptId})
    returning id
  `;
  return rows[0]!.id;
}

async function deletedAt(entryId: string): Promise<Date | null> {
  const rows = await sql<{ t: Date | null }[]>`select audio_deleted_at as t from public.entries where id = ${entryId}`;
  return rows[0]!.t;
}

describeDb("entry provenance writes", () => {
  beforeAll(async () => {
    fx = await seedUser();
  });
  afterAll(async () => {
    await teardown(fx);
  });

  it("times a confirmed delete once, and keeps the first time on a redelivery", async () => {
    const key = `${fx.userId}/take-a.wav`;
    const entryId = await seedUpload(key);

    await recordAudioDeleted(entryId, key, "t-596");
    const first = await deletedAt(entryId);
    expect(first).not.toBeNull();

    await sql`select pg_sleep(0.01)`;
    await recordAudioDeleted(entryId, key, "t-596");
    expect(await deletedAt(entryId)).toEqual(first);
  });

  it("never marks a take at another key deleted", async () => {
    const entryId = await seedUpload(`${fx.userId}/take-b.wav`);

    await recordAudioDeleted(entryId, `${fx.userId}/take-older.wav`, "t-596");
    expect(await deletedAt(entryId)).toBeNull();
  });

  it("never marks a take re-admitted at the same key between the delete and its stamp", async () => {
    const key = `${fx.userId}/take-d.wav`;
    const entryId = await seedUpload(key, "t-old");
    // This run deleted the object; before it stamps the time, the take fails and the phone
    // re-admits it at the same key, as submit_audio_entry does: provider id cleared, path set.
    await sql`update public.entries set status = 'failed' where id = ${entryId}`;
    await sql`
      update public.entries
         set status = 'transcribing', audio_path = ${key}, transcript_provider_id = null
       where id = ${entryId}
    `;

    await recordAudioDeleted(entryId, key, "t-old");
    expect(await deletedAt(entryId)).toBeNull();

    // The replacement run hands off with its own id; its own stamp still lands.
    await sql`update public.entries set audio_path = null, transcript_provider_id = 't-new' where id = ${entryId}`;
    await recordAudioDeleted(entryId, key, "t-new");
    expect(await deletedAt(entryId)).not.toBeNull();
  });

  it("writes the adapter's region onto the entry's llm_calls row", async () => {
    const entryId = await seedUpload(`${fx.userId}/take-c.wav`);
    const ctx = { stage: "analyze", entryId, userId: fx.userId, origin: "entry_pipeline" };

    await recordLlmCall(buildLlmCallRow("m", 1, undefined, "bedrock", ctx, "us-east-1"));
    await recordLlmCall(buildLlmCallRow("m", 1, undefined, "jev", ctx));

    const rows = await sql<{ provider: string; region: string | null }[]>`
      select provider, region from public.llm_calls where entry_id = ${entryId} order by provider
    `;
    expect(rows).toEqual([
      { provider: "bedrock", region: "us-east-1" },
      { provider: "jev", region: null },
    ]);
  });
});
