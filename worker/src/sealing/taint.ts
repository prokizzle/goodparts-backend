import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Taint (GOO-1146 PR-B2, decision 031). A model answer is tainted when its prompt showed any value
 * the stored plaintext does not hold: a sealed value that opened to something else, or that did
 * not open at all. A tainted answer is written sealed-only (Nick, 2026-10-19, option C), so what
 * the prompt opened never reaches a plaintext column.
 *
 * The opener is the one place every prompt read goes through (opener.ts), so it marks the scope
 * the read runs in. A job opens a scope for its whole run (pipeline.ts, resynthesis.ts), and each
 * write site opens its own inside it:
 *
 * - A mark goes to every enclosing scope, and a scope is tainted when it or any scope around it is
 *   marked. A value read before a stage ran (the entry's transcripts, a roster shared by the
 *   resynthesis stages) therefore taints the stages after it through the run's scope.
 * - Sibling scopes are apart: a scope started beside another never sees its marks.
 * - Outside any scope a mark is dropped and nothing is tainted. Every job entry point opens one.
 *
 * Coarser than the prompt, on purpose: any read the scope made counts, shown or not. A read that
 * over-taints writes an answer sealed-only that could have been plaintext; one that under-taints
 * would leak. On rows whose sealed copies open to their plaintext, nothing is ever marked.
 */

interface Scope {
  marked: boolean;
  readonly parent: Scope | undefined;
}

const storage = new AsyncLocalStorage<Scope>();

/** Run `fn` in a new scope inside the current one. */
export function withTaintScope<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run({ marked: false, parent: storage.getStore() }, fn);
}

/** Mark the current scope and every scope around it. */
export function markTainted(): void {
  for (let scope = storage.getStore(); scope !== undefined; scope = scope.parent) scope.marked = true;
}

/** Whether a read in this scope, or in any scope around it, showed what the plaintext does not hold. */
export function isTainted(): boolean {
  for (let scope = storage.getStore(); scope !== undefined; scope = scope.parent) {
    if (scope.marked) return true;
  }
  return false;
}

/**
 * Whether an opened value is its stored plaintext. Text, arrays and objects by value. A number
 * the opener parsed from `to_jsonb(col)::text` equals the digits postgres.js returns for a
 * numeric column (`6` and `"6.0"`).
 */
export function looselyEqual(opened: unknown, stored: unknown): boolean {
  if (opened === null || opened === undefined || stored === null || stored === undefined) {
    return (opened ?? null) === (stored ?? null);
  }
  if (typeof opened === "number" && typeof stored === "string") {
    return stored.trim() !== "" && Number(stored) === opened;
  }
  if (Array.isArray(opened) || Array.isArray(stored)) {
    if (!Array.isArray(opened) || !Array.isArray(stored) || opened.length !== stored.length) return false;
    return opened.every((value, i) => looselyEqual(value, stored[i]));
  }
  if (typeof opened === "object" && typeof stored === "object") {
    const a = opened as Record<string, unknown>;
    const b = stored as Record<string, unknown>;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((key) => Object.hasOwn(b, key) && looselyEqual(a[key], b[key]));
  }
  return opened === stored;
}
