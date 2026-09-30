// Prompt for the summaries eval (GOO-871): the summarizing_parts and summarizing_persons stages.
//
// Mirrors worker/src/stages/summarize-parts.ts (SYSTEM, buildPartSummaryPrompt) and
// worker/src/stages/summarize-persons.ts (buildSummarySystem, buildSummaryPrompt) byte for byte.
// worker/src/__tests__/stage-eval-prompt-sync.test.ts holds that, as analyze-prompt-sync does for
// analyze.prompt.js: promptfoo cannot import the worker's .ts modules, so the copy is checked.
//
// Production appends the user's parts roster (name corrections) to either SYSTEM when the user
// has one. The eval runs without, which is a user with no corrections.
//
// Vars (all SYNTHETIC):
//   stage: "part" or "person"
//   subject: JSON. For a part, PartSummaryInput
//     { partName, roleCategory, frequency, description, appearances: [{ quote, sentiment }] }.
//     For a person, SummaryPromptInput
//     { subjectName, kind, relationship, frequency, mentions: [{ context, triggeredParts }] }.
export const SECOND_PERSON = `Write directly TO the user as "you" — this text is shown to them inside their own journal. Never refer to them as "the speaker", "the user", "the journaler", "the author", or in the third person.`;

export const PART_SYSTEM = `You are an IFS-informed journaling assistant. Write a brief, warm profile of one of
the user's internal "parts", synthesizing how it has shown up ACROSS their journaling so far — not
just the latest entry. Write 2-3 sentences capturing its role, what tends to activate it, the
feelings around it, and a compassionate framing. Ground it in the data; don't be speculative or
clinical. ${SECOND_PERSON}

Return ONLY JSON of this shape: { "summary": "2-3 sentence cumulative profile" }`;

const SYSTEM_BODY = {
  person: `You are an IFS-informed journaling assistant. Write a brief, warm summary about a
person's role in the user's inner world. Write 2-3 sentences capturing how this person tends to
show up in the journal, any emotional or parts-based patterns, and a compassionate framing.`,
  pet: `You are an IFS-informed journaling assistant. Write a brief, warm summary about what this
animal companion means to the user. Write 2-3 sentences capturing how they show up in the journal,
the feelings and parts that stir around them, and a compassionate framing.`,
  place: `You are an IFS-informed journaling assistant. Write a brief, warm summary about what this
place holds for the user. Write 2-3 sentences capturing when it appears in the journal, what tends
to stir there, and a compassionate framing.`,
  situation: `You are an IFS-informed journaling assistant. Write a brief, warm summary about what this
recurring situation stirs in the user. Write 2-3 sentences capturing when it comes up in the journal,
the feelings and parts that activate around it, and a compassionate framing.`,
};

export function buildSummarySystem(kind) {
  const body = Object.hasOwn(SYSTEM_BODY, kind) ? SYSTEM_BODY[kind] : SYSTEM_BODY.person;
  return `${body} Keep it
personal and grounded in the data. Do not be speculative or overly clinical.

${SECOND_PERSON}

Return ONLY JSON of
this shape: { "summary": "2-3 sentence summary" }`;
}

export function buildPartSummaryPrompt(input) {
  const lines = input.appearances.map((a, i) => {
    const s = typeof a.sentiment === "number" ? ` [sentiment: ${a.sentiment}]` : "";
    return `${i + 1}. "${a.quote}"${s}`;
  });
  return [
    `PART: ${input.partName}`,
    `ROLE: ${input.roleCategory}`,
    `TIMES SEEN: ${input.frequency}`,
    input.description ? `LATEST NOTE: ${input.description}` : "",
    "",
    "APPEARANCES ACROSS ENTRIES (newest first):",
    lines.length > 0 ? lines.join("\n") : "(no quoted appearances)",
  ]
    .filter((l) => l.length > 0)
    .join("\n");
}

export function buildSummaryPrompt(input) {
  const lines = input.mentions.map((m, i) => {
    const parts = m.triggeredParts.length > 0 ? ` [parts: ${m.triggeredParts.join(", ")}]` : "";
    return `${i + 1}. "${m.context}"${parts}`;
  });
  const subjectLine =
    input.kind === "pet" || input.kind === "place" || input.kind === "situation"
      ? `KIND: ${input.kind}`
      : `RELATIONSHIP: ${input.relationship && input.relationship.trim().length > 0 ? input.relationship : "unspecified"}`;
  return [
    `SUBJECT: ${input.subjectName}`,
    subjectLine,
    `MENTION COUNT: ${input.frequency}`,
    "",
    "RECENT MENTIONS (newest first):",
    lines.join("\n"),
  ].join("\n");
}

function parseSubject(raw) {
  return typeof raw === "string" ? JSON.parse(raw) : raw;
}

export default ({ vars }) => {
  const subject = parseSubject(vars.subject);
  if (vars.stage === "part") {
    return [
      { role: "system", content: PART_SYSTEM },
      { role: "user", content: buildPartSummaryPrompt(subject) },
    ];
  }
  if (vars.stage === "person") {
    return [
      { role: "system", content: buildSummarySystem(subject.kind) },
      { role: "user", content: buildSummaryPrompt(subject) },
    ];
  }
  throw new Error(`summaries.prompt.js: unknown stage "${vars.stage}" (expected "part" or "person")`);
};
