import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { openRows } from "../sealing/open-rows.ts";
import { writeUnderEntryOwner } from "./entry-owner-lock.ts";
import { canonicalizeName } from "../crypto/canonicalize.ts";
import { preloadedOpenerDeps } from "../sealing/preload.ts";
import { loadPartCanonicals } from "./detect-duplicates.ts";
import type { Stage, StageContext } from "./types.ts";
import type { NameKeys } from "../sealing/name-keys.ts";
import { planProseWrite, sealedOnlyColumns } from "../sealing/sealed-only.ts";
import { withTaintScope } from "../sealing/taint.ts";

const VALID_RELATIONSHIP_TYPES = new Set([
  "protective",
  "triggering",
  "blended",
  "supportive",
  "polarized",
]);

export interface MappedRelationship {
  sourceName: string;
  targetName: string;
  type: string;
  strength: number;
  evidence?: string;
}

export const MAPPING_SYSTEM_PROMPT = `You are an Internal Family Systems (IFS) analyst. Given the IFS "parts" a
user has surfaced across their journaling, identify relationship patterns between parts —
which parts co-occur, which protect each other, which trigger each other. Only include
relationships with clear evidence. Return ONLY JSON of this shape:
{ "relationships": [
  { "sourceName": "string", "targetName": "string",
    "type": "protective|triggering|blended|supportive|polarized",
    "strength": 0.0 to 1.0, "evidence": "brief explanation" }
] }
If there is insufficient data, return { "relationships": [] }.`;

/**
 * Pure parser for the map-relationships LLM payload. Defensively coerces shape,
 * rejects self-relations (canonical source === canonical target), and drops
 * relationships whose type is not in the allowed backend set.
 */
export function parseRelationships(raw: string): { relationships: MappedRelationship[] } {
  const obj = extractJsonObject(raw) as Record<string, unknown>;
  const rawRels = Array.isArray(obj.relationships)
    ? (obj.relationships as Record<string, unknown>[])
    : [];

  const relationships: MappedRelationship[] = [];
  for (const r of rawRels) {
    if (r === null || typeof r !== "object") continue;

    const sourceName = String(r.sourceName ?? "").trim();
    const targetName = String(r.targetName ?? "").trim();
    const type = String(r.type ?? "").trim();

    if (sourceName.length === 0 || targetName.length === 0) continue;
    if (!VALID_RELATIONSHIP_TYPES.has(type)) continue;
    if (canonicalizeName(sourceName) === canonicalizeName(targetName)) continue;

    const strengthNum = Number(r.strength);
    const strength = Number.isFinite(strengthNum) ? strengthNum : 0.5;

    const evidenceRaw = r.evidence;
    const evidence =
      typeof evidenceRaw === "string" && evidenceRaw.trim().length > 0
        ? evidenceRaw.trim()
        : undefined;

    relationships.push({ sourceName, targetName, type, strength, evidence });
  }

  return { relationships };
}

const PART_NAME = { name: { table: "parts", column: "name" } } as const;

/** Candidate part names for the user, preferring the in-context analysis. Exported for the
 *  tests, with the opener seam (GOO-1120). */
export async function candidatePartNames(
  userId: string,
  ctxParts: { name: string }[] | undefined,
  openerDeps: OpenerDeps = {},
): Promise<string[]> {
  if (ctxParts && ctxParts.length > 0) {
    return ctxParts.map((p) => p.name).filter((n) => n.trim().length > 0);
  }
  const sealed = await sql<{ name: string }[]>`
    select name, name_enc from public.parts where user_id = ${userId}
  `;
  const { rows } = await openRows(userId, sealed, PART_NAME, openerDeps);
  return rows.map((r) => r.name).filter((n): n is string => n !== null && n.trim().length > 0);
}

/**
 * Part id by canonical, over the opened names (GOO-1129): the stored canonical_name is name data
 * step 15 drops, so the lookup runs in memory. Canonicals are unique per user in the table; were
 * two opened names to share one, the oldest part keeps it.
 */
export function partIdsByCanonical(roster: readonly { id: string; canonical_name: string }[]): Map<string, string> {
  const ids = new Map<string, string>();
  for (const p of roster) {
    if (p.canonical_name !== "" && !ids.has(p.canonical_name)) ids.set(p.canonical_name, p.id);
  }
  return ids;
}

/**
 * Exported for the tests. `openerDeps` are keys loaded before the caller's lock (preload.ts).
 * `sealed`, when the run is tainted (GOO-1146): the owner's keys, and each edge's evidence is
 * written sealed-only, its plaintext null; an existing edge under another key version is left.
 */
export async function upsertRelationships(
  tx: any,
  userId: string,
  entryId: string,
  relationships: MappedRelationship[],
  openerDeps: OpenerDeps = {},
  sealed?: NameKeys,
): Promise<void> {
  if (relationships.length === 0) return;
  if (sealed !== undefined && (sealed.userId !== userId || sealed.version === null)) return;
  const partIds = partIdsByCanonical(await loadPartCanonicals(tx, userId, openerDeps));
  for (const rel of relationships) {
    const srcCanonical = canonicalizeName(rel.sourceName);
    const tgtCanonical = canonicalizeName(rel.targetName);
    // canonicalizeName() returns "" for non-canonicalizable names — skip, matching the backend.
    if (!srcCanonical || !tgtCanonical) continue;

    const sourcePartId = partIds.get(srcCanonical) ?? null;
    const targetPartId = partIds.get(tgtCanonical) ?? null;
    if (!sourcePartId || !targetPartId) continue;

    const rows =
      sealed === undefined
        ? await tx<{ id: string }[]>`
      insert into public.part_relationships
        (user_id, source_part_id, target_part_id, type, strength, evidence)
      values
        (${userId}, ${sourcePartId}, ${targetPartId}, ${rel.type}, ${rel.strength}, ${rel.evidence ?? null})
      on conflict (user_id, source_part_id, target_part_id) do update
        set type       = excluded.type,
            strength   = excluded.strength,
            evidence   = excluded.evidence,
            -- No evidence clears both copies: over a sealed-only one (GOO-1146) the plaintext stays
            -- null, so the seal guard alone would keep the old sealed copy.
            evidence_enc = case when excluded.evidence is null then null
                                else public.part_relationships.evidence_enc end,
            updated_at = now()
      returning id
    `
        : await upsertSealedEdge(tx, userId, sourcePartId, targetPartId, rel, sealed);

    const relationshipId = rows[0]?.id;
    if (!relationshipId) continue;

    // The type this entry asserts goes with its evidence row: the edge type above is last-writer-wins,
    // and the system read counts only evidence whose type matches the edge (GOO-975). A re-run of the
    // same entry records what it asserts now, as the edge does.
    await tx`
      insert into public.part_relationship_evidence
        (relationship_id, entry_id, user_id, source_kind, type)
      select ${relationshipId}::uuid, e.id, e.user_id,
             case
               when e.letter_kind is not null then 'unsent_letter'
               when i.source_kind = 'journal_export' then 'journal_export'
               when i.source_kind is not null then 'other_seed'
               else 'lived_take'
             end,
             ${rel.type}
        from public.entries e
        left join public.entry_imports i on i.id = e.import_id
       where e.id = ${entryId}::uuid and e.user_id = ${userId}::uuid
      on conflict (relationship_id, entry_id) do update
        set type = excluded.type
        where public.part_relationship_evidence.type is distinct from excluded.type
    `;
  }
}

/** One edge with its evidence sealed-only (GOO-1146), under the edge's own key version only. */
async function upsertSealedEdge(
  tx: any,
  userId: string,
  sourcePartId: string,
  targetPartId: string,
  rel: MappedRelationship,
  keys: NameKeys,
): Promise<{ id: string }[]> {
  const set = sealedOnlyColumns(keys, "part_relationships", { evidence: rel.evidence ?? null });
  return tx<{ id: string }[]>`
    insert into public.part_relationships
      (user_id, source_part_id, target_part_id, type, strength, evidence, evidence_enc, key_version)
    values
      (${userId}, ${sourcePartId}, ${targetPartId}, ${rel.type}, ${rel.strength}, null,
       ${set.evidence_enc as Buffer | null}::bytea, ${set.key_version as number}::int)
    on conflict (user_id, source_part_id, target_part_id) do update
      set type         = excluded.type,
          strength     = excluded.strength,
          evidence     = null,
          evidence_enc = excluded.evidence_enc,
          key_version  = coalesce(public.part_relationships.key_version, ${set.key_version as number}::int),
          updated_at   = now()
      -- The keys' version, not excluded's: the seal guard (rule D) nulls the proposed row's
      -- key_version when it carries no sealed value, as an edge with no evidence does.
      where public.part_relationships.key_version is null
         or public.part_relationships.key_version = ${set.key_version as number}::int
    returning id
  `;
}

export const mapRelationshipsStage: Stage = {
  name: "mapping",
  // Its own taint scope inside the run's (GOO-1146).
  run: (ctx) => withTaintScope(() => runMapRelationships(ctx)),
};

async function runMapRelationships(ctx: StageContext): Promise<void> {
  if (ctx.analysis?.crisisDetected) return;
  const names = await candidatePartNames(ctx.userId, ctx.analysis?.parts);
  if (names.length < 2) return; // nothing to relate

  const user = `IFS parts the user has surfaced across their journaling: ${names.join(", ")}`;

  const raw = await chat({
    model: config.models.analyze,
    system: await withPartsRoster(MAPPING_SYSTEM_PROMPT, ctx.userId),
    user,
    temperature: 0.2,
    maxTokens: 1024,
    json: true,
  });

  const { relationships } = parseRelationships(raw);
  if (relationships.length === 0) return;

  // The crisis check at the top of this stage is NOT a fence for these writes: it read
  // this run's own in-memory analysis, taken before the LLM call above, and a newer crisis
  // generation can claim the job and clear the entry's parts while that call is in flight.
  // The stale run would then pass the guard and upsert relationships for the very parts
  // that run had just removed — a crisis entry showing a parts graph again, which is the
  // same hole analyze.ts closed for `entry_parts` (GOO-659).
  //
  // Same mechanism, so the two stages cannot disagree: ONE account-locked transaction that
  // re-asks the claim INSIDE the lock. A fence taken before the lock is only a fence until
  // the lock blocks — this run can sit behind the crisis run's transaction for as long as
  // it holds the account, and everything it learned beforehand is stale by the time it is
  // let through.
  //
  // The owner comes from the entry row read INSIDE that transaction, not from
  // `ctx.userId`. Under the stale uid the part lookups in `upsertRelationships` match
  // nothing and every relationship is skipped, so the stage writes nothing at all and
  // reports no error while doing it — see ./entry-owner-lock.ts.
  //
  // The part names are opened under the lock with keys loaded before it (GOO-1129), so no
  // DynamoDB or KMS wait holds the account. They are this user's keys: under another owner
  // the opener falls back to the plaintext (preload.ts).
  //
  // Evidence is the model's prose: sealed-only when the prompt could have shown what the
  // plaintext does not hold (GOO-1146), and nothing is written when those keys cannot be had.
  // A claim that moved the entry to another owner leaves the sealed keys off for it: no write.
  const plan = await planProseWrite(ctx.userId, "map_relationships");
  if (plan.mode === "withhold") return;
  try {
    const partKeys = await preloadedOpenerDeps(ctx.userId, ["parts"]);
    try {
      await writeUnderEntryOwner(ctx.entryId, ctx.userId, ctx.attempt, async (tx, owner) => {
        const sealed = plan.mode === "sealed" ? plan.keys.forOwner(owner) : undefined;
        await upsertRelationships(tx, owner, ctx.entryId, relationships, partKeys, sealed);
      }, ctx.contentEpoch);
    } finally {
      partKeys.release();
    }
  } finally {
    // Even when the preload fails before the lock: the plan's key copies are ours to zero.
    if (plan.mode === "sealed") plan.release();
  }
}
