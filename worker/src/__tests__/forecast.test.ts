import { describe, it, expect } from "vitest";
import { FORECAST_SYSTEM, moodHistoryLine, parseForecast } from "../stages/forecast.ts";

describe("parseForecast", () => {
  it("parses a full payload", () => {
    const r = parseForecast(
      '{"moodTrajectory":"improving","predictedMood":0.4,"riskFactors":["isolation"],"protectiveFactors":["friends","exercise"],"confidence":0.8}',
    );
    expect(r.moodTrajectory).toBe("improving");
    expect(r.predictedMood).toBe(0.4);
    expect(r.riskFactors).toEqual(["isolation"]);
    expect(r.protectiveFactors).toEqual(["friends", "exercise"]);
    expect(r.confidence).toBe(0.8);
  });

  it("normalizes trajectory case and allows empty factor arrays", () => {
    const r = parseForecast(
      '{"moodTrajectory":"DECLINING","predictedMood":-0.2,"riskFactors":[],"protectiveFactors":[],"confidence":0.5}',
    );
    expect(r.moodTrajectory).toBe("declining");
    expect(r.riskFactors).toEqual([]);
    expect(r.protectiveFactors).toEqual([]);
  });

  it("falls back to 'stable' for an invalid trajectory", () => {
    const r = parseForecast('{"moodTrajectory":"sideways"}');
    expect(r.moodTrajectory).toBe("stable");
  });

  it("clamps predictedMood into [-1, 1] and confidence into [0, 1]", () => {
    const r = parseForecast('{"predictedMood":5,"confidence":2}');
    expect(r.predictedMood).toBe(1);
    expect(r.confidence).toBe(1);
    const r2 = parseForecast('{"predictedMood":-9,"confidence":-3}');
    expect(r2.predictedMood).toBe(-1);
    expect(r2.confidence).toBe(0);
  });

  it("defaults missing / non-numeric fields", () => {
    const r = parseForecast("{}");
    expect(r.moodTrajectory).toBe("stable");
    expect(r.predictedMood).toBe(0);
    expect(r.confidence).toBe(0);
    expect(r.riskFactors).toEqual([]);
    expect(r.protectiveFactors).toEqual([]);
  });

  it("coerces non-array factors to [] and drops blank entries", () => {
    const r = parseForecast(
      '{"riskFactors":"nope","protectiveFactors":["ok",""," "]}',
    );
    expect(r.riskFactors).toEqual([]);
    expect(r.protectiveFactors).toEqual(["ok"]);
  });
});

// GOO-930: the history tells the model what the score means, on the scale analyze now defines.
describe("moodHistoryLine", () => {
  it("shows the score out of 10 and N/A when there is none", () => {
    const at = new Date("2026-10-02T14:00:00Z");
    expect(moodHistoryLine({ mood_primary: "content", mood_score: 8, themes: ["rest"], created_at: at }))
      .toBe("2026-10-02: content (score: 8/10) — themes: rest");
    expect(moodHistoryLine({ mood_primary: null, mood_score: null, themes: null, created_at: at }))
      .toBe("2026-10-02: unknown (score: N/A) — themes: none");
  });

  it("is explained in the system prompt as 1 very low to 10 very good", () => {
    expect(FORECAST_SYSTEM).toContain("1 (very low mood) to 10 (very good mood)");
  });
});
