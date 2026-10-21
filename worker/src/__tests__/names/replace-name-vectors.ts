import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface ReplaceNameVector {
  label: string;
  hay: string | null;
  old: string | null;
  neu: string | null;
  expected: string | null;
}

/**
 * Golden vectors for the person-rename prose rule (GOO-1156). Each `expected` is what
 * `public.replace_name_occurrences` returned on the local Supabase stack (PostgreSQL 17.6, ICU
 * en_US.UTF-8, the provider production runs). Hand cases cover case, Unicode, word boundaries,
 * regex metacharacters and apostrophes; every input of `canonicalize-vectors.json` is also used
 * as a name. The unit suite checks the TypeScript port against them; the parity integration test
 * re-asks Postgres for every one, so they cannot drift from the SQL either. Synthetic names only.
 */
export const REPLACE_NAME_VECTORS: ReplaceNameVector[] = (
  JSON.parse(readFileSync(join(import.meta.dirname, "replace-name-vectors.json"), "utf8")) as {
    vectors: ReplaceNameVector[];
  }
).vectors;
