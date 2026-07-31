/** Shared state threaded through the pipeline stages for one entry. */
export interface StageContext {
  entryId: string;
  userId: string;
  transcript: string;
  cleanedTranscript: string | null;
  analysis?: AnalysisResult;
  /**
   * This entry's embedding, set by `embedStage` for the stages that run after it.
   * Absent when embedding failed or the transcript was empty — every consumer must
   * treat that as "no similarity available" and fall back, never as an error.
   */
  embedding?: number[];
}

export interface Stage {
  /** Value written to pipeline_jobs.stage while this stage runs. */
  name: string;
  run(ctx: StageContext): Promise<void>;
}

export interface DetectedPart {
  name: string;
  roleCategory: "PROTECTOR" | "EXILE" | "FIREFIGHTER" | "MANAGER" | "UNKNOWN";
  description?: string;
  quote?: string;
  sentiment?: number;
}

export interface AnalysisResult {
  title: string | null;
  mood: { primary: string; score: number };
  themes: string[];
  summary: string;
  parts: DetectedPart[];
}

const VALID_ROLES = new Set(["PROTECTOR", "EXILE", "FIREFIGHTER", "MANAGER", "UNKNOWN"]);

export function coerceRole(value: unknown): DetectedPart["roleCategory"] {
  const v = String(value ?? "").toUpperCase();
  return (VALID_ROLES.has(v) ? v : "UNKNOWN") as DetectedPart["roleCategory"];
}
