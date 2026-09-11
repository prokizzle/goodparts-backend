# Pattern: LLM JSON Parsing

## Description
LLM output is untrusted text, not a typed value. Every place a model's response is
turned into domain data follows the same three steps:

1. **Extract defensively.** Strip code fences, then scan for a *balanced* JSON object
   and keep scanning past a malformed block, because models emit prose, fences, and the
   occasional broken fragment around the real object.
2. **Validate the shape field by field.** Nothing is trusted to exist or to have the
   right type: arrays are checked with `Array.isArray`, strings are coerced and trimmed,
   numbers are only accepted when they really are numbers, blank entries are dropped,
   and out-of-range values are clamped.
3. **Coerce enum-like fields to a known set with an `UNKNOWN` fallback.** An unexpected
   label never reaches the database and never throws — it lands in the explicit unknown
   bucket.

Consequences of a bad field are chosen deliberately: a malformed item is skipped, a
reference that does not resolve is dropped, and only a genuinely unusable response
fails the step.

## When to Use
- Any stage or handler that asks a model for JSON and then writes the result to the
  database (entry analysis, prompt suggestion, rename suggestion).
- Any field the model fills with a category, role, or type name that the schema
  constrains.
- Any list where partial results are better than none — validate per item and skip the
  bad ones rather than rejecting the whole response.

## Pattern
```
raw ──► extractJsonObject(raw)      // fences stripped, balanced scan, tolerant of prose
     ──► shape check                 // Array.isArray / typeof guards per field
     ──► per-item validate + coerce  // trim, clamp, dedupe, coerceRole(...)
     ──► filter out the unusable     // empty names, unresolvable refs
     ──► typed domain object
```
`coerceRole`-style helpers uppercase the value, test membership in a frozen set, and
return `UNKNOWN` on miss. Reference resolution filters rather than throws, so one bad
pointer costs one suggestion, not the whole stage.

## Example
Enum coercion against a known set, with `UNKNOWN` as the fallback:

`worker/src/stages/types.ts`

```typescript
const VALID_ROLES = new Set(["PROTECTOR", "EXILE", "FIREFIGHTER", "MANAGER", "UNKNOWN"]);

export function coerceRole(value: unknown): DetectedPart["roleCategory"] {
  const v = String(value ?? "").toUpperCase();
  return (VALID_ROLES.has(v) ? v : "UNKNOWN") as DetectedPart["roleCategory"];
}
```

The analyze stage's parse/validate helper — every field defaulted, parts validated per
item and filtered:

`worker/src/stages/analyze.ts`

```typescript
export function parseAnalysis(raw: string): AnalysisResult {
  const obj = extractJsonObject(raw) as Record<string, unknown>;
  const mood = (obj.mood ?? {}) as Record<string, unknown>;
  const rawParts = Array.isArray(obj.parts) ? (obj.parts as Record<string, unknown>[]) : [];
  const title = clampTitle(String(obj.title ?? ""));

  const parts: DetectedPart[] = rawParts
    .map((p) => ({
      name: String(p.name ?? "").trim(),
      roleCategory: coerceRole(p.roleCategory),
      description: p.description ? String(p.description) : undefined,
      quote: p.quote ? String(p.quote) : undefined,
      sentiment: typeof p.sentiment === "number" ? p.sentiment : undefined,
    }))
    .filter((p) => p.name.length > 0);

  return {
    title: title || null,
    mood: {
      primary: String(mood.primary ?? "unknown"),
      score: Number(mood.score ?? 5),
    },
    themes: Array.isArray(obj.themes) ? (obj.themes as unknown[]).map(String) : [],
    summary: String(obj.summary ?? ""),
    parts,
  };
}
```

The edge function's extractor — fences stripped, balanced scan, and a retry past a
malformed block (shown in two excerpts from the same function):

`supabase/functions/suggest-part-names/handler.ts`

````typescript
/** Pull the first *parseable* balanced JSON object out of a raw LLM string,
 *  tolerating code fences and trailing prose. If the first balanced block doesn't
 *  parse, keep scanning for the next `{` — the model sometimes emits a malformed
 *  fragment before the real object. Returns null when nothing parses. */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw.replace(/```json/gi, '').replace(/```/g, '').trim();
  let searchFrom = 0;
  for (;;) {
    const start = cleaned.indexOf('{', searchFrom);
    if (start === -1) return null;
````

`supabase/functions/suggest-part-names/handler.ts`

```typescript
    if (end === -1) return null; // no balanced close from here on
    try {
      return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      searchFrom = start + 1; // this block was malformed — look for the next one
    }
  }
}
```

Shape validation on top of it — non-objects skipped, blank names dropped, duplicates and
the current name removed, confidence clamped, output capped:

`supabase/functions/suggest-part-names/handler.ts`

```typescript
/** Validate + clean the model's suggestions: keep well-formed, non-blank names,
 *  drop the current name and case-insensitive duplicates, cap to `limit`. */
export function parseSuggestions(raw: string, currentName: string, limit: number): Suggestion[] {
  const obj = extractJsonObject(raw);
  const arr = obj && Array.isArray(obj.suggestions) ? (obj.suggestions as unknown[]) : [];
  const seen = new Set<string>([currentName.trim().toLowerCase()]);
  const out: Suggestion[] = [];
  for (const item of arr) {
    if (typeof item !== 'object' || item === null) continue;
    const r = item as Record<string, unknown>;
    const name = typeof r.name === 'string' ? r.name.trim() : '';
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      // Clamp — the model can emit confidences outside the intended 0..1 range.
      confidence: typeof r.confidence === 'number' ? Math.max(0, Math.min(1, r.confidence)) : undefined,
      reason: typeof r.reason === 'string' && r.reason.trim() ? r.reason.trim() : undefined,
    });
    if (out.length >= limit) break;
  }
  return out;
}
```

A model-supplied reference that does not resolve is **silently dropped**, not raised —
one unusable pointer costs one prompt, and the stage still writes the rest:

`worker/src/stages/suggest-prompts.ts`

```typescript
/** Resolve LLM refs (p<idx>/m<idx>) back to concrete part/person ids + type. */
export function resolveSuggestions(
  suggestions: SuggestedPrompt[],
  parts: { id: string }[],
  persons: { id: string }[],
): ResolvedPrompt[] {
  const out: ResolvedPrompt[] = [];
  for (const s of suggestions) {
    const m = /^([pm])(\d+)$/.exec(s.ref);
    if (!m) continue;
    const idx = Number(m[2]);
    if (m[1] === "p") {
      const t = parts[idx];
      if (t) out.push({ type: "gap_fill", targetKind: "part", targetId: t.id, text: s.text });
    } else {
      const t = persons[idx];
      if (t) out.push({ type: "enrich", targetKind: "person", targetId: t.id, text: s.text });
    }
  }
  return out;
}
```

The same file treats an unparseable response as "no prompts" rather than a stage
failure:

`worker/src/stages/suggest-prompts.ts`

```typescript
export function parseSuggestions(raw: string): SuggestedPrompt[] {
  let obj: Record<string, unknown> = {};
  try {
    const parsed = extractJsonObject(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      obj = parsed as Record<string, unknown>;
    }
  } catch {
    /* garbage LLM output → no prompts (non-fatal stage) */
  }
```

## Files Using This Pattern
- `worker/src/llm.ts` — `extractJsonObject`: strips a code fence, tries `JSON.parse`
  first, then falls back to a balanced-brace scan.
- `worker/src/stages/types.ts` — `VALID_ROLES` + `coerceRole`, the `UNKNOWN`-fallback
  enum coercion shared by the stages.
- `worker/src/stages/analyze.ts` — `parseAnalysis` validates title, mood, themes,
  summary, and each detected part before anything is written to `entries` / `parts`.
- `worker/src/stages/suggest-prompts.ts` — `parseSuggestions` (unparseable output ⇒ no
  prompts, non-fatal) and `resolveSuggestions` (unresolvable ref ⇒ dropped).
- `supabase/functions/suggest-part-names/handler.ts` — its own `extractJsonObject` (with
  the malformed-block retry) plus `parseSuggestions` and `clampLimit`.

## Related
- [Decision: LLM Provider Routing](../../decisions/005-llm-provider-routing.md)
- [Feature: Entry Analysis](../../intent/feature-entry-analysis.md)

## Status
- **Created**: 2026-07-28
- **Status**: Active
