import { describe, expect, it } from "vitest";
import { VaultHttpError } from "../../vault/errors.ts";
import {
  IMPORT_LIMITS,
  IMPORT_SOURCE_KINDS,
  parseImportBatch,
  parseImportEntry,
} from "../../vault/import-entry.ts";

// The pgTAP cases these mirror run against now(); a fixed clock stands in for it.
const NOW = Date.UTC(2026, 9, 8, 12, 0, 0);
const SIX = "one two three four five six";
// Code points, not literals or escapes: invisible characters do not survive editing.
const NBSP = String.fromCodePoint(0xa0);
const ZWSP = String.fromCodePoint(0x200b);
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");

function refusal(fn: () => unknown): VaultHttpError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(VaultHttpError);
    return error as VaultHttpError;
  }
  throw new Error("expected a refusal");
}

function expectRefused(fn: () => unknown, code: string, detail?: string): void {
  const error = refusal(fn);
  expect(error.code).toBe(code);
  expect(error.status).toBe(422);
  expect(error.detail).toBe(detail);
}

/** A two-entry text batch whose second entry is `second`, as dave's validation cases build them. */
const batchWithSecond = (second: unknown) => () => parseImportBatch("text", [{ text: SIX }, second], "kd", NOW);

describe("constants", () => {
  it("carries the SQL kind list and caps", () => {
    expect(IMPORT_SOURCE_KINDS).toEqual(["chatgpt", "text", "file", "journal_export"]);
    expect(IMPORT_LIMITS).toEqual({
      maxEntries: 50,
      maxEntryChars: 20_000,
      maxTotalChars: 200_000,
      minWords: 5,
      maxClientKeyChars: 200,
    });
  });
});

describe("parseImportBatch: happy paths", () => {
  // import_entries_test.sql:170-176, :194-199
  it("alice imports three entries; occurred_at keeps each stated date and leaves the undated entry null", () => {
    const parsed = parseImportBatch(
      "text",
      [
        { text: "January, the first week at the new job, and I felt small", occurred_at: "2024-01-05T10:00:00Z" },
        { text: "An undated page from an old notebook I kept for years" },
        { text: "March two years back and I worried about everything at once", occurred_at: "2023-03-01T08:00:00Z" },
      ],
      "k1",
      NOW,
    );
    expect(parsed.map((p) => p.occurredAt)).toEqual(["2024-01-05T10:00:00.000Z", null, "2023-03-01T08:00:00.000Z"]);
    expect(parsed[1]?.transcript).toBe("An undated page from an old notebook I kept for years");
  });

  // import_entries_test.sql:299-309
  it("an explicit offset is honoured, not read as UTC", () => {
    const [entry] = parseImportBatch(
      "file",
      [{ text: "a dated page written in the evening on the west coast", occurred_at: "2024-06-01T09:30:00-07:00" }],
      "kb",
      NOW,
    );
    expect(entry?.occurredAt).toBe("2024-06-01T16:30:00.000Z");
  });

  // import_entries_test.sql:318-323
  it("an import of exactly 50 entries is admitted", () => {
    const entries = Array.from({ length: 50 }, (_, g) => ({ text: `imported entry number ${g + 1} from my old journal` }));
    expect(parseImportBatch("text", entries, "ke", NOW)).toHaveLength(50);
  });

  // import_entries_test.sql:347-357
  it("ten entries of exactly 20,000 characters, 200,000 in all, are admitted and stored whole", () => {
    const text = `${"word ".repeat(3999)}words`;
    expect(text.length).toBe(20_000);
    const parsed = parseImportBatch("text", Array.from({ length: 10 }, () => ({ text })), "ki", NOW);
    expect(parsed.map((p) => p.transcript.length)).toEqual(Array(10).fill(20_000));
  });

  // import_entries_test.sql:373-378
  it("an occurred_at two minutes ahead (a fast device clock) is admitted", () => {
    const [entry] = parseImportBatch(
      "text",
      [{ text: "written just now on a phone whose clock runs fast", occurred_at: iso(NOW + 2 * 60_000) }],
      "kj",
      NOW,
    );
    expect(entry?.occurredAt).toBe(new Date(NOW + 2 * 60_000).toISOString());
  });

  // import_journal_export_test.sql:73-79, :96-101
  it("jess imports three journal entries as journal_export; each keeps its written date", () => {
    const parsed = parseImportBatch(
      "journal_export",
      [
        { text: "Day One entry: the move north and how quiet the flat felt", occurred_at: "2022-11-02T21:15:00-05:00" },
        { text: "Morning pages again, the same worry about money circling back", occurred_at: "2023-01-09T07:30:00-05:00" },
        { text: "An undated page I found in the export with no header on it" },
      ],
      "goo780-jess",
      NOW,
    );
    expect(parsed.map((p) => p.occurredAt)).toEqual(["2022-11-03T02:15:00.000Z", "2023-01-09T12:30:00.000Z", null]);
  });

  // import_entries_test.sql:505-527
  it("a conversation keeps exactly the user's own turns, trimmed, in order; no assistant, system or tool text", () => {
    const parsed = parseImportBatch(
      "chatgpt",
      [
        {
          occurred_at: "2025-02-10T21:15:00+01:00",
          turns: [
            { role: "user", text: "  I keep replaying the meeting where I froze up  " },
            { role: "assistant", text: "That sounds like a Protector part guarding an Exile. Your inner Critic may be involved." },
            { role: "system", text: "You are ChatGPT, a large language model." },
            { role: "user", text: "Maybe the part of me that froze is scared of being judged" },
            { role: "tool", text: "search results: ten articles about freezing in meetings" },
          ],
        },
        { turns: [{ role: "user", text: "Today I walked by the river and felt calm for once" }] },
      ],
      "kg",
      NOW,
    );
    expect(parsed[0]?.transcript).toBe(
      "I keep replaying the meeting where I froze up\n\nMaybe the part of me that froze is scared of being judged",
    );
    expect(parsed[0]?.occurredAt).toBe("2025-02-10T20:15:00.000Z");
    expect(parsed.some((p) => /(Protector|Critic|Exile|ChatGPT|search results)/.test(p.transcript))).toBe(false);
  });
});

describe("parseImportBatch: batch refusals", () => {
  // import_entries_test.sql:404-406
  it("a blank client key is refused", () => {
    expectRefused(() => parseImportBatch("text", [{ text: SIX }], "  ", NOW), "invalid_import_client_key");
  });

  it("the client key is btrim'd of spaces only, then capped at 200 code points (no pgTAP case)", () => {
    expectRefused(() => parseImportBatch("text", [{ text: SIX }], null, NOW), "invalid_import_client_key");
    expectRefused(() => parseImportBatch("text", [{ text: SIX }], 7, NOW), "invalid_import_client_key");
    expectRefused(() => parseImportBatch("text", [{ text: SIX }], "", NOW), "invalid_import_client_key");
    expectRefused(() => parseImportBatch("text", [{ text: SIX }], "k".repeat(201), NOW), "invalid_import_client_key");
    expect(parseImportBatch("text", [{ text: SIX }], ` ${"k".repeat(200)} `, NOW)).toHaveLength(1);
    // btrim(s) with one argument trims spaces only: a tab is a key.
    expect(parseImportBatch("text", [{ text: SIX }], "\t", NOW)).toHaveLength(1);
    // 200 astral characters are 400 UTF-16 units but 200 code points.
    expect(parseImportBatch("text", [{ text: SIX }], "😀".repeat(200), NOW)).toHaveLength(1);
  });

  it("the client key is checked before the kind, as in SQL", () => {
    expectRefused(() => parseImportBatch("pdf", [{ text: SIX }], " ", NOW), "invalid_import_client_key");
  });

  // import_entries_test.sql:401-403
  it("an unknown source kind is refused", () => {
    expectRefused(() => parseImportBatch("pdf", [{ text: SIX }], "kd", NOW), "invalid_import_kind");
    expectRefused(() => parseImportBatch(null, [{ text: SIX }], "kd", NOW), "invalid_import_kind");
    expectRefused(() => parseImportBatch("Text", [{ text: SIX }], "kd", NOW), "invalid_import_kind");
  });

  // import_journal_export_test.sql:141-144
  it("therapy_transcript is not an import class yet", () => {
    expectRefused(
      () => parseImportBatch("therapy_transcript", [{ text: "session notes from tuesday that I typed up later" }], "k", NOW),
      "invalid_import_kind",
    );
  });

  // import_entries_test.sql:395-397
  it("an empty array is refused", () => {
    expectRefused(() => parseImportBatch("text", [], "kd", NOW), "invalid_import_entries");
  });

  // import_entries_test.sql:398-400
  it("an object instead of an array is refused", () => {
    expectRefused(() => parseImportBatch("text", {}, "kd", NOW), "invalid_import_entries");
    expectRefused(() => parseImportBatch("text", null, "kd", NOW), "invalid_import_entries");
  });

  // import_entries_test.sql:389-394
  it("more than 50 entries is refused", () => {
    const entries = Array.from({ length: 51 }, (_, g) => ({ text: `entry number ${g + 1} has enough words` }));
    expectRefused(() => parseImportBatch("text", entries, "kd", NOW), "import_too_many_entries");
  });

  it("the entry count is checked before any entry is parsed", () => {
    expectRefused(() => parseImportBatch("text", Array(51).fill(null), "kd", NOW), "import_too_many_entries");
  });

  // import_entries_test.sql:454-458
  it("an import over 200,000 characters in all is refused", () => {
    const entries = Array.from({ length: 11 }, () => ({ text: "word ".repeat(3800) }));
    expectRefused(() => parseImportBatch("text", entries, "kd", NOW), "import_too_large");
  });

  it("the total counts code points of the trimmed transcripts", () => {
    // 10 x (20,000 code points of astral text) = 200,000: at the cap, admitted.
    const text = `${"😀 ".repeat(9_999)}😀😀`;
    expect([...text].length).toBe(20_000);
    expect(parseImportBatch("text", Array.from({ length: 10 }, () => ({ text: `  ${text}\n` })), "k", NOW)).toHaveLength(10);
    const over = Array.from({ length: 10 }, (_, i) => ({ text: i === 0 ? `${text.slice(0, -2)}😀😀😀` : text }));
    expectRefused(() => parseImportBatch("text", over, "k", NOW), "import_entry_too_long", "entry 0");
  });

  // import_entries_test.sql:480-493
  it("an entry-level refusal names the zero-based entry in DETAIL, for the review step", () => {
    const error = refusal(batchWithSecond({ text: "four words only here" }));
    expect(error).toEqual(expect.objectContaining({ code: "import_entry_too_short", status: 422, detail: "entry 1" }));
  });

  it("entries are parsed in order: the first bad entry names the refusal", () => {
    expectRefused(
      () => parseImportBatch("text", [{ text: SIX }, { text: "" }, { nope: 1 }], "k", NOW),
      "import_entry_empty",
      "entry 1",
    );
  });
});

describe("parseImportEntry: text shape", () => {
  // import_entries_test.sql:407-410
  it("an entry under five words is refused", () => {
    expectRefused(batchWithSecond({ text: "four words only here" }), "import_entry_too_short", "entry 1");
  });

  // import_entries_test.sql:411-415
  it("an entry over 20,000 characters is refused", () => {
    expectRefused(batchWithSecond({ text: "word ".repeat(4001) }), "import_entry_too_long", "entry 1");
  });

  it("the length cap is measured after the btrim (4,000 x 'word ' is 20,000 with its trailing space)", () => {
    expect(parseImportEntry("text", { text: "word ".repeat(4000) }, 0, NOW).transcript).toHaveLength(19_999);
  });

  // import_entries_test.sql:449-453
  it("a text entry with a key outside text and occurred_at (a misspelled occured_at) is refused", () => {
    expectRefused(batchWithSecond({ text: SIX, occured_at: "2024-01-05T10:00:00Z" }), "invalid_import_entry", "entry 1");
  });

  // import_journal_export_test.sql:135-138
  it("a journal_export entry in the chat shape is refused", () => {
    expectRefused(
      () => parseImportEntry("journal_export", { turns: [{ role: "user", text: "this is a chat not a journal page" }] }, 0, NOW),
      "invalid_import_entry",
      "entry 0",
    );
  });

  it("an entry that is not an object, or whose text is not a string, is refused (no pgTAP case)", () => {
    for (const entry of [null, [], "text", 5, true, { text: 5 }, { text: null }, {}, { occurred_at: null }]) {
      expectRefused(() => parseImportEntry("file", entry, 3, NOW), "invalid_import_entry", "entry 3");
    }
  });

  it("a __proto__ key is a key like any other, and refused", () => {
    const entry = JSON.parse(`{"text":"${SIX}","__proto__":{"x":1}}`);
    expectRefused(() => parseImportEntry("text", entry, 0, NOW), "invalid_import_entry", "entry 0");
  });

  it("text is btrim'd of space, tab, CR and LF only; blank is empty", () => {
    expect(parseImportEntry("text", { text: ` \t\r\n${SIX}\n\r\t ` }, 0, NOW).transcript).toBe(SIX);
    // A vertical tab and a no-break space are not in btrim's set, so they stay.
    expect(parseImportEntry("text", { text: `\v${SIX}${NBSP}` }, 0, NOW).transcript).toBe(`\v${SIX}${NBSP}`);
    expectRefused(() => parseImportEntry("text", { text: " \t\r\n" }, 2, NOW), "import_entry_empty", "entry 2");
  });

  it("the word count splits on Postgres [[:space:]], including NBSP (no pgTAP case)", () => {
    // Measured on PG 17, en_US.UTF-8: NBSP separates words, a zero-width space does not.
    expect(parseImportEntry("text", { text: ["a", "b", "c", "d", "e"].join(NBSP) }, 0, NOW).transcript).toBeTruthy();
    expectRefused(() => parseImportEntry("text", { text: `a${ZWSP}b c d e` }, 0, NOW), "import_entry_too_short", "entry 0");
  });
});

describe("parseImportEntry: chatgpt shape", () => {
  // import_entries_test.sql:459-463
  it("a chatgpt entry with a text key is refused, so stripping cannot be bypassed", () => {
    const second = { text: "the assistant said it all and this bypasses the stripping", turns: [] };
    expectRefused(
      () => parseImportBatch("chatgpt", [{ turns: [{ role: "user", text: SIX }] }, second], "kd", NOW),
      "invalid_import_entry",
      "entry 1",
    );
  });

  // import_entries_test.sql:464-468
  it("a chat turn without a role is refused (it could be the assistant's)", () => {
    expectRefused(
      () =>
        parseImportBatch(
          "chatgpt",
          [
            { turns: [{ role: "user", text: SIX }] },
            { turns: [{ text: "a turn that does not say whose words these are" }] },
          ],
          "kd",
          NOW,
        ),
      "invalid_import_entry",
      "entry 1",
    );
  });

  // import_entries_test.sql:469-473
  it("a conversation with only assistant turns is empty after stripping", () => {
    expectRefused(
      () =>
        parseImportEntry(
          "chatgpt",
          { turns: [{ role: "assistant", text: "your inner critic is a protector part trying to help" }] },
          1,
          NOW,
        ),
      "import_entry_empty",
      "entry 1",
    );
  });

  // import_entries_test.sql:474-478
  it("role User in the wrong case is dropped, not kept", () => {
    expectRefused(
      () => parseImportEntry("chatgpt", { turns: [{ role: "User", text: "a role in the wrong case is not the user role" }] }, 1, NOW),
      "import_entry_empty",
      "entry 1",
    );
  });

  it("an empty turns array is empty (string_agg over no rows is NULL)", () => {
    expectRefused(() => parseImportEntry("chatgpt", { turns: [] }, 0, NOW), "import_entry_empty", "entry 0");
  });

  it("blank user turns are skipped, not joined", () => {
    const entry = parseImportEntry(
      "chatgpt",
      { turns: [{ role: "user", text: " \n " }, { role: "user", text: "one two three" }, { role: "user", text: "four five" }] },
      0,
      NOW,
    );
    expect(entry.transcript).toBe("one two three\n\nfour five");
  });

  it("bad shapes are refused: turns not an array, a turn not an object, role or text not a string", () => {
    const bad = [
      {},
      { turns: {} },
      { turns: null },
      { turns: [null] },
      { turns: [[]] },
      { turns: [{ role: "user" }] },
      { turns: [{ role: 1, text: SIX }] },
      { turns: [{ role: "user", text: SIX }, { role: "assistant", text: null }] },
      { turns: [], extra: 1 },
    ];
    for (const entry of bad) {
      expectRefused(() => parseImportEntry("chatgpt", entry, 4, NOW), "invalid_import_entry", "entry 4");
    }
  });

  it("extra keys on a turn are ignored, as in SQL", () => {
    const entry = parseImportEntry("chatgpt", { turns: [{ role: "user", text: SIX, id: "t1" }] }, 0, NOW);
    expect(entry).toEqual({ transcript: SIX, occurredAt: null });
  });
});

describe("parseImportEntry: kind", () => {
  it("an unknown kind is refused with no index, after the object check", () => {
    expectRefused(() => parseImportEntry("pdf", { text: SIX }, 3, NOW), "invalid_import_kind");
    expectRefused(() => parseImportEntry("pdf", [], 3, NOW), "invalid_import_entry", "entry 3");
  });
});

describe("parseImportEntry: occurred_at", () => {
  const at = (occurred_at: unknown) => () => parseImportEntry("text", { text: SIX, occurred_at }, 1, NOW);
  const accepts = (value: string) => parseImportEntry("text", { text: SIX, occurred_at: value }, 1, NOW).occurredAt;

  // import_entries_test.sql:416-422
  it("an occurred_at in the future is refused", () => {
    expectRefused(batchWithSecond({ text: SIX, occurred_at: iso(NOW + 86_400_000) }), "invalid_import_occurred_at", "entry 1");
  });

  // import_entries_test.sql:365-372
  it("an occurred_at six minutes ahead is past the five-minute skew allowance and refused", () => {
    expectRefused(batchWithSecond({ text: SIX, occurred_at: iso(NOW + 6 * 60_000) }), "invalid_import_occurred_at", "entry 1");
  });

  it("the skew bound is exact: now + 5 minutes is admitted, one microsecond later is not", () => {
    const limit = new Date(NOW + 5 * 60_000).toISOString();
    expect(accepts(limit)).toBe(limit);
    expectRefused(at(limit.replace(".000Z", ".000001Z")), "invalid_import_occurred_at", "entry 1");
  });

  // import_entries_test.sql:423-426
  it("a relative word like yesterday is refused", () => {
    expectRefused(at("yesterday"), "invalid_import_occurred_at", "entry 1");
    for (const word of ["now", "epoch", "infinity", "today", ""]) expectRefused(at(word), "invalid_import_occurred_at", "entry 1");
  });

  // import_entries_test.sql:427-430
  it("a date before 2000 (epoch seconds read as ms) is refused", () => {
    expectRefused(at("1970-01-20T00:00:00Z"), "invalid_import_occurred_at", "entry 1");
    expectRefused(at("1999-12-31T23:59:59.999999Z"), "invalid_import_occurred_at", "entry 1");
    expectRefused(at("2000-01-01T05:00+05:01"), "invalid_import_occurred_at", "entry 1");
    expectRefused(at("0050-06-01T00:00Z"), "invalid_import_occurred_at", "entry 1");
    // Date.UTC reads years 0-99 as 1900-1999: year 99's last instant must not roll into 2000.
    expectRefused(at("0099-12-31T24:00:00Z"), "invalid_import_occurred_at", "entry 1");
    expectRefused(at("0099-12-31T23:59:60Z"), "invalid_import_occurred_at", "entry 1");
    expect(accepts("1999-12-31T24:00:00Z")).toBe("2000-01-01T00:00:00.000Z");
    expect(accepts("2000-01-01T00:00:00Z")).toBe("2000-01-01T00:00:00.000Z");
    expect(accepts("2000-01-01T05:00+05")).toBe("2000-01-01T00:00:00.000Z");
  });

  // import_entries_test.sql:431-434
  it("a numeric occurred_at is refused", () => {
    expectRefused(at(123), "invalid_import_occurred_at", "entry 1");
    for (const value of [true, {}, [], 1.5]) expectRefused(at(value), "invalid_import_occurred_at", "entry 1");
  });

  it("JSON null and an absent key both mean undated", () => {
    expect(parseImportEntry("text", { text: SIX, occurred_at: null }, 0, NOW).occurredAt).toBeNull();
    expect(parseImportEntry("text", { text: SIX }, 0, NOW).occurredAt).toBeNull();
  });

  // import_entries_test.sql:435-438
  it("a date without a time and offset is refused", () => {
    expectRefused(at("2024-01-05"), "invalid_import_occurred_at", "entry 1");
  });

  // import_entries_test.sql:439-442
  it("a timestamp without an offset is refused, not read as UTC", () => {
    expectRefused(at("2024-01-05T10:00:00"), "invalid_import_occurred_at", "entry 1");
  });

  // import_entries_test.sql:443-446
  it("an impossible calendar date is refused", () => {
    expectRefused(at("2024-02-30T00:00:00Z"), "invalid_import_occurred_at", "entry 1");
  });

  it("the pattern: T or space, optional seconds, up to six fraction digits, Z or a numeric offset", () => {
    expect(accepts("2024-01-05 10:00Z")).toBe("2024-01-05T10:00:00.000Z");
    expect(accepts("2024-01-05T10:00:00.123456+02")).toBe("2024-01-05T08:00:00.123Z");
    expect(accepts("2024-01-05T10:00:00.5+0130")).toBe("2024-01-05T08:30:00.500Z");
    for (const bad of [
      "2024-01-05t10:00Z",
      "2024-01-05T10:00z",
      "2024-01-05T10:00:00.1234567Z",
      "2024-01-05T10:00:00.Z",
      "2024-01-05T10Z",
      "2024-1-05T10:00Z",
      "2024-01-05T10:00+5",
      "2024-01-05T10:00+05:0",
      "2024-01-05T10:00 UTC",
      "2024-01-05T10:00Z\n",
      " 2024-01-05T10:00Z",
      `${String.fromCodePoint(0x662)}024-01-05T10:00Z`,
    ]) {
      expectRefused(at(bad), "invalid_import_occurred_at", "entry 1");
    }
  });

  // Measured with pg_input_is_valid on PG 17 (no pgTAP case).
  it("calendar: leap years follow the Gregorian rule; month and day 00 are refused", () => {
    expect(accepts("2024-02-29T00:00:00Z")).toBe("2024-02-29T00:00:00.000Z");
    expect(accepts("2000-02-29T00:00:00Z")).toBe("2000-02-29T00:00:00.000Z");
    for (const bad of ["2023-02-29T00:00Z", "2100-02-29T00:00Z", "2024-04-31T00:00Z", "2024-00-10T00:00Z", "2024-01-00T00:00Z", "2024-13-01T00:00Z"]) {
      expectRefused(at(bad), "invalid_import_occurred_at", "entry 1");
    }
  });

  it("clock: 24:00:00 and second 60 roll over, as Postgres does; nothing past 24:00:00 of the day", () => {
    expect(accepts("2024-01-05T24:00:00Z")).toBe("2024-01-06T00:00:00.000Z");
    expect(accepts("2024-01-05T24:00Z")).toBe("2024-01-06T00:00:00.000Z");
    expect(accepts("2024-12-31T24:00:00.000000Z")).toBe("2025-01-01T00:00:00.000Z");
    expect(accepts("2024-01-05T23:59:60Z")).toBe("2024-01-06T00:00:00.000Z");
    expect(accepts("2024-01-05T10:30:60.5Z")).toBe("2024-01-05T10:31:00.500Z");
    for (const bad of [
      "2024-01-05T24:00:01Z",
      "2024-01-05T24:01Z",
      "2024-01-05T24:00:00.5Z",
      "2024-01-05T23:59:60.000001Z",
      "2024-01-05T23:60:00Z",
      "2024-01-05T25:00:00Z",
      "2024-01-05T10:00:61Z",
    ]) {
      expectRefused(at(bad), "invalid_import_occurred_at", "entry 1");
    }
  });

  it("offset: up to ±15:59; minutes up to 59", () => {
    expect(accepts("2024-01-05T10:00+15:59")).toBe("2024-01-04T18:01:00.000Z");
    expect(accepts("2024-01-05T10:00-1559")).toBe("2024-01-06T01:59:00.000Z");
    expect(accepts("2024-01-05T10:00:00-00:00")).toBe("2024-01-05T10:00:00.000Z");
    for (const bad of ["2024-01-05T10:00+16:00", "2024-01-05T10:00-16", "2024-01-05T10:00+05:60", "2024-01-05T10:00+05:99"]) {
      expectRefused(at(bad), "invalid_import_occurred_at", "entry 1");
    }
  });

  it("microseconds are truncated to JavaScript's milliseconds", () => {
    expect(accepts("2024-01-05T10:00:00.999999Z")).toBe("2024-01-05T10:00:00.999Z");
  });
});
