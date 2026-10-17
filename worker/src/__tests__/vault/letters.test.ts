import { describe, expect, it, vi } from "vitest";
import {
  type AddresseeLookup,
  assertLetterAddressee,
  LETTER_KINDS,
  LETTER_NAME_MAX_CHARS,
  type LetterAddresseeInput,
} from "../../vault/letters.ts";
import { VaultHttpError } from "../../vault/errors.ts";

// The pgTAP seed (backend/supabase/tests/entry_letter_addressee_test.sql:15-40), seen as the
// caller (user 1) sees it under RLS: user 2's rows are invisible. Person names are synthetic.
const PART_CARETAKER = "aa000000-0000-0000-0000-000000000001";
const PART_OTHER_USERS = "aa000000-0000-0000-0000-000000000002";
const PART_SELF = "aa000000-0000-0000-0000-000000000003";
const PART_GHOST = "aa000000-0000-0000-0000-00000000dead";
const PERSON_ZETA = "bb000000-0000-0000-0000-000000000001";
const PERSON_PET = "bb000000-0000-0000-0000-000000000002";
const PERSON_PLACE = "bb000000-0000-0000-0000-000000000003";
const PERSON_OTHER_USERS = "bb000000-0000-0000-0000-000000000004";

type Row = { readonly name: string; readonly owned: boolean; readonly kind?: string };

function seededLookup(
  parts: Record<string, Row> = {},
  persons: Record<string, Row> = {},
) {
  const allParts: Record<string, Row> = {
    [PART_CARETAKER]: { name: "The Caretaker", owned: true },
    [PART_SELF]: { name: "Self", owned: true },
    [PART_OTHER_USERS]: { name: "The Critic", owned: false },
    ...parts,
  };
  const allPersons: Record<string, Row> = {
    [PERSON_ZETA]: { name: "Person Zeta", owned: true, kind: "person" },
    [PERSON_PET]: { name: "Pet Theta", owned: true, kind: "pet" },
    [PERSON_PLACE]: { name: "The Lake House", owned: true, kind: "place" },
    [PERSON_OTHER_USERS]: { name: "Person Eta", owned: false, kind: "person" },
    ...persons,
  };
  const lookup: AddresseeLookup = {
    partName: vi.fn(async (id: string) => {
      const row = allParts[id];
      return row?.owned ? row.name : null;
    }),
    personName: vi.fn(async (id: string) => {
      const row = allPersons[id];
      return row?.owned && row.kind === "person" ? row.name : null;
    }),
  };
  return lookup;
}

function input(kind: unknown, over: Partial<Omit<LetterAddresseeInput, "kind">> = {}): LetterAddresseeInput {
  return { kind, partId: null, personId: null, name: null, ...over };
}

async function refusal(promise: Promise<unknown>): Promise<VaultHttpError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(VaultHttpError);
  return error as VaultHttpError;
}

async function expectRefused(
  args: LetterAddresseeInput,
  code: string,
  status: number,
  lookup = seededLookup(),
) {
  const error = await refusal(assertLetterAddressee(args, lookup));
  expect({ code: error.code, status: error.status }).toEqual({ code, status });
  return lookup;
}

function expectNoLookup(lookup: AddresseeLookup) {
  expect(lookup.partName).not.toHaveBeenCalled();
  expect(lookup.personName).not.toHaveBeenCalled();
}

describe("assertLetterAddressee: round trips", () => {
  // entry_letter_addressee_test.sql:102-110
  it("a to_part letter naming a roster part is admitted, with the ROSTER name as the snapshot", async () => {
    const lookup = seededLookup();
    await expect(assertLetterAddressee(input("to_part", { partId: PART_CARETAKER }), lookup)).resolves.toBe(
      "The Caretaker",
    );
    expect(lookup.partName).toHaveBeenCalledWith(PART_CARETAKER);
    expect(lookup.personName).not.toHaveBeenCalled();
  });

  // :112-119
  it("a from_part letter naming a part not on the roster yet stores the trimmed pending name", async () => {
    const lookup = seededLookup();
    await expect(assertLetterAddressee(input("from_part", { name: "  The Tidier  " }), lookup)).resolves.toBe(
      "The Tidier",
    );
    expectNoLookup(lookup);
  });

  // :121-128
  it("a to_person letter naming a roster person stores the roster name", async () => {
    const lookup = seededLookup();
    await expect(assertLetterAddressee(input("to_person", { personId: PERSON_ZETA }), lookup)).resolves.toBe(
      "Person Zeta",
    );
    expect(lookup.personName).toHaveBeenCalledWith(PERSON_ZETA);
    expect(lookup.partName).not.toHaveBeenCalled();
  });

  // :130-133, :160-163
  it("a to_person letter naming someone off the roster is admitted", async () => {
    const lookup = seededLookup();
    await expect(assertLetterAddressee(input("to_person", { name: "Person Iota" }), lookup)).resolves.toBe(
      "Person Iota",
    );
    expectNoLookup(lookup);
  });

  // :135-143, :145-148
  it.each(["to_self_past", "to_self_future"])("a %s letter stores no addressee fields", async (kind) => {
    const lookup = seededLookup();
    await expect(assertLetterAddressee(input(kind), lookup)).resolves.toBeNull();
    expectNoLookup(lookup);
  });
});

describe("assertLetterAddressee: ownership", () => {
  // :171-174, :189-192 (the audio door runs the same check)
  it("another user's part is refused", async () => {
    await expectRefused(input("to_part", { partId: PART_OTHER_USERS }), "letter_part_not_owned", 403);
  });
  // :175-178
  it("another user's person is refused", async () => {
    await expectRefused(input("to_person", { personId: PERSON_OTHER_USERS }), "letter_person_not_owned", 403);
  });
  // :179-182
  it("a part that does not exist is refused", async () => {
    await expectRefused(input("from_part", { partId: PART_GHOST }), "letter_part_not_owned", 403);
  });
  // :183-186
  it("a pet row is not a person to address", async () => {
    await expectRefused(input("to_person", { personId: PERSON_PET }), "letter_person_not_owned", 403);
  });
  // :187-188
  it("a place row is not a person to address", async () => {
    await expectRefused(input("to_person", { personId: PERSON_PLACE }), "letter_person_not_owned", 403);
  });
  // Function body (migration :160-163, :180-183): a stored name blank after btrim counts as no row.
  it("a roster row whose name is only spaces is refused as not owned", async () => {
    const lookup = seededLookup({ p: { name: "   ", owned: true } }, { q: { name: "", owned: true, kind: "person" } });
    await expectRefused(input("to_part", { partId: "p" }), "letter_part_not_owned", 403, lookup);
    await expectRefused(input("to_person", { personId: "q" }), "letter_person_not_owned", 403, lookup);
  });
  // left(btrim(stored), 120): the snapshot is trimmed and cut, never refused for length.
  it("a roster name is trimmed and cut to 120 code points", async () => {
    const long = `  ${"\u{1F600}".repeat(130)}  `;
    const lookup = seededLookup({ p: { name: long, owned: true } }, { q: { name: " Person Kappa ", owned: true, kind: "person" } });
    await expect(assertLetterAddressee(input("to_part", { partId: "p" }), lookup)).resolves.toBe(
      "\u{1F600}".repeat(LETTER_NAME_MAX_CHARS),
    );
    await expect(assertLetterAddressee(input("to_person", { personId: "q" }), lookup)).resolves.toBe("Person Kappa");
  });
});

describe("assertLetterAddressee: Self is not a part", () => {
  // :199-202
  it("a part named Myself is refused", async () => {
    const lookup = await expectRefused(input("to_part", { name: "Myself" }), "letter_self_is_not_a_part", 422);
    expectNoLookup(lookup);
  });
  // :203-206
  it("a part named Self, however punctuated, is refused", async () => {
    await expectRefused(input("from_part", { name: " Self. " }), "letter_self_is_not_a_part", 422);
    await expectRefused(input("to_part", { name: '"The Self"' }), "letter_self_is_not_a_part", 422);
  });
  // :207-210, :211-214 (audio door)
  it("a roster part NAMED Self is refused too", async () => {
    await expectRefused(input("to_part", { partId: PART_SELF }), "letter_self_is_not_a_part", 422);
    await expectRefused(input("from_part", { partId: PART_SELF }), "letter_self_is_not_a_part", 422);
  });
  // :215-218
  it("a part whose name merely contains Self is still a part", async () => {
    await expect(assertLetterAddressee(input("to_part", { name: "Self-Critic" }), seededLookup())).resolves.toBe(
      "Self-Critic",
    );
  });
  it("a to_person letter may be addressed to a name like Self: the rule is about parts", async () => {
    await expect(assertLetterAddressee(input("to_person", { name: "Myself" }), seededLookup())).resolves.toBe("Myself");
  });
});

describe("assertLetterAddressee: shapes", () => {
  // :223-226
  it("an unknown kind is refused", async () => {
    const lookup = await expectRefused(input("to_mars", { partId: PART_CARETAKER }), "letter_kind_unknown", 422);
    expectNoLookup(lookup);
  });
  // :227-230; kind is unvalidated input, so a non-string is unknown too
  it.each([null, undefined, 1, ["to_part"], "TO_PART"])("a null or non-kind %j is refused", async (kind) => {
    await expectRefused(input(kind), "letter_kind_unknown", 422);
  });
  it("the kind check comes before the name check", async () => {
    await expectRefused(input("to_mars", { name: "   " }), "letter_kind_unknown", 422);
  });
  // :231-234
  it("an id AND a name is refused", async () => {
    const lookup = await expectRefused(
      input("to_part", { partId: PART_CARETAKER, name: "Other" }),
      "letter_addressee_invalid",
      422,
    );
    expectNoLookup(lookup);
    await expectRefused(input("to_person", { personId: PERSON_ZETA, name: "Other" }), "letter_addressee_invalid", 422);
  });
  // :235-238
  it("neither an id nor a name is refused", async () => {
    await expectRefused(input("to_part"), "letter_addressee_invalid", 422);
    await expectRefused(input("to_person"), "letter_addressee_invalid", 422);
  });
  // :239-242
  it("a self letter with a name is refused", async () => {
    await expectRefused(input("to_self_future", { name: "Future me" }), "letter_addressee_invalid", 422);
  });
  it.each([{ partId: PART_CARETAKER }, { personId: PERSON_ZETA }])("a self letter with an id %j is refused", async (over) => {
    const lookup = await expectRefused(input("to_self_past", over), "letter_addressee_invalid", 422);
    expectNoLookup(lookup);
  });
  // :243-246
  it("a part letter carrying a person id is refused", async () => {
    const lookup = await expectRefused(input("to_part", { personId: PERSON_ZETA }), "letter_addressee_invalid", 422);
    expectNoLookup(lookup);
  });
  it("a person letter carrying a part id is refused", async () => {
    await expectRefused(input("to_person", { partId: PART_CARETAKER }), "letter_addressee_invalid", 422);
  });
  // :247-250
  it.each(["   ", ""])("a blank name %j is refused", async (name) => {
    await expectRefused(input("to_person", { name }), "letter_addressee_invalid", 422);
    await expectRefused(input("to_self_past", { name }), "letter_addressee_invalid", 422);
  });
  // :251-254
  it("a name longer than 120 characters is refused", async () => {
    await expectRefused(input("to_person", { name: "n".repeat(121) }), "letter_addressee_invalid", 422);
  });
  it("120 code points pass, counted as code points not UTF-16 units", async () => {
    const name = "\u{1F600}".repeat(LETTER_NAME_MAX_CHARS);
    await expect(assertLetterAddressee(input("to_person", { name: `  ${name}  ` }), seededLookup())).resolves.toBe(name);
    await expectRefused(input("to_person", { name: `${name}x` }), "letter_addressee_invalid", 422);
  });
  // btrim(text) trims only ' '. A tab or newline is kept, and counts toward the length.
  it("only spaces are trimmed, as Postgres btrim does", async () => {
    await expect(assertLetterAddressee(input("to_person", { name: "\tPerson Mu\n" }), seededLookup())).resolves.toBe(
      "\tPerson Mu\n",
    );
    await expect(assertLetterAddressee(input("to_person", { name: "\t" }), seededLookup())).resolves.toBe("\t");
  });
});

describe("assertLetterAddressee: what the entries CHECKs require of the snapshot", () => {
  // :78-81 the kind list is closed (entries_letter_kind_known, migration :83-85)
  it("the kind list matches entries_letter_kind_known", () => {
    expect(LETTER_KINDS).toEqual(["to_part", "from_part", "to_person", "to_self_past", "to_self_future"]);
  });
  // :82-95: part/person letters always snapshot a name of 1..120 trimmed code points; self letters none.
  it.each([
    input("to_part", { partId: PART_CARETAKER }),
    input("from_part", { name: "  The Tidier  " }),
    input("to_person", { personId: PERSON_ZETA }),
    input("to_person", { name: "n".repeat(120) }),
  ])("%j snapshots a name the CHECKs accept", async (args) => {
    const name = await assertLetterAddressee(args, seededLookup());
    expect(name).not.toBeNull();
    const length = [...(name ?? "").replace(/^ +| +$/g, "")].length;
    expect(length).toBeGreaterThanOrEqual(1);
    expect(length).toBeLessThanOrEqual(LETTER_NAME_MAX_CHARS);
  });
});
