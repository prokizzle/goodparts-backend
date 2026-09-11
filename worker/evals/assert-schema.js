// Structural schema check for the analyze output — the hard constraints the
// worker's parseAnalysis relies on. Returns a promptfoo GradingResult.
const ROLES = new Set(["PROTECTOR", "EXILE", "FIREFIGHTER", "MANAGER"]);

export default (output) => {
  let o;
  try {
    o = JSON.parse(output);
  } catch {
    return { pass: false, score: 0, reason: "output is not valid JSON" };
  }

  const errs = [];
  if (o.title != null && typeof o.title !== "string") errs.push("title must be string or null");
  if (typeof o.title === "string" && o.title.length > 45) errs.push("title > 45 chars");
  if (!o.mood || typeof o.mood.primary !== "string") errs.push("mood.primary missing");
  if (o.mood && (typeof o.mood.score !== "number" || o.mood.score < 1 || o.mood.score > 10)) {
    errs.push("mood.score must be a number 1-10");
  }
  if (!Array.isArray(o.themes)) errs.push("themes must be an array");
  if (typeof o.summary !== "string") errs.push("summary must be a string");
  if (!Array.isArray(o.parts)) {
    errs.push("parts must be an array");
  } else {
    for (const p of o.parts) {
      if (!ROLES.has(p?.roleCategory)) errs.push(`invalid roleCategory: ${p?.roleCategory}`);
    }
  }

  return errs.length
    ? { pass: false, score: 0, reason: errs.join("; ") }
    : { pass: true, score: 1, reason: "schema ok" };
};
