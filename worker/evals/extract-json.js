// JSON extraction for evals — deliberately NOT a copy of worker/src/llm.ts.
//
// The worker reads the AI Gateway's `message.content`, which holds the answer alone.
// promptfoo surfaces reasoning AND content concatenated, so an eval output looks like
// `Thinking: <the model restating the system prompt, braces and all> {...the answer}`.
//
// That breaks a first-brace scan: the echoed system prompt contains the JSON SCHEMA
// example, so `indexOf("{")` lands inside the model's own recitation of it and the
// balanced scan either throws or returns the schema. Three of seven bare-variant cases
// failed that way and looked like classification misses.
//
// So this scans for the LAST balanced object instead, which is the answer the worker
// would have received. Production is not exposed to this — it never sees the reasoning
// field, and all 36 production entries are enriched with zero analysis errors.
function balancedFrom(text, start) {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

export function extractJsonObject(raw) {
  let text = String(raw).trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1]) text = fence[1].trim();
  try {
    return JSON.parse(text);
  } catch {
    /* fall through */
  }
  // Candidate `{` positions, LAST first: the answer trails the reasoning.
  const starts = [];
  for (let i = 0; i < text.length; i++) if (text[i] === "{") starts.push(i);
  for (const start of starts.reverse()) {
    const slice = balancedFrom(text, start);
    if (!slice) continue;
    try {
      const parsed = JSON.parse(slice);
      // The answer is the object carrying the analysis, not a fragment of the echoed
      // schema that happens to parse.
      if (parsed && typeof parsed === "object" && "parts" in parsed) return parsed;
    } catch {
      /* try an earlier brace */
    }
  }
  throw new Error("no analysis object found");
}
