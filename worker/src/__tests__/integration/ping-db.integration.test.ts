import { expect, it } from "vitest";
import { pingDb } from "../../db.ts";
import { describeDb } from "./harness.ts";

// /health?deep=1 reports the database through pingDb. Against a real database it must resolve;
// a mocked client could not show that the query itself is valid.
describeDb("pingDb", () => {
  it("resolves against a reachable database", async () => {
    await expect(pingDb()).resolves.toBeUndefined();
  });
});
