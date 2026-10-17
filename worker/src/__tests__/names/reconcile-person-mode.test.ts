import { describe, expect, it } from "vitest";
import { personReconcileMode } from "../../names/reconcile-person/mode.ts";

/** PERSON_RECONCILE_MODE (GOO-1031 PR2): shadow unless exactly "apply", as CONTENT_SEALING_ENABLED reads "true". */
describe("personReconcileMode", () => {
  it("defaults to shadow, so v1 reconcile_person does every write", () => {
    expect(personReconcileMode({})).toBe("shadow");
    expect(personReconcileMode({ PERSON_RECONCILE_MODE: "shadow" })).toBe("shadow");
  });

  it("is apply only for exactly 'apply'", () => {
    expect(personReconcileMode({ PERSON_RECONCILE_MODE: "apply" })).toBe("apply");
    for (const near of ["APPLY", " apply", "apply ", "1", "true", "on", ""]) {
      expect(personReconcileMode({ PERSON_RECONCILE_MODE: near })).toBe("shadow");
    }
  });

  it("reads process.env by default", () => {
    const before = process.env.PERSON_RECONCILE_MODE;
    try {
      process.env.PERSON_RECONCILE_MODE = "apply";
      expect(personReconcileMode()).toBe("apply");
      delete process.env.PERSON_RECONCILE_MODE;
      expect(personReconcileMode()).toBe("shadow");
    } finally {
      if (before === undefined) delete process.env.PERSON_RECONCILE_MODE;
      else process.env.PERSON_RECONCILE_MODE = before;
    }
  });
});
