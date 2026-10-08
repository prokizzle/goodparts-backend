import { describe, it, expect } from "vitest";
import {
  tokenizeEntryRefs,
  parseMemory,
  parseMemoryReply,
  clampPriority,
  buildPrompt,
  buildInsightSourceEntries,
  resolveSourceEntryIds,
  resolveSourcePartIds,
  SYSTEM,
  shapeInsightPool,
  echoRoom,
  gateInsights,
  gateLogLine,
  type GeneratedInsight,
} from "../stages/synthesize-memory.ts";
import { INSIGHT_GATE, gateThresholds } from "../stages/insight-gate.ts";
import { UNDATED_ENTRY } from "../stages/writtenDate.ts";

describe("clampPriority", () => {
  it("keeps valid priorities, rounding", () => {
    expect(clampPriority(3)).toBe(3);
    expect(clampPriority(2.4)).toBe(2);
  });
  it("clamps out-of-range to [1,5]", () => {
    expect(clampPriority(0)).toBe(1);
    expect(clampPriority(99)).toBe(5);
  });
  it("defaults non-finite / non-numeric to 3", () => {
    expect(clampPriority(NaN)).toBe(3);
    expect(clampPriority(Infinity)).toBe(3);
    expect(clampPriority("x")).toBe(3);
    expect(clampPriority(undefined)).toBe(3);
  });
});

describe("parseMemory", () => {
  it("parses a full payload", () => {
    const r = parseMemory(
      JSON.stringify({
        summary: "A compassionate journey.",
        insights: [
          { type: "Pattern", title: "Work stress returns", body: "It surfaces often.", priority: 4 },
          {
            type: "growth",
            title: "Naming needs",
            body: "You're getting clearer.",
            detail: "You are naming what you need more directly.\n\nThat clarity seems to create room for choice.",
            priority: 2,
            sourceEntries: [1],
            sourceParts: [2],
          },
        ],
        activeParts: ["The Manager", "The Exile"],
        recurringThemes: ["work", "family"],
        triggerPatterns: ["criticism"],
        growthAreas: ["self-compassion"],
      }),
    );
    expect(r.summary).toBe("A compassionate journey.");
    expect(r.insights).toHaveLength(2);
    expect(r.insights[0]).toEqual({
      type: "pattern", // lowercased
      title: "Work stress returns",
      body: "It surfaces often.",
      detailBody: null,
      priority: 4,
      sourceEntries: [],
      sourceParts: [],
    });
    expect(r.insights[1]).toMatchObject({
      detailBody: "You are naming what you need more directly.\n\nThat clarity seems to create room for choice.",
      sourceEntries: [1],
      sourceParts: [2],
    });
    expect(r.activeParts).toEqual(["The Manager", "The Exile"]);
    expect(r.recurringThemes).toEqual(["work", "family"]);
    expect(r.triggerPatterns).toEqual(["criticism"]);
    expect(r.growthAreas).toEqual(["self-compassion"]);
  });

  it("defaults all fields when empty object", () => {
    const r = parseMemory("{}");
    expect(r.summary).toBe("");
    expect(r.insights).toEqual([]);
    expect(r.activeParts).toEqual([]);
    expect(r.recurringThemes).toEqual([]);
    expect(r.triggerPatterns).toEqual([]);
    expect(r.growthAreas).toEqual([]);
  });

  it("returns an empty synthesis on malformed JSON instead of throwing", () => {
    const r = parseMemory("not json at all");
    expect(r.summary).toBe("");
    expect(r.insights).toEqual([]);
  });

  it("skips non-object insight items without throwing", () => {
    const r = parseMemory('{"insights":[null,"x",{"type":"theme","title":"t","body":"b"}]}');
    expect(r.insights).toEqual([
      {
        type: "theme",
        title: "t",
        body: "b",
        detailBody: null,
        priority: 3,
        sourceEntries: [],
        sourceParts: [],
      },
    ]);
  });

  it("allows empty arrays for first-run/sparse memory", () => {
    const r = parseMemory(
      '{"summary":"Early days.","insights":[],"activeParts":[],"recurringThemes":[],"triggerPatterns":[],"growthAreas":[]}',
    );
    expect(r.summary).toBe("Early days.");
    expect(r.activeParts).toEqual([]);
  });

  it("lowercases insight type, defaults priority, drops insights missing title or body", () => {
    const r = parseMemory(
      JSON.stringify({
        insights: [
          { type: "THEME", title: "Has both", body: "title and body" },
          { type: "growth", title: "", body: "no title" },
          { type: "growth", title: "no body", body: "" },
        ],
      }),
    );
    expect(r.insights).toHaveLength(1);
    expect(r.insights[0].type).toBe("theme");
    expect(r.insights[0].priority).toBe(3);
  });

  it("coerces non-string array members to strings and drops empties", () => {
    const r = parseMemory('{"summary":"S","activeParts":["A",1,"",true]}');
    expect(r.activeParts).toEqual(["A", "1", "true"]);
  });

  it("treats a non-array activeParts as empty (always an array of strings)", () => {
    const r = parseMemory('{"summary":"S","activeParts":"not-an-array"}');
    expect(r.activeParts).toEqual([]);
    expect(Array.isArray(r.activeParts)).toBe(true);
  });

  it("extracts JSON from a fenced/noisy response", () => {
    const r = parseMemory('```json\n{"summary":"Fenced"}\n```');
    expect(r.summary).toBe("Fenced");
  });

  it("drops a blank or non-string detail instead of duplicating the card body", () => {
    const blank = parseMemory(
      '{"insights":[{"type":"theme","title":"t","body":"b","detail":"   "}]}',
    );
    const nonString = parseMemory(
      '{"insights":[{"type":"theme","title":"t","body":"b","detail":{"text":"x"}}]}',
    );
    expect(blank.insights[0].detailBody).toBeNull();
    expect(nonString.insights[0].detailBody).toBeNull();
  });
});

// GOO-927: echoes were dated but this entry and the recent ones were not, so the model had no anchor
// for "yesterday". Insights stay on screen for days, so relative time also goes stale.
describe("buildPrompt — written dates", () => {
  const parts = [{ id: "p1", name: "The Critic", role_category: "PROTECTOR", frequency: 4 }];
  const recent = [{ id: "r1", summary: "rewrote the email", themes: null, created_at: new Date("2026-10-02T13:58:00Z") }];
  const echo = { id: "o1", summary: "older", themes: null, created_at: "2026-09-01T09:00:00Z" };

  it("dates this entry and the recent entries, beside the dated echoes", () => {
    const latest = { id: "latest", summary: "feedback from Dana", themes: null, created_at: "2026-10-02T14:02:00Z" };
    const prompt = buildPrompt(null, parts, recent, latest, [echo]);
    expect(prompt).toContain("- Written: 2026-10-02");
    expect(prompt).toContain("[entry 2] (2026-10-02) rewrote the email");
    expect(prompt).toContain("(2026-09-01) older");
  });

  it("says this entry has no date, rather than inventing one, for an undated import", () => {
    const latest = { id: "latest", summary: "an old page", themes: null, created_at: null };
    expect(buildPrompt(null, parts, [], latest)).toContain(`- Written: ${UNDATED_ENTRY}`);
  });

  it("tells the model to name entries by date, never with relative time", () => {
    expect(SYSTEM).toContain('never with relative time such as "yesterday", "today" or "last week"');
    expect(SYSTEM).toContain("can be from the same day");
  });
});

describe("buildPrompt — hybrid retrieval section", () => {
  const parts = [{ id: "p1", name: "The Critic", role_category: "PROTECTOR", frequency: 4 }];
  const recent = [{ id: "r1", summary: "felt tense before the review", themes: ["work"], created_at: null }];
  const latest = { id: "latest", summary: "same knot came back", themes: ["work"], created_at: null };

  it("omits the echo section entirely when there are no similar entries", () => {
    // Cold start, embedding failure, and a user with no history all land here, and the
    // prompt must read exactly as it did before hybrid retrieval existed.
    const prompt = buildPrompt(null, parts, recent, latest);
    expect(prompt).not.toContain("ECHO");
    expect(prompt).toContain("RECENT ENTRIES:");
    expect(prompt).toContain("LATEST ENTRY:");
  });

  it("includes the selected reflection mode", () => {
    const prompt = buildPrompt(null, parts, recent, latest, [], null, "Use the blended mode.");
    expect(prompt).toContain("REFLECTION MODE:\nUse the blended mode.");
  });

  it("includes the persons roster so insights use current names (GOO-454)", () => {
    const roster = "KNOWN PEOPLE — the user has corrected these names:\n- Cora (may be transcribed as: Kora)";
    const prompt = buildPrompt(null, parts, recent, latest, [], roster);
    expect(prompt).toContain("Cora (may be transcribed as: Kora)");
    expect(buildPrompt(null, parts, recent, latest)).not.toContain("KNOWN PEOPLE");
  });

  it("labels echoes as older and out of order, so they cannot read as the recent run", () => {
    // The whole value is that these are NOT recent. If the model reads them as the
    // continuation of RECENT ENTRIES it will infer a trend that never happened.
    const prompt = buildPrompt(null, parts, recent, latest, [
      {
        id: "e1",
        summary: "the same knot before a different review",
        themes: ["work", "fear"],
        created_at: new Date("2026-03-14T10:00:00Z"),
      },
    ]);
    expect(prompt).toContain("EARLIER ENTRIES THAT ECHO THIS ONE");
    expect(prompt).toContain("NOT recent");
    expect(prompt).toContain("(2026-03-14) the same knot before a different review");
    expect(prompt).toContain("[themes: work, fear]");
  });

  it("places echoes after the recent window and before the latest entry", () => {
    const prompt = buildPrompt(null, parts, recent, latest, [
      { id: "e1", summary: "older echo", themes: [], created_at: "2026-01-02T00:00:00Z" },
    ]);
    const recentAt = prompt.indexOf("RECENT ENTRIES:");
    const echoAt = prompt.indexOf("EARLIER ENTRIES THAT ECHO");
    const latestAt = prompt.indexOf("LATEST ENTRY:");
    expect(recentAt).toBeLessThan(echoAt);
    expect(echoAt).toBeLessThan(latestAt);
  });

  it("handles a string timestamp and a missing one without crashing", () => {
    // postgres.js may hand back either a Date or an ISO string depending on the column
    // and driver settings; neither should be able to break a best-effort stage.
    const prompt = buildPrompt(null, parts, recent, latest, [
      { id: "a", summary: "string date", themes: [], created_at: "2026-02-03T00:00:00Z" },
      { id: "b", summary: "no date", themes: null, created_at: null },
    ]);
    expect(prompt).toContain("(2026-02-03) string date");
    expect(prompt).toContain("(unknown date) no date");
  });
});

describe("parseMemory — per-insight source attribution", () => {
  it("parses the entry indices an insight says it drew on", () => {
    const r = parseMemory(
      JSON.stringify({
        insights: [{ type: "pattern", title: "t", body: "b", priority: 2, sourceEntries: [1, 3] }],
      }),
    );
    expect(r.insights[0].sourceEntries).toEqual([1, 3]);
  });

  it("defaults to no attribution when the model omits sourceEntries", () => {
    // The common case for a first synthesis. It must
    // mean "show no evidence", never "show all of it".
    const r = parseMemory('{"insights":[{"type":"theme","title":"t","body":"b"}]}');
    expect(r.insights[0].sourceEntries).toEqual([]);
  });

  it("treats a non-array sourceEntries as no attribution", () => {
    const r = parseMemory(
      '{"insights":[{"type":"theme","title":"t","body":"b","sourceEntries":"1,2"}]}',
    );
    expect(r.insights[0].sourceEntries).toEqual([]);
  });

  it("drops indices that are not positive integers", () => {
    // A 1-based index is the only thing that can be resolved against the source list;
    // anything else is model noise and must not become a citation.
    const r = parseMemory(
      JSON.stringify({
        insights: [
          {
            type: "pattern",
            title: "t",
            body: "b",
            sourceEntries: [1, 0, -2, 2.5, "3", null, NaN, 4],
          },
        ],
      }),
    );
    expect(r.insights[0].sourceEntries).toEqual([1, 4]);
  });

  it("dedupes repeated indices, keeping first-seen order", () => {
    const r = parseMemory(
      JSON.stringify({
        insights: [{ type: "pattern", title: "t", body: "b", sourceEntries: [3, 1, 3, 1] }],
      }),
    );
    expect(r.insights[0].sourceEntries).toEqual([3, 1]);
  });

  it("validates part citations with the same strict index contract", () => {
    const r = parseMemory(
      JSON.stringify({
        insights: [
          {
            type: "pattern",
            title: "t",
            body: "b",
            sourceParts: [2, 0, 2, "1", 3.5, 1],
          },
        ],
      }),
    );
    expect(r.insights[0].sourceParts).toEqual([2, 1]);
  });
});

describe("buildInsightSourceEntries", () => {
  it("uses the latest entry first, then recent entries, then semantic echoes", () => {
    const sources = buildInsightSourceEntries(
      { id: "latest", summary: "now", themes: ["work"], created_at: null },
      [{ id: "recent", summary: "yesterday", themes: [], created_at: "2026-08-08" }],
      [{ id: "echo", summary: "months ago", themes: [], created_at: "2026-03-01" }],
    );
    expect(sources.map((source) => source.id)).toEqual(["latest", "recent", "echo"]);
  });

  it("dedupes an entry id so the prompt cannot make repetition from one journal", () => {
    const latest = { id: "same", summary: "now", themes: [], created_at: null };
    expect(buildInsightSourceEntries(latest, [latest], [latest])).toEqual([latest]);
  });
});

describe("resolveSourceEntryIds", () => {
  const echoes = [
    { id: "a", summary: "one", themes: [], created_at: null },
    { id: "b", summary: "two", themes: [], created_at: null },
    { id: "c", summary: "three", themes: [], created_at: null },
  ];

  it("maps 1-based prompt indices to the entry ids they labelled", () => {
    expect(resolveSourceEntryIds([1, 3], echoes)).toEqual(["a", "c"]);
  });

  it("drops indices past the end of the echo list", () => {
    // The guard against a hallucinated citation. An index the prompt never showed
    // cannot become a receipt — a wrong entry under a claim is worse than none.
    expect(resolveSourceEntryIds([2, 9, 47], echoes)).toEqual(["b"]);
  });

  it("returns nothing when the insight attributed nothing", () => {
    expect(resolveSourceEntryIds([], echoes)).toEqual([]);
  });

  it("returns nothing when there were no echoes to cite", () => {
    expect(resolveSourceEntryIds([1, 2], [])).toEqual([]);
  });

  it("dedupes ids so an entry is never linked to the same insight twice", () => {
    expect(resolveSourceEntryIds([2, 2], echoes)).toEqual(["b"]);
  });
});

describe("resolveSourcePartIds", () => {
  const parts = [{ id: "p1" }, { id: "p2" }];

  it("maps valid 1-based part references and drops inventions", () => {
    expect(resolveSourcePartIds([2, 9, 1], parts)).toEqual(["p2", "p1"]);
  });
});

describe("buildPrompt — source numbering", () => {
  it("numbers echo lines so the model can cite them by index", () => {
    // Attribution is only possible if the prompt gives each entry a stable label.
    const prompt = buildPrompt(
      null,
      [],
      [],
      { id: "latest", summary: "now", themes: [], created_at: null },
      [
        { id: "a", summary: "first echo", themes: [], created_at: "2026-03-04T00:00:00Z" },
        { id: "b", summary: "second echo", themes: [], created_at: "2026-05-19T00:00:00Z" },
      ],
    );
    expect(prompt).toContain("[entry 2] (2026-03-04) first echo");
    expect(prompt).toContain("[entry 3] (2026-05-19) second echo");
  });

  it("numbers every entry and part the model is allowed to cite", () => {
    const prompt = buildPrompt(
      null,
      [{ id: "p1", name: "The Critic", role_category: "PROTECTOR", frequency: 4 }],
      [{ id: "r1", summary: "recent", themes: [], created_at: "2026-08-01" }],
      { id: "latest", summary: "now", themes: [], created_at: null },
      [{ id: "e1", summary: "echo", themes: [], created_at: "2026-03-04" }],
    );
    expect(prompt).toContain("[part 1] The Critic");
    expect(prompt).toContain("[entry 1] Summary: now");
    expect(prompt).toContain("[entry 2] (2026-08-01) recent");
    expect(prompt).toContain("[entry 3] (2026-03-04) echo");
  });
});

describe("tokenizeEntryRefs (GOO-455)", () => {
  const entries = [{ id: "aaaa" }, { id: "bbbb" }, { id: "cccc" }];

  // GOO-1010: the parentheses stay around the token, so the app's label reads "(Morning walk)"
  // at the end of the clause instead of landing mid-sentence unpunctuated.
  it("rewrites resolvable inline citations to id tokens, keeping the parentheses", () => {
    expect(tokenizeEntryRefs("felt close (entry 1), then crashed (entry 3).", entries)).toBe(
      "felt close ([entry:aaaa]), then crashed ([entry:cccc]).",
    );
  });

  it("is case-insensitive", () => {
    expect(tokenizeEntryRefs("(Entry 2)", entries)).toBe("([entry:bbbb])");
  });

  it("leaves out-of-range and zero ordinals as written — degraded prose beats a wrong link", () => {
    expect(tokenizeEntryRefs("(entry 9) and (entry 0)", entries)).toBe("(entry 9) and (entry 0)");
  });

  it("passes text without citations through untouched", () => {
    expect(tokenizeEntryRefs("no refs here.", entries)).toBe("no refs here.");
  });

  // Found live on 2026-08-17: four detail bodies opened "In entry 11, you described…" —
  // the model cited by prompt ordinal in PROSE, without the parentheses the system prompt
  // asks for, and the parenthesized-only regex let the raw ordinal reach the client. The
  // client renders an unresolved ordinal as meaningless text ("entry 11" is not a number
  // the user has ever seen), so prose-form citations must tokenize too. A prose citation is a
  // noun in the sentence, so its token stays bare.
  it("rewrites prose-form citations — the live leak shape", () => {
    expect(tokenizeEntryRefs("In entry 2, you compared conflict styles.", entries)).toBe(
      "In [entry:bbbb], you compared conflict styles.",
    );
    expect(tokenizeEntryRefs("Entry 1 and entry 3 both show it.", entries)).toBe(
      "[entry:aaaa] and [entry:cccc] both show it.",
    );
    expect(tokenizeEntryRefs("in entry #2 you noticed", entries)).toBe(
      "in [entry:bbbb] you noticed",
    );
  });

  it("leaves prose-form out-of-range ordinals as written", () => {
    expect(tokenizeEntryRefs("In entry 12, you said…", entries)).toBe("In entry 12, you said…");
  });

  it("does not touch its own output tokens or non-ordinal uses", () => {
    expect(tokenizeEntryRefs("[entry:aaaa] stays; the entry itself was short.", entries)).toBe(
      "[entry:aaaa] stays; the entry itself was short.",
    );
    expect(tokenizeEntryRefs("([entry:aaaa]) stays.", entries)).toBe("([entry:aaaa]) stays.");
    // "entry" followed by a year-like number in ordinary prose is still an ordinal by this
    // rule — acceptable: insight prose has no other legitimate "entry <digits>" reading.
  });

  it("keeps a group in one parenthesis, tokenizing each part", () => {
    expect(tokenizeEntryRefs("it came back (entry 1; entry 3).", entries)).toBe(
      "it came back ([entry:aaaa]; [entry:cccc]).",
    );
    expect(tokenizeEntryRefs("it came back (entry 1, entry 3).", entries)).toBe(
      "it came back ([entry:aaaa]; [entry:cccc]).",
    );
  });

  it("keeps an out-of-range part of a group as written and dedupes repeated parts", () => {
    expect(tokenizeEntryRefs("again (entry 2; entry 9; entry 2).", entries)).toBe(
      "again ([entry:bbbb]; entry 9).",
    );
  });

  // GOO-1010: since GOO-1005 the model cites "(2026-10-08)" dates. The safety net resolves a date
  // only to the insight's own verified evidence, and only when exactly one entry is on that day.
  describe("date citations (GOO-1010)", () => {
    const cited = [
      { id: "aaaa", day: "2026-10-01" },
      { id: "bbbb", day: "2026-10-08" },
      { id: "cccc", day: "2026-10-08" },
      { id: "dddd", day: "2026-10-03" },
    ];

    it("resolves a date that exactly one cited entry falls on", () => {
      expect(tokenizeEntryRefs("you rested (2026-10-01).", entries, cited)).toBe("you rested ([entry:aaaa]).");
      expect(tokenizeEntryRefs("you rested (2026-10-03).", entries, cited)).toBe("you rested ([entry:dddd]).");
    });

    it("drops an ambiguous date cleanly", () => {
      expect(tokenizeEntryRefs("you rested (2026-10-08). Then more.", entries, cited)).toBe(
        "you rested. Then more.",
      );
    });

    it("drops a date no cited entry falls on cleanly", () => {
      expect(tokenizeEntryRefs("you rested (2026-09-30), and then you slept.", entries, cited)).toBe(
        "you rested, and then you slept.",
      );
      expect(tokenizeEntryRefs("you rested (2026-09-30) and slept.", entries, cited)).toBe("you rested and slept.");
      expect(tokenizeEntryRefs("(2026-09-30) You rested.", entries, cited)).toBe("You rested.");
      expect(tokenizeEntryRefs("One.\n(2026-09-30) Two.", entries, cited)).toBe("One.\nTwo.");
    });

    it("drops every date when the insight has no dated evidence", () => {
      expect(tokenizeEntryRefs("you rested (2026-10-01).", entries)).toBe("you rested.");
    });

    it("tokenizes mixed groups part by part, dropping unresolved dates", () => {
      expect(tokenizeEntryRefs("it recurred (2026-10-01; 2026-10-03).", entries, cited)).toBe(
        "it recurred ([entry:aaaa]; [entry:dddd]).",
      );
      expect(tokenizeEntryRefs("it recurred (entry 3; 2026-10-08; 2026-10-01).", entries, cited)).toBe(
        "it recurred ([entry:cccc]; [entry:aaaa]).",
      );
      // A date that resolves to an entry the group already cites adds nothing.
      expect(tokenizeEntryRefs("it recurred (entry 1; 2026-10-01).", entries, cited)).toBe(
        "it recurred ([entry:aaaa]).",
      );
      expect(tokenizeEntryRefs("it recurred (2026-10-08; 2026-09-30).", entries, cited)).toBe("it recurred.");
      expect(tokenizeEntryRefs("it recurred (entry 9; 2026-09-30).", entries, cited)).toBe("it recurred (entry 9).");
    });

    it("leaves dates outside a citation parenthesis alone", () => {
      expect(tokenizeEntryRefs("On 2026-10-08 you rested (at home).", entries, cited)).toBe(
        "On 2026-10-08 you rested (at home).",
      );
    });
  });
});

// GOO-1005 ------------------------------------------------------------------------------------

describe("SYSTEM — inline citations are entry ordinals only (GOO-1010)", () => {
  it("asks for (entry N) at the end of the clause it supports", () => {
    expect(SYSTEM).toContain("cite it inline ONLY as (entry N)");
    expect(SYSTEM).toContain("at the end of the clause it supports and before that\nclause's punctuation");
    expect(SYSTEM).toContain("(entry 2; entry 5)");
  });

  it("forbids dates and titles as citations", () => {
    expect(SYSTEM).toContain("An inline citation is never a date and never a title");
    expect(SYSTEM).toContain("never in parentheses");
    expect(SYSTEM).not.toContain("Refer to an entry by its date");
  });
});

describe("SYSTEM — insights are cross-entry patterns (GOO-1005)", () => {
  it("asks for 0-4 insights, each a pattern across entries", () => {
    expect(SYSTEM).toContain("0-4 insights, each a pattern across entries");
    expect(SYSTEM).not.toContain("2-4 gentle");
  });

  it("no longer permits an uncited insight", () => {
    expect(SYSTEM).not.toContain("use [], when there is no source");
    expect(SYSTEM).toContain("evidence bar stated under HISTORY");
    expect(SYSTEM).toContain("Return fewer insights, or none, rather than stretch");
  });
});

describe("buildPrompt — HISTORY (GOO-1005)", () => {
  const latest = { id: "e1", summary: "Latest", themes: [], created_at: "2026-09-20T08:00:00Z" };

  it("states the take count, the date range and the bar for that count", () => {
    const prompt = buildPrompt(null, [], [], latest, [], null, undefined, { takeCount: 101, firstDay: "2026-01-02", lastDay: "2026-09-20" });
    expect(prompt).toContain("HISTORY:\n- 101 journal entries, written 2026-01-02 to 2026-09-20.");
    expect(prompt).toContain(
      "cite at least 6 entries, from at least 3 different days, spanning at least 7 days from the oldest cited entry to the newest, with no more than half from any one day",
    );
    expect(prompt.indexOf("HISTORY:")).toBeLessThan(prompt.indexOf("RECENT ENTRIES:"));
  });

  it("says entry, singular, and omits the range when there are no days", () => {
    expect(buildPrompt(null, [], [], latest, [], null, undefined, { takeCount: 1, firstDay: null, lastDay: null })).toContain(
      "- 1 journal entry.\n",
    );
  });

  it("omits the section without a history", () => {
    expect(buildPrompt(null, [], [], latest)).not.toContain("HISTORY:");
  });
});

describe("shapeInsightPool (GOO-1005)", () => {
  const row = (id: string) => ({ id });
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
  const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => row(`${prefix}${i + 1}`));

  it("takes the newest six, then up to ten per-day entries, then echoes, within 24 with LATEST", () => {
    const { recent, echoes } = shapeInsightPool("latest", many("n", 9), many("d", 14), many("s", 12));
    expect(ids(recent)).toEqual([...ids(many("n", 6)), ...ids(many("d", 10))]);
    expect(echoes).toHaveLength(INSIGHT_GATE.pool.maxPool - 1 - 16);
    expect(1 + recent.length + echoes.length).toBe(INSIGHT_GATE.pool.maxPool);
  });

  it("caps echoes at similarMax when the pool has room", () => {
    const { echoes } = shapeInsightPool("latest", many("n", 2), [], many("s", 12));
    expect(echoes).toHaveLength(INSIGHT_GATE.pool.similarMax);
  });

  it("dedupes LATEST and ids already taken, skipping a day already in the newest", () => {
    const { recent, echoes } = shapeInsightPool("latest", [row("latest"), row("a"), row("b")], [row("b"), row("c")], [row("a"), row("c"), row("z")]);
    expect(ids(recent)).toEqual(["a", "b", "c"]);
    expect(ids(echoes)).toEqual(["z"]);
  });

  it("echoRoom never goes negative", () => {
    expect(echoRoom(0)).toBe(INSIGHT_GATE.pool.similarMax);
    expect(echoRoom(16)).toBe(7);
    expect(echoRoom(40)).toBe(0);
  });
});

describe("gateInsights (GOO-1005)", () => {
  const pool = ["a", "b", "c", "d", "e"].map((id) => ({ id, summary: null, themes: null, created_at: null }));
  const days = new Map([
    ["a", "2026-09-01"],
    ["b", "2026-09-04"],
    ["c", "2026-09-08"],
    ["d", "2026-09-08"],
  ]);
  const insight = (title: string, sourceEntries: number[]): GeneratedInsight => ({
    type: "pattern",
    title,
    body: "b",
    detailBody: null,
    priority: 3,
    sourceEntries,
    sourceParts: [],
  });

  it("keeps passing insights with their verified evidence ids and drops the rest by position", () => {
    const outcome = gateInsights([insight("one", [1]), insight("spread", [1, 2, 3])], pool, days, gateThresholds(10));
    expect(outcome.kept.map((k) => [k.title, k.evidenceIds])).toEqual([["spread", ["a", "b", "c"]]]);
    expect(outcome.dropped).toEqual([{ index: 1, reasons: ["too_few_entries", "too_few_days", "span_too_short", "burst_dominated"] }]);
  });

  it("does not count a cited entry the database did not verify", () => {
    // "e" is in the prompt pool but not a verified take (an import, say).
    const outcome = gateInsights([insight("padded", [1, 2, 5])], pool, days, gateThresholds(10));
    expect(outcome.kept).toEqual([]);
    expect(outcome.dropped[0]!.reasons).toContain("too_few_entries");
  });

  it("keeps at most maxInsights, dropping the excess as over_limit", () => {
    const five = Array.from({ length: 5 }, (_, i) => insight(`p${i}`, [1, 2, 3]));
    const outcome = gateInsights(five, pool, days, gateThresholds(10));
    expect(outcome.kept).toHaveLength(INSIGHT_GATE.maxInsights);
    expect(outcome.dropped).toEqual([{ index: 5, reasons: ["over_limit"] }]);
  });

  it("logs counts and positions only", () => {
    const outcome = gateInsights([insight("Private title", [1]), insight("spread", [1, 2, 3])], pool, days, gateThresholds(10));
    const line = gateLogLine(outcome, 10, gateThresholds(10));
    expect(JSON.parse(line)).toEqual({
      event: "insight_gate",
      takeCount: 10,
      minEntries: 3,
      proposed: 2,
      kept: 1,
      reasonCounts: { too_few_entries: 1, too_few_days: 1, span_too_short: 1, burst_dominated: 1 },
      dropped: [{ index: 1, reasons: ["too_few_entries", "too_few_days", "span_too_short", "burst_dominated"] }],
    });
    expect(line).not.toContain("Private title");
    expect(line).not.toContain("spread");
  });
});


describe("parseMemoryReply (GOO-1005 telemetry)", () => {
  it("reports each kept insight's 1-based position in the raw reply and the raw count", () => {
    const r = parseMemoryReply(
      '{"summary":"S","insights":[null,{"title":"","body":"b"},{"title":"t","body":"b"},"x",{"title":"u","body":"c"}]}',
    );
    expect(r.memory.insights.map((i) => i.title)).toEqual(["t", "u"]);
    expect(r.replyIndices).toEqual([3, 5]);
    expect(r.proposed).toBe(5);
  });

  it("reports zero proposals for a reply without an insights array, or not JSON", () => {
    expect(parseMemoryReply('{"summary":"S"}')).toMatchObject({ replyIndices: [], proposed: 0 });
    expect(parseMemoryReply('{"summary":"S","insights":"nope"}')).toMatchObject({ replyIndices: [], proposed: 0 });
    expect(parseMemoryReply("not json")).toMatchObject({ replyIndices: [], proposed: 0 });
  });

  it("parseMemory is its memory", () => {
    const raw = '{"summary":"S","insights":[null,{"title":"t","body":"b"}]}';
    expect(parseMemory(raw)).toEqual(parseMemoryReply(raw).memory);
  });
});

describe("gateInsights with raw reply positions (GOO-1005 telemetry)", () => {
  const pool = ["a", "b", "c"].map((id) => ({ id, summary: null, themes: null, created_at: null }));
  const days = new Map([
    ["a", "2026-09-01"],
    ["b", "2026-09-04"],
    ["c", "2026-09-08"],
  ]);
  const insight = (title: string, sourceEntries: number[]): GeneratedInsight => ({
    type: "pattern",
    title,
    body: "b",
    detailBody: null,
    priority: 3,
    sourceEntries,
    sourceParts: [],
  });

  it("numbers drops by raw position and adds the filtered positions as malformed, in order", () => {
    const outcome = gateInsights([insight("one", [1]), insight("spread", [1, 2, 3])], pool, days, gateThresholds(10), {
      indices: [2, 4],
      proposed: 4,
    });
    expect(outcome.kept.map((k) => k.title)).toEqual(["spread"]);
    expect(outcome.dropped).toEqual([
      { index: 1, reasons: ["malformed"] },
      { index: 2, reasons: ["too_few_entries", "too_few_days", "span_too_short", "burst_dominated"] },
      { index: 3, reasons: ["malformed"] },
    ]);
    const line = JSON.parse(gateLogLine(outcome, 10, gateThresholds(10)));
    expect(line).toMatchObject({ proposed: 4, kept: 1 });
    expect(line.reasonCounts.malformed).toBe(2);
  });

  it("logs zeros for an empty reply", () => {
    const outcome = gateInsights([], pool, days, gateThresholds(10), { indices: [], proposed: 0 });
    expect(JSON.parse(gateLogLine(outcome, 10, gateThresholds(10)))).toEqual({
      event: "insight_gate",
      takeCount: 10,
      minEntries: 3,
      proposed: 0,
      kept: 0,
      reasonCounts: {},
      dropped: [],
    });
  });
});
