import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useSpringValue } from './useSpringValue';

interface StreamingReplyProps {
  children: ReactNode;
  isStreaming: boolean;
}

export function StreamingThinking({ children }: { children: ReactNode }) {
  const opacity = useSpringValue(1, 300, 30, 0);
  return <div style={{ opacity }}>{children}</div>;
}

/** Preserves Markdown rendering while smoothly springing live reply growth without clipping bottom lines. */
export function StreamingReply({ children, isStreaming }: StreamingReplyProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentHeight, setContentHeight] = useState(40);
  const animatedHeight = useSpringValue(isStreaming ? contentHeight : 0, 260, 26, 40);
  const entranceProgress = useSpringValue(isStreaming ? 1 : 0, 280, 26, 0);

  useEffect(() => {
    if (!isStreaming) return;
    const node = contentRef.current;
    if (!node) return;
    const measure = () => setContentHeight(Math.max(40, node.scrollHeight));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [children, isStreaming]);

  if (!isStreaming) {
    return <>{children}</>;
  }

  const clampedProgress = Math.max(0, Math.min(1, entranceProgress));

  return (
    <div
      style={{
        minHeight: `${Math.max(40, animatedHeight)}px`,
        opacity: clampedProgress,
        transform: `scale(${0.985 + 0.015 * clampedProgress})`,
        transformOrigin: 'top left',
      }}
      aria-live="off"
    >
      <div ref={contentRef}>{children}</div>
    </div>
  );
}
