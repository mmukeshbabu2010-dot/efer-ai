const CONTINUATIONS: Array<{ pattern: RegExp; text: string }> = [
  { pattern: /^(explain|teach me|help me understand)\b/i, text: ' step by step, using a simple example.' },
  { pattern: /^(write|draft|create)\b/i, text: ' in a clear, concise style with a practical structure.' },
  { pattern: /^(summari[sz]e)\b/i, text: ' the key points in simple language.' },
  { pattern: /^(compare|differentiate)\b/i, text: ' with a short comparison table and a clear conclusion.' },
  { pattern: /^(debug|review|check)\b/i, text: ' carefully and explain any issues with examples.' },
  { pattern: /^(plan|design)\b/i, text: ' step by step, including practical considerations.' },
];

/** Returns a local writing continuation; it never sends draft text to a provider. */
export function getLocalGhostSuggestion(value: string): string | null {
  const draft = value.trim();
  if (!draft || draft.length > 180 || /[\n\r]$/.test(value)) return null;
  if (/[.!?;:]$/.test(draft) || draft.length < 5) return null;

  const match = CONTINUATIONS.find(({ pattern }) => pattern.test(draft));
  if (!match || value.length + match.text.length > 240) return null;

  return match.text;
}
