export const CONTEXT_OUTPUT_HARD_LIMIT = 64_000;
export const UNKNOWN_CONTEXT_FALLBACK = 6_000;
/** Characters are a conservative soft allowance, not a claim of tokenizer precision. */
export function contextSoftBudget(contextWindow?: number): number {
  if (!Number.isSafeInteger(contextWindow) || contextWindow! <= 0) return UNKNOWN_CONTEXT_FALLBACK;
  return Math.max(1, Math.min(CONTEXT_OUTPUT_HARD_LIMIT, Math.floor(contextWindow! * 0.04)));
}
