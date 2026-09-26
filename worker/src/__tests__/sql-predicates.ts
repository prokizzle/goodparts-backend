/**
 * Text checks for SQL that a unit test reads through a postgres.js tag double (GOO-620).
 *
 * These are tripwires, not the semantic check. They catch a filter being dropped, and they
 * tolerate case, spacing, a table alias and the one equivalent spelling, so a correct rewrite does
 * not turn the suite red. They cannot tell a wrong predicate that still contains the right words
 * (`... or source = 'take'`) from a right one. The integration files run the same rules against
 * the real schema: recency-takes-only, seed-prompts-imports and retrieval.
 */

/**
 * The query reads takes only: `source = 'take'`, or `source <> 'import'` (also `!=`). The two are
 * the same filter because entries.source is NOT NULL, every row older than the column holds its
 * constant default 'take', and entries_source_known admits only 'take' and 'import' on every row
 * written since (20260926000002).
 */
export const TAKES_ONLY = /\b(?:\w+\.)?source\s*(?:=\s*'take'|(?:<>|!=)\s*'import')/i;
