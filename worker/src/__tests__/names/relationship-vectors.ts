import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Golden answers of the SQL relationship helpers (relationship-vectors.json), written by
 * scripts/relationship-goldens.ts against the local Supabase stack. The unit suite holds
 * names/relationships.ts to them; relationship-parity.integration.test.ts re-asks Postgres for
 * every one, so they cannot drift from the SQL either. The pairwise answers are one character per
 * pair (t, f, or n for NULL), row-major over pairLabels x pairLabels; `qualified` is row-major
 * over names x qualLabels. Synthetic names only.
 */
export interface RelationshipVectors {
  source: string;
  labels: (string | null)[];
  /** The hand corpus plus every classed or leftover-compound label: the pairwise inputs. */
  pairLabels: (string | null)[];
  /** One label per distinct display name, and labels with none: relationship_qualified's inputs. */
  qualLabels: (string | null)[];
  names: (string | null)[];
  normalize: (string | null)[];
  class: (string | null)[];
  display: (string | null)[];
  conflict: string;
  conflictNamed: string;
  qualified: (string | null)[];
}

export const RELATIONSHIP_VECTORS: RelationshipVectors = JSON.parse(
  readFileSync(join(import.meta.dirname, "relationship-vectors.json"), "utf8"),
) as RelationshipVectors;

/** A three-valued SQL boolean as the vectors spell it. */
export const tfn = (v: boolean | null): string => (v === null ? "n" : v ? "t" : "f");
