import { describe, expect, it } from 'vitest';
import { getLocalGhostSuggestion } from '../components/chat/ghostSuggestion';

describe('getLocalGhostSuggestion', () => {
  it('offers local continuations for supported prompt starters', () => {
    expect(getLocalGhostSuggestion('Explain photosynthesis')).toBe(
      ' step by step, using a simple example.',
    );
    expect(getLocalGhostSuggestion('Write a project summary')).toContain(
      'clear, concise style',
    );
  });

  it('does not suggest for empty, completed, multiline, or unsupported drafts', () => {
    expect(getLocalGhostSuggestion('')).toBeNull();
    expect(getLocalGhostSuggestion('Explain this.')).toBeNull();
    expect(getLocalGhostSuggestion('Explain this\n')).toBeNull();
    expect(getLocalGhostSuggestion('Explain photosynthesis\nwith examples')).toBeNull();
    expect(getLocalGhostSuggestion('Write notes\r\nfor today')).toBeNull();
    expect(getLocalGhostSuggestion('Hello there')).toBeNull();
  });
});
