// Provider transform for the Bedrock candidates (GOO-871).
//
// Reduces a candidate's reply to what the worker's extractJsonObject (worker/src/llm/shared.ts)
// would parse: the body of a ```json fence if there is one, else the text itself, else the first
// balanced {...} object in it. The worker sends no response_format, so a fenced or lightly
// wrapped answer parses in production; without this, `is-json` would fail a Bedrock candidate
// for something production accepts. (The gateway baseline, removed with the gateway route in
// GOO-887, sent response_format json_object and never met the case.) A reply production could NOT parse is returned as is,
// so it still fails.
const FENCE = /```(?:json)?\s*([\s\S]*?)```/i;

function firstBalancedObject(text) {
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

function parses(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function bedrockOutput(output) {
  if (typeof output !== "string") return output;
  const trimmed = output.trim();
  const fence = trimmed.match(FENCE);
  const text = fence && fence[1] ? fence[1].trim() : trimmed;
  if (parses(text)) return text;
  const object = firstBalancedObject(text);
  return object && parses(object) ? object : output;
}
