/**
 * Writes expire-naming-vectors.json from the local Supabase stack (GOO-1144 PR3). Run it after a
 * Postgres or Unicode change, or when adding a case, from backend/worker with the stack up:
 *
 *     DB_SSL=disable DATABASE_URL=postgres://postgres:postgres@127.0.0.1:54322/postgres \
 *       node --experimental-strip-types src/__tests__/names/generate-expire-naming-vectors.ts
 *
 * Every `expected` is Postgres's own answer (expire-naming-oracle.ts). Synthetic names only.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "../../db.ts";
import { type ExpiryCase, pgExpires } from "../integration/expire-naming-oracle.ts";
import { REPLACE_NAME_VECTORS } from "./replace-name-vectors.ts";

type Labeled = ExpiryCase & { label: string };

const plain = (label: string, name: string | null, title: string | null, body: string | null = null): Labeled => ({
  label,
  name,
  title,
  body,
  titleSealed: false,
  bodySealed: false,
});

const HAND: Labeled[] = [
  plain("case: lower name in a capitalised title", "the planner", "The Planner keeps lists"),
  plain("case: capitalised name in a lower body", "The Critic", null, "when the critic speaks"),
  plain("substring, not a whole word: SQL matches inside words", "plan", "The Planner"),
  plain("absent from both", "The Guard", "A quiet week", "Nothing about anyone"),
  plain("null title and body", "The Guard", null, null),
  plain("null name", null, "The Guard"),
  plain("empty name", "", "The Guard"),
  plain("spaces only: btrim strips them", "   ", "The   Guard"),
  plain("a tab is not stripped by btrim", "\t", "a\ttab"),
  plain("leading space kept in the needle", " Guard", "TheGuard and The Guard"),
  plain("leading space kept, no spaced match", " Guard", "TheGuard"),
  plain("final sigma in the name, mid-word in the text", "ΟΔΟΣ", "οδοσ"),
  plain("final sigma in the name, word end in the text", "ΟΔΟΣ", "ΤΗΣ ΟΔΟΣ ΕΔΩ"),
  plain("final sigma: text lowered with context", "οδος", "ΟΔΟΣ"),
  plain("dotted capital I lowers to i plus a dot", "İnan", "inan said"),
  plain("dotted capital I matches its own lowering", "İnan", "İNAN said"),
  plain("dotless i is not i", "ılgaz", "ilgaz"),
  plain("sharp s is not ss", "Straße", "strasse"),
  plain("capital sharp s lowers to sharp s", "STRAẞE", "straße"),
  plain("combining acute is not the precomposed letter", "René", "René"),
  plain("combining acute matches itself", "René", "RENÉ arrived"),
  plain("Kelvin sign lowers to k", "Kai", "kai"),
  plain("long s does not lower to s", "ſam", "sam"),
  plain("emoji in the name", "The 🌱 One", "the 🌱 one again"),
  plain("a code point Postgres does not assign stays as it is", "\u{10D50}", "\u{10D70}"),
  plain("a code point Postgres does not assign matches itself", "\u{10D50}x", "a \u{10D50}X b"),
  plain("regex metacharacters are literal", "A.B*", "a.b* here"),
  plain("regex metacharacters do not match as patterns", "A.B*", "axbbb"),
  { label: "sealed-only title expires whatever the name", name: "The Guard", title: null, body: "unrelated", titleSealed: true, bodySealed: false },
  { label: "sealed-only body expires whatever the name", name: "The Guard", title: "unrelated", body: null, titleSealed: false, bodySealed: true },
  { label: "sealed beside plaintext is not sealed-only", name: "The Guard", title: "unrelated", body: "also unrelated", titleSealed: true, bodySealed: true },
  { label: "sealed-only but an empty name expires nothing", name: " ", title: null, body: null, titleSealed: true, bodySealed: true },
];

/** Every replace-name input reused: its old name as the name, its haystack as title then body. */
const DERIVED: Labeled[] = REPLACE_NAME_VECTORS.flatMap((v) => [
  plain(`replace corpus, title: ${v.label}`, v.old, v.hay),
  plain(`replace corpus, body: ${v.label}`, v.old, null, v.hay),
]);

const cases = [...HAND, ...DERIVED];
const userId = randomUUID();
await sql`
  insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at)
  values (${userId}, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
          ${`vectors-${userId}@test.dev`}, now(), now())
`;
try {
  const answers = await pgExpires(sql, userId, cases);
  const [{ version }] = await sql<{ version: string }[]>`select current_setting('server_version') as version`;
  const vectors = cases.map((c, i) => ({ ...c, expected: answers[i]! }));
  const out = {
    generatedBy: `public.expire_insights_naming on the local stack (PostgreSQL ${version}, ICU en-US)`,
    vectors,
  };
  writeFileSync(join(import.meta.dirname, "expire-naming-vectors.json"), `${JSON.stringify(out, null, 2)}\n`);
  console.log(`wrote ${vectors.length} vectors`);
} finally {
  await sql`delete from auth.users where id = ${userId}`;
  await sql`delete from public.vendor_erasure_inbox where user_id = ${userId}`;
  await sql`delete from public.deletion_register where user_id = ${userId}`;
  await sql.end();
}
