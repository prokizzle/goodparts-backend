import { describe, expect, it } from "vitest";
import { insightNamesDeparted, nameExpiryMode, pgLower } from "../../names/expire-insights-naming.ts";
import { EXPIRE_NAMING_VECTORS } from "./expire-naming-vectors.ts";

describe("insightNamesDeparted", () => {
  it.each(EXPIRE_NAMING_VECTORS.map((v) => [v.label, v] as const))("matches Postgres: %s", (_, v) => {
    expect(insightNamesDeparted(v.name, v)).toBe(v.expected);
  });

  it("holds the corpus to every lowering class it covers", () => {
    const labels = EXPIRE_NAMING_VECTORS.map((v) => v.label).join("\n");
    for (const kind of ["final sigma", "dotted capital I", "sharp s", "combining acute", "does not assign", "sealed-only"]) {
      expect(labels).toContain(kind);
    }
  });
});

describe("pgLower", () => {
  it("lowers as ICU does, with context", () => {
    expect(pgLower("ΤΗΣ ΟΔΟΣ")).toBe("της οδος");
    expect(pgLower("İ")).toBe("i̇");
    expect(pgLower("ẞ")).toBe("ß");
  });

  it("leaves a code point Postgres does not assign as it is, and lowers around it", () => {
    expect(pgLower("A\u{10D50}B")).toBe("a\u{10D50}b");
  });
});

describe("nameExpiryMode", () => {
  it("is exact unless exactly coarse", () => {
    expect(nameExpiryMode({})).toBe("exact");
    expect(nameExpiryMode({ NAME_EXPIRY_MODE: "coarse" })).toBe("coarse");
    expect(nameExpiryMode({ NAME_EXPIRY_MODE: "Coarse" })).toBe("exact");
  });
});
