import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExpiryCase } from "../integration/expire-naming-oracle.ts";

export interface ExpireNamingVector extends ExpiryCase {
  readonly label: string;
  readonly expected: boolean;
}

/**
 * Golden vectors for the departed-part-name insight expiry (GOO-1144 PR3). Each `expected` is what
 * `public.expire_insights_naming` did on the local Supabase stack (PostgreSQL 17, ICU en-US, the
 * provider production runs), written by `generate-expire-naming-vectors.ts`. Hand cases cover case,
 * Unicode lowering (final sigma, dotted capital I, sharp s, combining marks, code points Postgres
 * does not assign), substrings, spaces and sealed-only values; every input of
 * `replace-name-vectors.json` is reused as a name and a text. The unit suite checks the port against
 * them; the parity integration test re-asks Postgres for every one. Synthetic names only.
 */
export const EXPIRE_NAMING_VECTORS: ExpireNamingVector[] = (
  JSON.parse(readFileSync(join(import.meta.dirname, "expire-naming-vectors.json"), "utf8")) as {
    vectors: ExpireNamingVector[];
  }
).vectors;
