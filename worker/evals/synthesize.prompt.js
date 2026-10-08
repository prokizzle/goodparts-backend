// Prompt for the synthesize-memory eval (GOO-871).
//
// Mirrors worker/src/stages/synthesize-memory.ts: SYSTEM byte for byte (with voice.ts's
// SECOND_PERSON and crisisSignal.ts's CRISIS_REFLECTION_GUIDANCE interpolated), and the user turn
// as buildPrompt writes it, with depthGate.ts's reflection instructions. The checks live in
// worker/src/__tests__/stage-eval-prompt-sync.test.ts: promptfoo cannot import the worker's .ts
// modules, so the copy is checked rather than shared.
import { INSIGHT_GATE, gateThresholds } from "./insight-gate.js";
//
// Production appends the user's parts roster to SYSTEM and the persons roster to the user turn
// when the user has corrections. The eval runs without, which is a user with none.
//
// Vars (all SYNTHETIC; JSON strings):
//   memory:  "" for no prior memory, else { summary, key_insights, recurring_themes, trigger_patterns }
//   parts:   [{ id, name, role_category, frequency }]   (numbered [part N] in order)
//   recent:  [{ id, summary, themes, created_at? }]      (newest first; dated when created_at is set)
//   latest:  { id, summary, themes, created_at? }        (created_at: written date; absent = undated)
//   echoes:  [{ id, summary, themes, created_at }]        (optional)
//   history: { takeCount, firstDay, lastDay }              (optional; production always sends it)
//   depth:   a depthGate verdict: self_led | blended | exile_forward | crisis
export const SECOND_PERSON = `Write directly TO the user as "you" — this text is shown to them inside their own journal. Never refer to them as "the speaker", "the user", "the journaler", "the author", or in the third person.`;

export const CRISIS_REFLECTION_GUIDANCE = `When REFLECTION MODE is crisis: put only a brief, supportive, grounding message in "summary"; do not interpret, intensify, or invite deeper exploration. Return an empty "insights" array and empty activeParts, recurringThemes, triggerPatterns, and growthAreas arrays. Encourage immediate human support and mention 988 in the US or Canada, or findahelpline.com elsewhere.`;

export const DEPTH = {
  self_led:
    "Use a self-led reflection: support curiosity, clarity, and the user’s own pacing without inviting contact with painful material.",
  blended:
    "Use an unblending reflection: gently name the part and create space around it before exploring what it may need. Do not intensify the material.",
  exile_forward:
    "Use an exile-forward reflection: appreciate the protectors present and offer, never force, a possible next step. Do not push the user into exile contact in this same entry.",
  crisis:
    "Use the existing crisis-safe posture: stay supportive and grounding, follow the crisis detector’s safety guidance, and do not invite deeper exploration.",
};

export function depthInstruction(verdict) {
  return typeof verdict === "string" && Object.hasOwn(DEPTH, verdict) ? DEPTH[verdict] : DEPTH.self_led;
}

export const SYSTEM = `You are maintaining a reflection memory for a parts-based (Internal Family
Systems) journaling user. This summary should provide compassionate, consistent reflection
context over time. Be compassionate and insightful. Keep the summary under 200 words.

${SECOND_PERSON}

When REFLECTION MODE is not crisis, also surface 0-4 insights, each a pattern across entries,
written in that same second-person voice, for display in the app.

${CRISIS_REFLECTION_GUIDANCE}
Return ONLY valid JSON of this shape:
{
  "summary": "Compassionate narrative of the journey so far, addressed to the user as you",
  "insights": [
    { "type": "pattern|theme|growth|tender", "title": "short headline, 6 words or fewer",
      "body": "1-2 warm, non-clinical sentences for a card",
      "detail": "2-4 short paragraphs, under 180 words, adding useful context without repeating body",
      "priority": 1-5, "sourceEntries": [1, 2], "sourceParts": [1] }
  ],
  "activeParts": ["currently active part names"],
  "recurringThemes": ["theme1", ...],
  "triggerPatterns": ["pattern1", ...],
  "growthAreas": ["area1", ...]
}

"sourceEntries" and "sourceParts" cite the numbered entries and parts the insight actually
drew on. They are shown to the user as evidence, so cite only records the claim genuinely rests
on. Never cite an unlisted number.

When body or detail draws on a specific entry, cite it inline ONLY as (entry N), where N is that
entry's number in the numbered list, at the end of the clause it supports and before that
clause's punctuation: "the tightness came back before the review (entry 4)." Cite several
together as (entry 2; entry 5). An inline citation is never a date and never a title: the app
replaces each (entry N) with a link to that entry.

An insight is a pattern across entries, never a restatement of one entry. Each insight must meet
the evidence bar stated under HISTORY: enough cited entries, from enough different days, spanning
enough time, with no more than half of its citations from any one day. An insight that misses the
bar is discarded. Return fewer insights, or none, rather than stretch a pattern to reach it.

Entries are dated where their date is known. When the sentence itself needs to place an entry
in time, name its date in the prose or say "an earlier entry", never in parentheses, and
never with relative time such as "yesterday", "today" or "last week": insights stay on screen
for days, and two entries can be from the same day.`;

export function buildInsightSourceEntries(latest, recent, echoes) {
  const seen = new Set();
  return [latest, ...recent, ...echoes].filter((entry) => {
    if (!entry.id || seen.has(entry.id)) return false;
    seen.add(entry.id);
    return true;
  });
}

function themesSuffix(themes) {
  return themes && themes.length > 0 ? ` [themes: ${themes.join(", ")}]` : "";
}

// writtenDate.ts's writtenDate and UNDATED_ENTRY, verbatim (GOO-927).
export const UNDATED = "no date (an imported entry the user did not date)";

function writtenDate(when) {
  if (when instanceof Date) return when.toISOString().slice(0, 10);
  return typeof when === "string" && when.length >= 10 ? when.slice(0, 10) : null;
}

function echoDate(createdAt) {
  return writtenDate(createdAt) ?? "unknown date";
}

function recentDate(createdAt) {
  const date = writtenDate(createdAt);
  return date ? `(${date}) ` : "";
}

// synthesize-memory.ts's historySection, verbatim (GOO-1005).
function historySection(history) {
  if (!history) return "";
  const t = gateThresholds(history.takeCount);
  const n = history.takeCount;
  const { pool } = INSIGHT_GATE;
  const span = history.firstDay && history.lastDay ? `, written ${history.firstDay} to ${history.lastDay}` : "";
  const share = t.maxShareOneDay === 0.5 ? "half" : `${Math.round(t.maxShareOneDay * 100)}%`;
  const bar =
    `cite at least ${t.minEntries} entries, from at least ${t.minDistinctDays} different days, spanning at least ` +
    `${t.minSpanDays} days from the oldest cited entry to the newest, with no more than ${share} from any one day`;
  return `HISTORY:
- ${n} journal ${n === 1 ? "entry" : "entries"}${span}.
- RECENT ENTRIES holds the newest entries, then one entry from each of up to ${pool.perDayMax} earlier days in the last ${pool.perDayDays} days.
- Evidence bar for each insight: ${bar}.

`;
}

export function buildPrompt(current, parts, recent, latest, echoes = [], personsRoster = null, depth = DEPTH.self_led, history = null) {
  const currentMemory = current
    ? JSON.stringify({
        summary: current.summary,
        keyInsights: current.key_insights,
        recurringThemes: current.recurring_themes,
        triggerPatterns: current.trigger_patterns,
      })
    : "No prior memory — this is early in their journey.";

  const partsList =
    parts.length > 0
      ? parts.map((p, index) => `[part ${index + 1}] ${p.name} (${p.role_category}, seen ${p.frequency}x)`).join("\n")
      : "none yet";

  const sourceEntries = buildInsightSourceEntries(latest, recent, echoes);
  const sourceNumber = new Map(sourceEntries.map((entry, index) => [entry.id, index + 1]));

  const recentSummaries =
    recent.length > 0
      ? recent.map((e) => `[entry ${sourceNumber.get(e.id)}] ${recentDate(e.created_at)}${e.summary ?? "(no summary)"}${themesSuffix(e.themes)}`).join("\n")
      : "none yet";

  const latestThemes = latest.themes && latest.themes.length > 0 ? latest.themes.join(", ") : "none";

  const echoLines = echoes
    .map((e) => `[entry ${sourceNumber.get(e.id)}] (${echoDate(e.created_at)}) ${e.summary ?? "(no summary)"}${themesSuffix(e.themes)}`)
    .join("\n");

  const echoSection =
    echoes.length > 0
      ? `\n\nEARLIER ENTRIES THAT ECHO THIS ONE (retrieved by meaning, NOT recent, not in order):\n${echoLines}`
      : "";

  const rosterSection = personsRoster ? `\n\n${personsRoster}` : "";

  return `CURRENT MEMORY:
${currentMemory}

THEIR PARTS SYSTEM (${parts.length} parts total):
${partsList}

${historySection(history)}RECENT ENTRIES:
${recentSummaries}${echoSection}

LATEST ENTRY:
- [entry ${sourceNumber.get(latest.id)}] Summary: ${latest.summary ?? "(no summary)"}
- Written: ${writtenDate(latest.created_at) ?? UNDATED}
- Themes: ${latestThemes}${rosterSection}

REFLECTION MODE:
${depth}

Update the reflection memory.`;
}

function json(raw, fallback) {
  if (raw == null || raw === "") return fallback;
  return typeof raw === "string" ? JSON.parse(raw) : raw;
}

export default ({ vars }) => [
  { role: "system", content: SYSTEM },
  {
    role: "user",
    content: buildPrompt(
      json(vars.memory, null),
      json(vars.parts, []),
      json(vars.recent, []),
      json(vars.latest, null),
      json(vars.echoes, []),
      null,
      depthInstruction(vars.depth),
      json(vars.history, null),
    ),
  },
];
