import { describe, expect, it } from "vitest";
import {
  isSchemaShapedError,
  isUserGoneFkError,
  SCHEMA_ERROR_CODES,
  stageFailureLevel,
  stageFailureMessage,
  stageFailureTags,
} from "../stage-health.ts";

/** postgres.js sets `code` on every server error; nothing else about it is stable. */
function pgError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

describe("isSchemaShapedError", () => {
  it("recognises the error that caused the outage", () => {
    // GOO-343/344: PR #72 shipped worker code selecting parts.embedding while its
    // migration sat unapplied, and every entry's post-enrichment died on this.
    const err = pgError("42703", 'column "embedding" does not exist');
    expect(isSchemaShapedError(err)).toBe(true);
  });

  it("recognises a missing table, function, or type", () => {
    expect(isSchemaShapedError(pgError("42P01", 'relation "parts" does not exist'))).toBe(true);
    expect(isSchemaShapedError(pgError("42883", "function merge_parts(uuid, uuid) does not exist"))).toBe(true);
    expect(isSchemaShapedError(pgError("42704", 'type "vector" does not exist'))).toBe(true);
  });

  it("does not treat a syntax error as schema drift", () => {
    // 42601 is class 42 too, but it is a bug in a query someone just wrote — caught in
    // review or on the first local run, not a schema that moved under working code.
    expect(isSchemaShapedError(pgError("42601", "syntax error at or near"))).toBe(false);
  });

  it("does not treat ordinary runtime failures as schema drift", () => {
    expect(isSchemaShapedError(new Error("Unexpected token in JSON"))).toBe(false);
    expect(isSchemaShapedError(pgError("57014", "canceling statement due to statement timeout"))).toBe(false);
    expect(isSchemaShapedError(pgError("23505", "duplicate key value violates unique constraint"))).toBe(false);
  });

  it("survives a thrown non-Error without claiming drift", () => {
    // Being wrong here promotes a routine failure to fatal and spends exactly the
    // attention this reserves, so anything unrecognised is not drift.
    expect(isSchemaShapedError(null)).toBe(false);
    expect(isSchemaShapedError(undefined)).toBe(false);
    expect(isSchemaShapedError("42703")).toBe(false);
    expect(isSchemaShapedError({})).toBe(false);
    expect(isSchemaShapedError({ code: 42703 })).toBe(false);
  });

  it("keys on the SQLSTATE, not the message", () => {
    // Messages are localized and version-dependent; a message that merely says the
    // words must not trip it, and a real code must trip it whatever the message says.
    expect(isSchemaShapedError(new Error('column "embedding" does not exist'))).toBe(false);
    expect(isSchemaShapedError(pgError("42703", ""))).toBe(true);
  });
});

describe("stageFailureLevel", () => {
  it("raises a schema failure above a per-entry one", () => {
    expect(stageFailureLevel(pgError("42703", "column x does not exist"))).toBe("fatal");
    expect(stageFailureLevel(new Error("LLM returned garbage"))).toBe("error");
  });
});

describe("stageFailureTags", () => {
  it("marks schema drift so it can be alerted on and searched for", () => {
    expect(stageFailureTags(pgError("42703", "x"), "detecting_duplicates")).toEqual({
      flow: "postEnrichment",
      stage: "detecting_duplicates",
      schema_drift: "true",
    });
  });

  it("keeps the existing flow and stage tags for an ordinary failure", () => {
    // The pre-existing tags are load-bearing for anything already filtering on them.
    expect(stageFailureTags(new Error("boom"), "forecasting")).toEqual({
      flow: "postEnrichment",
      stage: "forecasting",
      schema_drift: "false",
    });
  });
});

describe("stageFailureMessage", () => {
  it("stops calling a broken stage non-fatal", () => {
    // "non-fatal" is true of the entry and false of the stage, and the old line said
    // only the first — which is how a permanent break read as a routine warning.
    const message = stageFailureMessage(pgError("42703", "x"), "detecting_duplicates");
    expect(message).toContain("detecting_duplicates");
    expect(message).toContain("every entry will fail here");
    expect(message).not.toContain("non-fatal");
  });

  it("names both mitigations, not just the migration", () => {
    // Either side of the disagreement can be moved, and which is faster depends on
    // what shipped last. Whoever reads this has just been paged and does not yet know
    // which way round it is, so pointing at only one half misdirects half the time.
    const message = stageFailureMessage(pgError("42703", "x"), "detecting_duplicates");
    expect(message).toContain("migration is applied");
    expect(message).toContain("rolled back");
  });

  it("leaves the ordinary message alone", () => {
    expect(stageFailureMessage(new Error("boom"), "forecasting")).toBe(
      "post-enrichment stage forecasting failed (non-fatal)",
    );
  });
});

describe("SCHEMA_ERROR_CODES", () => {
  it("is exported so an alert rule and a runbook can name the same set", () => {
    expect(SCHEMA_ERROR_CODES.has("42703")).toBe(true);
    expect(SCHEMA_ERROR_CODES.has("42601")).toBe(false);
  });
});

describe("isUserGoneFkError (GOO-510)", () => {
  // delete_account cascade-deletes the user while post-enrichment is mid-run; the next
  // user-keyed write then violates its FK (observed live: memory_user_id_fkey, five
  // events on 2026-08-19, all from deploy-verification probes). That is "the user is
  // gone", not a pipeline defect — but ONLY together with a userExists() check, which
  // the caller owns; this predicate is just the error's shape.
  it("matches a 23503 whose constraint is a user_id FK", () => {
    expect(
      isUserGoneFkError({ code: "23503", constraint_name: "memory_user_id_fkey", message: "x" }),
    ).toBe(true);
    expect(
      isUserGoneFkError({ code: "23503", constraint_name: "forecasts_user_id_fkey" }),
    ).toBe(true);
  });

  it("matches a 23503 that names auth.users when the constraint is absent", () => {
    expect(
      isUserGoneFkError({
        code: "23503",
        detail: 'Key (user_id)=(x) is not present in table "users".',
      }),
    ).toBe(true);
  });

  it("rejects other FK violations, other codes, and shapeless throws", () => {
    expect(isUserGoneFkError({ code: "23503", constraint_name: "entry_parts_entry_id_fkey", detail: "entry gone" })).toBe(false);
    expect(isUserGoneFkError({ code: "42703", constraint_name: "memory_user_id_fkey" })).toBe(false);
    expect(isUserGoneFkError(new Error("memory_user_id_fkey"))).toBe(false);
    expect(isUserGoneFkError(null)).toBe(false);
  });

  it("is not schema-shaped — the two classifications stay disjoint", () => {
    const err = { code: "23503", constraint_name: "memory_user_id_fkey" };
    expect(isSchemaShapedError(err)).toBe(false);
  });
});
