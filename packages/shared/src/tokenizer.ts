/**
 * Fast, zero-dependency local token ESTIMATOR (not a real tokenizer).
 *
 * - ASCII: ~3.7 chars/token for code (more conservative than ~4 chars/token prose).
 * - Non-ASCII (CJK, emoji, accented text...): ~1 token per UTF-16 unit. Dividing these
 *   by 3.7 would undercount them several-fold and let budget guardrails pass prompts
 *   that are actually far larger.
 *
 * No offline tokenizer matches current Claude/Gemini models exactly; exact counts come
 * from the CLIs' reported usage (see `measurementKind: 'exact'` in the ledger).
 */
export const ESTIMATOR_DESCRIPTION = 'estimated: ASCII chars / 3.7 + 1 per non-ASCII char';

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) nonAscii++;
  }
  return Math.ceil((text.length - nonAscii) / 3.7 + nonAscii);
}

export function formatTokenDelta(originalText: string, condensedText: string): {
  originalTokens: number;
  condensedTokens: number;
  tokensSaved: number;
  savingsPercent: number;
} {
  const originalTokens = estimateTokens(originalText);
  const condensedTokens = estimateTokens(condensedText);
  const tokensSaved = Math.max(0, originalTokens - condensedTokens);
  const savingsPercent =
    originalTokens > 0 ? Math.round((tokensSaved / originalTokens) * 100) : 0;

  return { originalTokens, condensedTokens, tokensSaved, savingsPercent };
}
