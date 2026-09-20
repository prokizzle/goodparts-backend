import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { canonicalize } from "../util.ts";
import type { Stage } from "./types.ts";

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

const SYSTEM = `You are an Internal Family Systems (IFS) analyst. Given the IFS "parts" a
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
    if (canonicalize(sourceName) === canonicalize(targetName)) continue;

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

/** Candidate part names for the user, preferring the in-context analysis. */
async function candidatePartNames(
  userId: string,
  ctxParts: { name: string }[] | undefined,
): Promise<string[]> {
  if (ctxParts && ctxParts.length > 0) {
    return ctxParts.map((p) => p.name).filter((n) => n.trim().length > 0);
  }
  const rows = await sql<{ name: string }[]>`
    select name from public.parts where user_id = ${userId}
  `;
  return rows.map((r) => r.name).filter((n) => n.trim().length > 0);
}

async function upsertRelationships(
  userId: string,
  relationships: MappedRelationship[],
): Promise<void> {
  for (const rel of relationships) {
    const srcCanonical = canonicalize(rel.sourceName);
    const tgtCanonical = canonicalize(rel.targetName);
    // canonicalize() returns "" for non-canonicalizable names — skip, matching the backend.
    if (!srcCanonical || !tgtCanonical) continue;

    const srcRows = await sql<{ id: string }[]>`
      select id from public.parts
      where user_id = ${userId} and canonical_name = ${srcCanonical}
      limit 1
    `;
    const tgtRows = await sql<{ id: string }[]>`
      select id from public.parts
      where user_id = ${userId} and canonical_name = ${tgtCanonical}
      limit 1
    `;
    const sourcePartId = srcRows[0]?.id ?? null;
    const targetPartId = tgtRows[0]?.id ?? null;
    if (!sourcePartId || !targetPartId) continue;

    await sql`
      insert into public.part_relationships
        (user_id, source_part_id, target_part_id, type, strength, evidence)
      values
        (${userId}, ${sourcePartId}, ${targetPartId}, ${rel.type}, ${rel.strength}, ${rel.evidence ?? null})
      on conflict (user_id, source_part_id, target_part_id) do update
        set type       = excluded.type,
            strength   = excluded.strength,
            evidence   = excluded.evidence,
            updated_at = now()
    `;
  }
}

export const mapRelationshipsStage: Stage = {
  name: "mapping",
  async run(ctx) {
    const names = await candidatePartNames(ctx.userId, ctx.analysis?.parts);
    if (names.length < 2) return; // nothing to relate

    const user = `IFS parts the user has surfaced across their journaling: ${names.join(", ")}`;

    const raw = await chat({
      model: config.models.analyze,
      system: await withPartsRoster(SYSTEM, ctx.userId),
      user,
      temperature: 0.2,
      maxTokens: 1024,
      json: true,
    });

    const { relationships } = parseRelationships(raw);
    if (relationships.length === 0) return;

    await upsertRelationships(ctx.userId, relationships);
  },
};
