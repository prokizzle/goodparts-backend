import { withPartsRoster } from "./parts-roster.ts";
import { config } from "../config.ts";
import { SECOND_PERSON } from "./voice.ts";
import { chat, extractJsonObject } from "../llm.ts";
import { sql } from "../db.ts";
import { openRows } from "../sealing/open-rows.ts";
import type { OpenerDeps } from "../sealing/opener.ts";
import { stageWriteFence } from "./entry-alive-fence.ts";
import type { Stage, StageContext } from "./types.ts";
import type { NameKeys } from "../sealing/name-keys.ts";
import { planProseWrite, sealedOnlyColumns } from "../sealing/sealed-only.ts";
import { withTaintScope } from "../sealing/taint.ts";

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

/** The sealed columns the mood history reads (decision 031 step 9b, GOO-1120). */
const MOOD_FIELDS = {
  mood_primary: { table: "entries", column: "mood_primary" },
  mood_score: { table: "entries", column: "mood_score" },
  themes: { table: "entries", column: "themes" },
} as const;

/**
 * GOO-620: the mood history is the user's recent TAKES. An import's created_at is the day it was
 * admitted, so fifty imported entries would read as this week's mood (017:28-30). GOO-1120: each
 * content column with its sealed copy, opened.
 *
 * GOO-1131: mood_score comes back as a JSON number when opened and as postgres.js' numeric string
 * from the plaintext ("7.0"), so both are normalized to a number: one entry renders the same
 * whichever copy it was read from.
 */
export async function loadMoodHistory(userId: string, openerDeps: OpenerDeps = {}): Promise<MoodHistoryRow[]> {
  const rows = await sql<(MoodHistoryRow & Record<`${keyof typeof MOOD_FIELDS}_enc`, Uint8Array | null>)[]>`
    select mood_primary, mood_primary_enc, mood_score, mood_score_enc, themes, themes_enc, created_at
    from public.entries
    where user_id = ${userId} and status = 'enriched' and source = 'take'
      -- GOO-1040: never an entry being deleted.
      and deleting_at is null
    order by created_at desc
    limit 20
  `;
  const { rows: opened } = await openRows(userId, rows, MOOD_FIELDS, openerDeps);
  return opened.map((r) => ({ ...r, mood_score: moodScoreOf(r.mood_score) }));
}

/** A stored score as a number, whether opened (a number) or plaintext (a numeric string). */
export function moodScoreOf(value: unknown): number | null {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export const forecastStage: Stage = {
  name: "forecasting",
  // Its own taint scope inside the run's (GOO-1146).
  run: (ctx) => withTaintScope(() => runForecast(ctx)),
};

async function runForecast(ctx: StageContext): Promise<void> {
  const rows = await loadMoodHistory(ctx.userId);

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
  // The model's forecast is sealed-only when its prompt could have shown what the plaintext does
  // not hold (GOO-1146), and not written when those keys cannot be had.
  const plan = await planProseWrite(ctx.userId, "forecast");
  if (plan.mode === "withhold") return;

  // GOO-835: under the account lock, and only while the entry this run was started for still
  // exists — a per-app delete during the model call keeps the account, so no FK stops it.
  try {
    await sql.begin(async (tx) => {
      if (!(await stageWriteFence(tx, ctx))) return;
      if (plan.mode === "sealed") {
        await writeSealedForecast(tx, ctx.userId, forecast, rows.length, plan.keys);
        return;
      }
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
  } finally {
    if (plan.mode === "sealed") plan.release();
  }
}

/**
 * The forecast with its model fields sealed-only (GOO-1146): the plaintext null, each `_enc`
 * sealed, under the row's own key version only (rule C). Confidence and the entry count are not
 * sealed columns and are written as they are.
 */
async function writeSealedForecast(
  tx: any,
  owner: string,
  forecast: ReturnType<typeof parseForecast>,
  basedOn: number,
  keys: NameKeys,
): Promise<void> {
  const set = sealedOnlyColumns(keys, "forecasts", {
    mood_trajectory: forecast.moodTrajectory,
    predicted_mood: forecast.predictedMood,
    risk_factors: forecast.riskFactors,
    protective_factors: forecast.protectiveFactors,
  });
  await tx`
    insert into public.forecasts
      (user_id, mood_trajectory, predicted_mood, risk_factors, protective_factors,
       mood_trajectory_enc, predicted_mood_enc, risk_factors_enc, protective_factors_enc, key_version,
       confidence, based_on_entries, updated_at)
    values (
      ${owner}, null, null, null, null,
      ${set.mood_trajectory_enc as Buffer | null}::bytea, ${set.predicted_mood_enc as Buffer | null}::bytea,
      ${set.risk_factors_enc as Buffer | null}::bytea, ${set.protective_factors_enc as Buffer | null}::bytea,
      ${set.key_version as number}::int, ${forecast.confidence}, ${basedOn}, now()
    )
    on conflict (user_id) do update
      set mood_trajectory        = null,
          predicted_mood         = null,
          risk_factors           = null,
          protective_factors     = null,
          mood_trajectory_enc    = excluded.mood_trajectory_enc,
          predicted_mood_enc     = excluded.predicted_mood_enc,
          risk_factors_enc       = excluded.risk_factors_enc,
          protective_factors_enc = excluded.protective_factors_enc,
          key_version            = coalesce(public.forecasts.key_version, excluded.key_version),
          confidence             = excluded.confidence,
          based_on_entries       = excluded.based_on_entries,
          updated_at             = now()
      where public.forecasts.key_version is null or public.forecasts.key_version = excluded.key_version
  `;
}
