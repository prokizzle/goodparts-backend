import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { stageWriteFence } from "./entry-alive-fence.ts";
import type { Stage } from "./types.ts";

const VALID_TRAJECTORIES = new Set(["improving", "stable", "declining"]);

export interface ForecastResult {
  moodTrajectory: "improving" | "stable" | "declining";
  predictedMood: number;
  riskFactors: string[];
  protectiveFactors: string[];
  confidence: number;
}

interface MoodHistoryRow {
  mood_primary: string | null;
  mood_score: number | null;
  themes: string[] | null;
  created_at: Date;
}

export const FORECAST_SYSTEM = `Based on recent journaling history (most recent first), summarize emotional
patterns and direction for reflection. Each score is how the user felt overall, from 1 (very low mood) to 10 (very good mood); N/A means none was given. Do not diagnose, assess clinical risk, or make
treatment recommendations. Describe only reflective trends grounded in the entries provided.

${SECOND_PERSON}
Return ONLY JSON of this shape:
{
  "moodTrajectory": "improving" | "stable" | "declining",
  "predictedMood": -1.0 to 1.0,
  "riskFactors": ["challenging pattern or context from recent entries", ...],
  "protectiveFactors": ["supportive pattern or resource from recent entries", ...],
  "confidence": 0.0 to 1.0
}`;

/** Clamp a coerced number into [min, max], falling back when not finite. */
function clamp(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return (value as unknown[]).map((v) => String(v).trim()).filter((s) => s.length > 0);
}

export function parseForecast(raw: string): ForecastResult {
  const obj = extractJsonObject(raw) as Record<string, unknown>;

  const trajectory = String(obj.moodTrajectory ?? "").toLowerCase();
  const moodTrajectory = (VALID_TRAJECTORIES.has(trajectory)
    ? trajectory
    : "stable") as ForecastResult["moodTrajectory"];

  return {
    moodTrajectory,
    predictedMood: clamp(obj.predictedMood, -1, 1, 0),
    riskFactors: toStringArray(obj.riskFactors),
    protectiveFactors: toStringArray(obj.protectiveFactors),
    confidence: clamp(obj.confidence, 0, 1, 0),
  };
}

/** One entry in the mood history, its score on analyze's 1-10 scale (GOO-930). */
export function moodHistoryLine(r: MoodHistoryRow): string {
  const date = r.created_at instanceof Date ? r.created_at.toISOString().slice(0, 10) : "unknown";
  const mood = r.mood_primary ?? "unknown";
  const score = r.mood_score == null ? "N/A" : `${r.mood_score}/10`;
  const themes = Array.isArray(r.themes) ? r.themes : [];
  return `${date}: ${mood} (score: ${score}) — themes: ${themes.join(", ") || "none"}`;
}

export const forecastStage: Stage = {
  name: "forecasting",
  async run(ctx) {
    // GOO-620: the mood history is the user's recent TAKES. An import's created_at is the day it
    // was admitted, so fifty imported entries would read as this week's mood (017:28-30).
    const rows = await sql<MoodHistoryRow[]>`
      select mood_primary, mood_score, themes, created_at
      from public.entries
      where user_id = ${ctx.userId} and status = 'enriched' and source = 'take'
        -- GOO-1040: never an entry being deleted.
        and deleting_at is null
      order by created_at desc
      limit 20
    `;

    // Fewer than 5 enriched entries → not enough signal; skip the forecast.
    if (rows.length < 5) return;

    const moodHistory = rows.map(moodHistoryLine);

    const raw = await chat({
      model: config.models.analyze,
      system: await withPartsRoster(FORECAST_SYSTEM, ctx.userId),
      user: `MOOD HISTORY:\n${moodHistory.join("\n")}`,
      temperature: 0.3,
      maxTokens: 512,
      json: true,
    });

    const forecast = parseForecast(raw);

    // GOO-835: under the account lock, and only while the entry this run was started for still
    // exists — a per-app delete during the model call keeps the account, so no FK stops it.
    await sql.begin(async (tx) => {
      if (!(await stageWriteFence(tx, ctx))) return;
      await tx`
        insert into public.forecasts
          (user_id, mood_trajectory, predicted_mood, risk_factors, protective_factors, confidence, based_on_entries, updated_at)
        values (
          ${ctx.userId},
          ${forecast.moodTrajectory},
          ${forecast.predictedMood},
          ${forecast.riskFactors},
          ${forecast.protectiveFactors},
          ${forecast.confidence},
          ${rows.length},
          now()
        )
        on conflict (user_id) do update
          set mood_trajectory    = excluded.mood_trajectory,
              predicted_mood     = excluded.predicted_mood,
              risk_factors       = excluded.risk_factors,
              protective_factors = excluded.protective_factors,
              confidence         = excluded.confidence,
              based_on_entries   = excluded.based_on_entries,
              updated_at         = now()
      `;
    });
  },
};
