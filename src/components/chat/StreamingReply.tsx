import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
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

  const measureHeight = useCallback(() => {
    const node = contentRef.current;
    if (!node) return;
    const nextHeight = Math.max(40, node.scrollHeight);
    setContentHeight((prev) => (prev === nextHeight ? prev : nextHeight));
  }, []);

  useEffect(() => {
    if (!isStreaming) return;
    measureHeight();
  }, [children, isStreaming, measureHeight]);

  useEffect(() => {
    if (!isStreaming) return;
    const node = contentRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;

    let frameId: number | null = null;
    const hasRaf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function';
    const scheduleFrame = hasRaf
      ? window.requestAnimationFrame.bind(window)
      : (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0);
    const cancelFrame =
      typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function'
        ? window.cancelAnimationFrame.bind(window)
        : (id: number) => window.clearTimeout(id);

    const scheduleMeasure = () => {
      if (frameId !== null) return;
      // Defer state updates out of the ResizeObserver callback to avoid browser ResizeObserver loop errors.
      frameId = scheduleFrame(() => {
        frameId = null;
        measureHeight();
      });
    };

    const observer = new ResizeObserver(scheduleMeasure);
    observer.observe(node);
    return () => {
      if (frameId !== null) {
        cancelFrame(frameId);
      }
      observer.disconnect();
    };
  }, [isStreaming, measureHeight]);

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
