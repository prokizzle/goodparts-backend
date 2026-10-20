import { describe, expect, it } from "vitest";
import { citedEntryIds } from "../stages/insight-carry-forward.ts";

/**
 * GOO-1146 B3: a sealed-only insight keeps the entries its prose cites as uuids. Only a token that
 * is a uuid counts: anything else would fail the uuid[] cast and roll the whole synthesis back.
 */
describe("citedEntryIds", () => {
  const A = "c1146e00-0000-4000-8000-000000000001";
  const B = "c1146e00-0000-4000-8000-000000000002";

  it("takes each cited entry once, from the body and the detail", () => {
    expect(citedEntryIds({ body: `Seen [entry:${A}] and [entry:${A}].`, detailBody: `Then [entry:${B}].` })).toEqual([A, B]);
    expect(citedEntryIds({ body: "Nothing cited.", detailBody: null })).toEqual([]);
  });

  it("skips a token that is not a uuid", () => {
    const hyphens = "-".repeat(36);
    const misgrouped = "c1146e000000-4000-8000-0000-00000001";
    const hyphenHead = "c1146e0--0000-4000-8000-000000000001";
    const hyphenTail = "c1146e00-0000-4000-8000-00000000000-";
    expect(
      citedEntryIds({
        body: `[entry:${hyphens}] [entry:${misgrouped}] [entry:${hyphenHead}] [entry:${hyphenTail}] [entry:${A}]`,
        detailBody: null,
      }),
    ).toEqual([A]);
  });

  it("reads an upper-case uuid as the lower-case id it is", () => {
    expect(citedEntryIds({ body: `[entry:${A.toUpperCase()}]`, detailBody: null })).toEqual([A]);
  });
});
