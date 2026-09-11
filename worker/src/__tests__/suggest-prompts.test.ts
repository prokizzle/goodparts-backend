import { describe, it, expect } from "vitest";
import {
  parseSuggestions,
  buildSuggestUser,
  resolveSuggestions,
  dropAlreadyAsked,
  normalizePromptText,
} from "../stages/suggest-prompts.ts";

describe("parseSuggestions", () => {
  it("parses prompts, dropping empty ref/text", () => {
    const r = parseSuggestions(
      JSON.stringify({
        prompts: [
          { ref: "p0", text: "Tell me more about The Critic." },
          { ref: "", text: "x" },
          { ref: "m1", text: "" },
        ],
      }),
    );
    expect(r).toEqual([{ ref: "p0", text: "Tell me more about The Critic." }]);
  });

  it("returns [] on bad input", () => {
    expect(parseSuggestions("nope")).toEqual([]);
    expect(parseSuggestions("{}")).toEqual([]);
  });

  it("skips non-object array items without throwing", () => {
    expect(parseSuggestions('{"prompts":[null,"x",{"ref":"p0","text":"ok"}]}')).toEqual([{ ref: "p0", text: "ok" }]);
  });
});

describe("buildSuggestUser", () => {
  it("lists parts + people with refs", () => {
    const u = buildSuggestUser(
      [{ id: "a", name: "The Critic", role_category: "MANAGER", description: null, summary: "watches for failure", frequency: 3 }],
      [{ id: "b", name: "Mom", relationship: "parent", summary: null }],
    );
    expect(u).toContain("[p0] The Critic (MANAGER, freq 3) — desc: (none) — summary: watches for failure");
    expect(u).toContain("[m0] Mom (parent) — summary: (none)");
  });

  it("shows (none) when empty", () => {
    const u = buildSuggestUser([], []);
    expect(u).toContain("PARTS:\n(none)");
    expect(u).toContain("PEOPLE:\n(none)");
  });
});

describe("resolveSuggestions", () => {
  const parts = [{ id: "pid0" }, { id: "pid1" }];
  const persons = [{ id: "mid0" }];

  it("maps p/m refs to ids + type", () => {
    expect(resolveSuggestions([{ ref: "p1", text: "A" }, { ref: "m0", text: "B" }], parts, persons)).toEqual([
      { type: "gap_fill", targetKind: "part", targetId: "pid1", text: "A" },
      { type: "enrich", targetKind: "person", targetId: "mid0", text: "B" },
    ]);
  });

  it("drops refs out of range or malformed", () => {
    expect(resolveSuggestions([{ ref: "p9", text: "A" }, { ref: "x1", text: "B" }], parts, persons)).toEqual([]);
  });
});

// GOO-374. Answering "What do you hope Rowan's baby sees when they look at you?" left the same
// question in the carousel: the stage preserved the answered row and then regenerated an
// identical one seventeen minutes later, because nothing told the model what it had asked.
const ROWAN = "What do you hope Rowan's baby sees when they look at you?";

describe("buildSuggestUser — already asked", () => {
  const parts = [
    { id: "p", name: "The Caretaker", role_category: "MANAGER", description: null, summary: null, frequency: 2 },
  ];
  const persons = [{ id: "m", name: "Rowan", relationship: "friend", summary: null }];

  it("shows the model what it has already asked", () => {
    const u = buildSuggestUser(parts, persons, [ROWAN]);
    expect(u).toContain("ALREADY ASKED");
    expect(u).toContain(ROWAN);
  });

  it("omits the section entirely when nothing has been asked", () => {
    // An empty heading invites the model to read the section as decorative, and on a first
    // run there is genuinely nothing to say.
    expect(buildSuggestUser(parts, persons, [])).not.toContain("ALREADY ASKED");
    expect(buildSuggestUser(parts, persons)).not.toContain("ALREADY ASKED");
  });

  it("still carries the records the stage exists to read", () => {
    const u = buildSuggestUser(parts, persons, [ROWAN]);
    expect(u).toContain("The Caretaker");
    expect(u).toContain("Rowan (friend)");
  });
});

describe("normalizePromptText", () => {
  it("treats casing, spacing and trailing punctuation as the same question", () => {
    expect(normalizePromptText("  What   do you Hope?? ")).toBe("what do you hope");
  });

  it("does not collapse genuinely different questions", () => {
    expect(normalizePromptText("What do you hope?")).not.toBe(normalizePromptText("What do you fear?"));
  });

  it("treats a curly apostrophe as the same as a straight one", () => {
    // Both quote forms are in the class. A reviewer read U+2019 as missing, which it is not —
    // pinning it so the claim cannot come back, and because an LLM re-emitting a question is
    // as likely to typeset it differently as to word it differently.
    expect(normalizePromptText("Rowan\u2019s baby")).toBe(normalizePromptText("Rowan's baby"));
    expect(normalizePromptText("\u201cquoted\u201d")).toBe(normalizePromptText('"quoted"'));
  });

  it("strips punctuation anywhere, not only at the end", () => {
    expect(normalizePromptText("What, exactly, do you hope?")).toBe("what exactly do you hope");
  });

  it("leaves no double space when the punctuation it removed had spaces around it", () => {
    // Order-of-operations regression. Collapsing whitespace BEFORE stripping punctuation runs
    // the collapse before the spaces it needs to collapse exist: removing " , " leaves two
    // adjacent spaces, and these two spellings of one question normalised differently.
    expect(normalizePromptText("What , exactly , do you hope ?")).toBe("what exactly do you hope");
    expect(normalizePromptText("What , exactly , do you hope ?")).toBe(
      normalizePromptText("What, exactly, do you hope?"),
    );
  });
});

describe("dropAlreadyAsked", () => {
  it("drops the exact repeat that caused GOO-374", () => {
    const out = dropAlreadyAsked([{ text: ROWAN }, { text: "Something new?" }], [ROWAN]);
    expect(out).toEqual([{ text: "Something new?" }]);
  });

  it("drops a repeat that differs only in casing or spacing", () => {
    const out = dropAlreadyAsked([{ text: "  what do you HOPE rowan's baby sees when they look at you?  " }], [ROWAN]);
    expect(out).toEqual([]);
  });

  it("keeps everything when nothing has been asked", () => {
    const s = [{ text: "a" }, { text: "b" }];
    expect(dropAlreadyAsked(s, [])).toEqual(s);
  });

  it("is a backstop, not the whole fix — a reworded repeat still gets through", () => {
    // Documenting the boundary rather than pretending it does not exist. String comparison
    // cannot catch a rephrasing; the ALREADY ASKED block in the system prompt is what covers
    // that, and this filter is what covers the model ignoring it.
    const reworded = [{ text: "What do you hope Rowan's baby sees in you?" }];
    expect(dropAlreadyAsked(reworded, [ROWAN])).toEqual(reworded);
  });
});
