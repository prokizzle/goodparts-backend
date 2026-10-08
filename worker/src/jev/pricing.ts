/**
 * Jev prices (GOO-973), so every Jev call's llm_calls row carries cost_usd and GOO-957's cost
 * measure, sum(cost_usd) where stage = 'detecting_person_duplicates', counts Jev spend.
 *
 * The jev-1.13.0 slot is pinned EMPTY on purpose. Nothing in the repo states a Jev price: no
 * vendor terms, no invoice, no quote (GOO-997 has not created the account). A guessed number
 * would put a made-up figure into cost telemetry, so the client refuses to call any model whose
 * slot is null, the same rule Bedrock's boot applies to an unpriced model (llm/bedrock.ts). Fill
 * it from the vendor's signed terms under GOO-997, citing them here, before enabling the flag.
 */
import { JEV_MODEL } from "./contract.ts";

/** USD. A vendor that charges per call sets the token rates to 0, and vice versa. */
export interface JevPrice {
  usdPerCall: number;
  /** USD per 1M input tokens. */
  inputPerMillion: number;
  /** USD per 1M output tokens. */
  outputPerMillion: number;
}

export type JevPriceTable = Readonly<Record<string, JevPrice | null>>;

export const JEV_PRICES: JevPriceTable = {
  // No source yet: GOO-997 supplies the vendor's price for the pinned contract.
  [JEV_MODEL]: null,
};

export function jevCostUsd(price: JevPrice, inputTokens: number, outputTokens: number): number {
  return price.usdPerCall + (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000;
}

/**
 * The cost of one call from the token counts its response reported, or null when a rate the
 * price charges has no count to apply to. A missing count is unknown, not zero: pricing it as
 * 0 tokens would write a real-looking understated cost_usd into GOO-957's sum. A flat per-call
 * price (both token rates 0) needs no counts and is always known.
 */
export function jevCallCostUsd(price: JevPrice, inputTokens: number | null, outputTokens: number | null): number | null {
  const needsInput = price.inputPerMillion !== 0;
  const needsOutput = price.outputPerMillion !== 0;
  if ((needsInput && inputTokens === null) || (needsOutput && outputTokens === null)) return null;
  return jevCostUsd(price, inputTokens ?? 0, outputTokens ?? 0);
}
