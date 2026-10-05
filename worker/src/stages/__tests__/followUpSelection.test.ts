import { describe, expect, it } from "vitest";
import {
  FOLLOW_UP_QUOTE_MAX_CHARS,
  selectFollowUp,
  transcriptQuote,
  type FollowUpSubject,
} from "../followUpSelection.ts";

const NOW = "2026-10-01T12:00:00.000Z";
const daysAgo = (days: number) => new Date(Date.parse(NOW) - days * 86_400_000).toISOString();

function subject(overrides: Partial<FollowUpSubject> = {}): FollowUpSubject {
  return {
    kind: "part",
    id: "part-1",
    name: "The Planner",
    lastFollowUpAt: null,
    retired: false,
    appearances: [
      { entryId: "entry-1", transcript: "A clear line about the meeting.", anchor: "line about the meeting", createdAt: daysAgo(30) },
      { entryId: "entry-2", transcript: "Another thing that felt hard.", anchor: "thing that felt hard", createdAt: daysAgo(15) },
      { entryId: "entry-3", transcript: "I kept thinking about the deadline.", anchor: "thinking about the deadline", createdAt: daysAgo(2) },
    ],
    ...overrides,
  };
}

describe("transcriptQuote", () => {
  it("returns the exact original casing and punctuation from the transcript", () => {
    expect(transcriptQuote("I keep replaying The Meeting! every night.", "the meeting!" )).toBe("The Meeting!");
  });

  it("rejects anchors that are not actually in the user's transcript", () => {
    expect(transcriptQuote("I felt tired after work.", "I felt unsafe after work")).toBeNull();
    expect(transcriptQuote(" ", "a meaningful line from my journal")).toBeNull();
  });

  it("fails closed when Unicode case folding changes source offsets", () => {
    expect(transcriptQuote("İçerideydim ama söylemedim.", "içerideydim")).toBeNull();
  });

  it("caps an exact quote to a word boundary", () => {
    const long = "a".repeat(FOLLOW_UP_QUOTE_MAX_CHARS + 60);
    const quote = transcriptQuote(long, long);
    expect(quote?.length).toBeLessThanOrEqual(FOLLOW_UP_QUOTE_MAX_CHARS);
    expect(long.startsWith(quote ?? "")).toBe(true);
  });
});

describe("selectFollowUp", () => {
  it("selects a recent verified quote when history is deep enough", () => {
    expect(selectFollowUp(subject(), NOW)).toEqual({
      subject: { kind: "part", id: "part-1", name: "The Planner" },
      quotedSnippet: "thing that felt hard",
      sourceEntryId: "entry-2",
    });
  });

  it("requires three distinct entries spread across two weeks", () => {
    expect(selectFollowUp(subject({ appearances: subject().appearances.slice(0, 2) }), NOW)).toBeNull();
    expect(selectFollowUp(subject({
      appearances: subject().appearances.map((a) => ({ ...a, createdAt: daysAgo(5) })),
    }), NOW)).toBeNull();
  });

  it("waits out the follow-up cooldown", () => {
    expect(selectFollowUp(subject({ lastFollowUpAt: daysAgo(5) }), NOW)).toBeNull();
    expect(selectFollowUp(subject({ lastFollowUpAt: daysAgo(14) }), NOW)).not.toBeNull();
  });

  it("permanently respects a dismissed stop-asking choice", () => {
    expect(selectFollowUp(subject({ retired: true }), NOW)).toBeNull();
  });

  it("does not reuse an entry twice to meet the appearance floor", () => {
    const repeated = subject().appearances.map((a) => ({ ...a, entryId: "same-entry" }));
    expect(selectFollowUp(subject({ appearances: repeated }), NOW)).toBeNull();
  });

  it("fails closed for invalid time or unverified source text", () => {
    expect(selectFollowUp(subject(), "not-a-date")).toBeNull();
    expect(selectFollowUp(subject({
      appearances: subject().appearances.map((a) => ({ ...a, anchor: "not in transcript" })),
    }), NOW)).toBeNull();
  });
});
