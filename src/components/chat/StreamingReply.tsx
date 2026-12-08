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

/** Preserves Markdown rendering while springing the live reply bubble as it grows. */
export function StreamingReply({ children, isStreaming }: StreamingReplyProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentHeight, setContentHeight] = useState(40);
  const animatedHeight = useSpringValue(isStreaming ? contentHeight : 0, 260, 26, 40);
  const entranceProgress = useSpringValue(isStreaming ? 1 : 0, 300, 22, 0);
  const threadProgress = useSpringValue(isStreaming ? 1 : 0, 260, 30, 0);
  const contentProgress = useSpringValue(isStreaming ? 1 : 0, 340, 26, 0);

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

  if (!isStreaming) return <>{children}</>;
  return (
    <div
      className="overflow-hidden"
      style={{
        height: `${Math.max(40, animatedHeight)}px`,
        opacity: Math.max(0, Math.min(1, Math.min(entranceProgress, contentProgress))),
        transform: `scale(${0.985 + 0.015 * threadProgress})`,
      }}
      aria-live="off"
    >
      <div ref={contentRef}>{children}</div>
    </div>
  );
}
