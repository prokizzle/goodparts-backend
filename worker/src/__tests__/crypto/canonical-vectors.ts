import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface CanonicalVector {
  label: string;
  input: string | null;
  expected: string;
}

/**
 * Golden vectors for the name canonicaliser. Each `expected` is what
 * `public.canonicalize_part_name` returned for the input on the local Supabase stack
 * (PostgreSQL 17.6, en_US.UTF-8). The unit suite checks the TypeScript port against them;
 * the parity integration test re-asks Postgres for every one, so they cannot drift from
 * the SQL either. Synthetic names only.
 */
export const CANONICAL_VECTORS: CanonicalVector[] = (
  JSON.parse(readFileSync(join(import.meta.dirname, "canonicalize-vectors.json"), "utf8")) as {
    vectors: CanonicalVector[];
  }
).vectors;
