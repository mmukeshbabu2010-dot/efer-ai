import { useEffect, useState } from 'react';
import { useSpringValue } from './useSpringValue';

interface GhostSuggestionProps {
  suggestion: string;
  accepted?: boolean;
}

export function GhostSuggestion({ suggestion, accepted = false }: GhostSuggestionProps) {
  const [hopTarget, setHopTarget] = useState(0);
  const opacity = useSpringValue(1, 300, 30, 0);
  const offset = useSpringValue(hopTarget, 520, 16, 0);
  const tabProgress = useSpringValue(accepted ? 0 : 1, 520, 24, 0);

  useEffect(() => {
    if (!accepted) return;
    setHopTarget(-5);
    const timeout = window.setTimeout(() => setHopTarget(0), 65);
    return () => window.clearTimeout(timeout);
  }, [accepted]);

  if (!suggestion) return null;

  return (
    <div
      className="flex min-w-0 items-center gap-2 px-1 pb-1 text-[11px] leading-relaxed"
      role="status"
      aria-live="polite"
      aria-label={accepted ? 'Local suggestion added to your draft' : `Local suggestion: ${suggestion}. Press Tab to accept. This stays on your device.`}
      title="Local writing suggestion. Your draft is not sent to an AI provider."
    >
      <span className="shrink-0 font-medium text-text-secondary">
        {accepted ? 'Added' : 'Local suggestion'}
      </span>
      <span
        className={`min-w-0 flex-1 truncate ${accepted ? 'text-accent' : 'text-text-secondary/70'}`}
        aria-hidden="true"
        style={{ opacity, transform: `translateY(${offset}px)` }}
      >
        {suggestion}
      </span>
      {!accepted && (
        <kbd
          className="shrink-0 rounded-[6px] border border-border bg-card-subtle px-1.5 py-0.5 font-mono text-[10px] text-text-secondary"
          style={{ opacity: tabProgress, transform: `scale(${0.92 + 0.08 * tabProgress})` }}
        >
          Tab
        </kbd>
      )}
    </div>
  );
}
