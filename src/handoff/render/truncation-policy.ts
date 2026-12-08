/**
 * Handoff Spine — Truncation policies.
 *
 * When a token budget is set, renderers use these policies
 * to decide what to keep and what to trim.
 */

export interface TruncationResult {
  text: string;
  truncated: boolean;
  originalLength: number;
}

/**
 * Rough token estimate: ~4 chars per token for English text.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Truncate text to fit within a token budget.
 * Preserves complete lines where possible.
 */
export function truncateToTokenBudget(text: string, tokenBudget: number): TruncationResult {
  const safeBudget = Number.isFinite(tokenBudget) ? Math.max(0, tokenBudget) : 0;
  const originalLength = estimateTokens(text);
  if (originalLength <= safeBudget) {
    return { text, truncated: false, originalLength };
  }

  const charBudget = safeBudget * 4;
  const lines = text.split('\n');
  const kept: string[] = [];
  let chars = 0;

  for (const line of lines) {
    if (chars + line.length + 1 > charBudget) break;
    kept.push(line);
    chars += line.length + 1;
  }

  const result = kept.join('\n') + '\n[... truncated]';
  return { text: result, truncated: true, originalLength };
}

/**
 * Allocate token budget across blocks by priority weights.
 * Returns a Map for type-safe access.
 */
export function allocateBudget<K extends string>(
  totalBudget: number,
  weights: Record<K, number>,
): Map<K, number> {
  const entries = Object.entries(weights) as Array<[K, number]>;
  const safeBudget = Number.isFinite(totalBudget) ? Math.max(0, totalBudget) : 0;
  const totalWeight = entries.reduce((a, [, w]) => a + (Number.isFinite(w) && w > 0 ? w : 0), 0);
  const result = new Map<K, number>();

  for (const [key, weight] of entries) {
    const safeWeight = Number.isFinite(weight) && weight > 0 ? weight : 0;
    result.set(key, totalWeight > 0 ? Math.floor(safeBudget * (safeWeight / totalWeight)) : 0);
  }

  return result;
}
