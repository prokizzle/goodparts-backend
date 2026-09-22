/**
 * Conservative depth classification for completed entries (GOO-708).
 *
 * This is a routing verdict, not a clinical judgment. Crisis meaning belongs to the
 * existing crisis-safety posture; callers pass that signal in rather than growing a
 * second crisis lexicon here. Missing or malformed evidence falls back to self-led,
 * the gentlest reflection mode.
 */

export const DEPTH_VERDICTS = ['self_led', 'blended', 'exile_forward', 'crisis'] as const;
export type DepthVerdict = (typeof DEPTH_VERDICTS)[number];

export type DepthConsent = 'granted' | 'not_yet' | 'revoked';

const DEPTH_REFLECTION_INSTRUCTIONS: Record<DepthVerdict, string> = {
  self_led:
    'Use a self-led reflection: support curiosity, clarity, and the user’s own pacing without inviting contact with painful material.',
  blended:
    'Use an unblending reflection: gently name the part and create space around it before exploring what it may need. Do not intensify the material.',
  exile_forward:
    'Use an exile-forward reflection: appreciate the protectors present and offer, never force, a possible next step. Do not push the user into exile contact in this same entry.',
  crisis:
    'Use the existing crisis-safe posture: stay supportive and grounding, follow the crisis detector’s safety guidance, and do not invite deeper exploration.',
};

export interface DepthGatePart {
  readonly roleCategory?: string | null;
  readonly stance?: string | null;
  readonly consent?: DepthConsent | null;
}

export interface DepthGateInput {
  /** Completed entry text only; never pass a live or partial transcript. */
  readonly text: string;
  readonly parts: readonly DepthGatePart[];
  /** Result from the existing crisis-safety detector (GOO-649). */
  readonly crisisDetected?: boolean;
  /** Only explicit consent permits an exile-forward reflection. */
  readonly priorConsent?: DepthConsent;
}

const EXILE_FORWARD_PATTERNS = [
  /\bgo(?:ing)? deeper\b/,
  /\bdeeper into (?:the )?(?:hurt|pain|shame|fear|grief|wound)\b/,
  /\b(?:sit|stay|feel|move) with (?:the )?(?:hurt|pain|shame|fear|grief|wound)\b/,
];
const NEGATED_EXILE_FORWARD_PATTERN =
  /\b(?:not|never|don't|do not|won't|will not|can't|cannot)\b(?:\s+\w+){0,3}\s+(?:go(?:ing)? deeper|deeper into|(?:sit|stay|feel|move) with)\b/;

function normalized(text: string): string {
  return typeof text === 'string' ? text.trim().toLowerCase() : '';
}

function hasExileForwardSignal(text: string): boolean {
  return !NEGATED_EXILE_FORWARD_PATTERN.test(text) && EXILE_FORWARD_PATTERNS.some((pattern) => pattern.test(text));
}

function hasBlendedPart(parts: readonly DepthGatePart[]): boolean {
  return parts.some((part) => {
    if (!part || typeof part !== 'object') return false;
    const stance = normalized(part.stance ?? '');
    return stance === 'blended' || stance === 'critical';
  });
}

function hasGrantedConsent(parts: readonly DepthGatePart[]): boolean {
  return parts.some((part) => part && typeof part === 'object' && part.consent === 'granted');
}

/** Prompt-only mode selection; unknown runtime values fail closed to self-led. */
export function depthReflectionInstruction(verdict: unknown): string {
  if (typeof verdict === 'string' && Object.hasOwn(DEPTH_REFLECTION_INSTRUCTIONS, verdict)) {
    return DEPTH_REFLECTION_INSTRUCTIONS[verdict as DepthVerdict];
  }
  return DEPTH_REFLECTION_INSTRUCTIONS.self_led;
}

/** Classify one completed entry for the later reflection-depth gate. */
export function classifyDepth(input: DepthGateInput): DepthVerdict {
  if (!input || typeof input !== 'object') return 'self_led';
  if (input.crisisDetected === true) return 'crisis';

  const text = normalized(input.text);
  const parts = Array.isArray(input.parts) ? input.parts : [];
  if (hasBlendedPart(parts)) return 'blended';

  // Consent is fail-closed: a missing, pending, or revoked answer cannot authorize
  // the only verdict whose later template may invite contact with painful material.
  if ((input.priorConsent === 'granted' || hasGrantedConsent(parts)) && hasExileForwardSignal(text)) {
    return 'exile_forward';
  }

  return 'self_led';
}
