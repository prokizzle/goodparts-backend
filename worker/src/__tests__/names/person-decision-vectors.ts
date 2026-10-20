import { readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeName } from "../../crypto/canonicalize.ts";
import type { PersonMention, RosterPerson } from "../../names/reconcile-person/decide.ts";
import type { MentionKind } from "../../stages/detect-persons.ts";

/**
 * Every reconcile_person call of the two pgTAP guard suites, with the roster before it and the
 * decision reconcile_person took (person-decision-vectors.json, written by
 * scripts/person-decision-goldens.ts). Synthetic names only.
 */
export interface DecisionVector {
  suite: string;
  roster: {
    id: string;
    name: string;
    aliases: string[] | null;
    relationship: string | null;
    setBy: string | null;
    kind: MentionKind;
    frequency: number;
    lastMentionedUs: string | null;
  }[];
  mention: {
    name: string;
    kind: MentionKind;
    relationship: string | null;
    kindConfidence: number | null;
    relationshipConfidence: number | null;
  };
  decision: {
    targetId: string | null;
    holdRel: boolean;
    guardFromId: string | null;
    derived: string | null;
    classHit: boolean;
  };
}

export const DECISION_VECTORS: DecisionVector[] = (
  JSON.parse(readFileSync(join(import.meta.dirname, "person-decision-vectors.json"), "utf8")) as {
    cases: DecisionVector[];
  }
).cases;

/**
 * A vector's roster as the worker builds it: canonical computed over the (here plaintext) name,
 * and the stored plaintext equal to the opened value, as on every row whose sealed copy opens to it.
 */
export function rosterOf(v: DecisionVector): RosterPerson[] {
  return v.roster.map((r) => ({
    id: r.id,
    name: r.name,
    canonical: canonicalizeName(r.name),
    aliases: r.aliases ?? [],
    storedName: r.name,
    storedAliases: r.aliases ?? [],
    relationship: r.relationship,
    relationshipSetBy: r.setBy,
    kind: r.kind,
    frequency: r.frequency,
    lastMentionedUs: r.lastMentionedUs === null ? null : BigInt(r.lastMentionedUs),
    updatedAt: `u-${r.id}`,
  }));
}

export function mentionOf(v: DecisionVector): PersonMention {
  return {
    name: v.mention.name,
    kind: v.mention.kind,
    relationship: v.mention.relationship,
    kindConfidence: v.mention.kindConfidence ?? 0,
    relationshipConfidence: v.mention.relationshipConfidence ?? 0,
  };
}
