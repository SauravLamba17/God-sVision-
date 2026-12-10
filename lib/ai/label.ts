// The tiny provider label shown on AI output (client-safe, no imports).
// 'anthropic' → "Claude"; Gemini serving because Claude couldn't → "Gemini (fallback)".
export interface AIMetaLike { provider?: string | null; fallbackReason?: string | null }

export function aiProviderLabel(m?: AIMetaLike | null): string | null {
  const p = m?.provider?.toLowerCase() ?? ''
  if (p === 'anthropic' || p === 'claude') return 'Claude'
  if (p === 'gemini') return m?.fallbackReason ? 'Gemini (fallback)' : 'Gemini'
  return null
}
