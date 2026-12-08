import { useEffect, useRef, useState } from 'react';

/** A small, dependency-free spring value that respects reduced-motion settings. */
export function useSpringValue(
  target: number,
  stiffness: number,
  damping: number,
  initialValue = target,
): number {
  const currentRef = useRef(initialValue);
  const [value, setValue] = useState(initialValue);

  useEffect(() => {
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (prefersReducedMotion || typeof window === 'undefined') {
      currentRef.current = target;
      setValue(target);
      return;
    }

    const requestFrame =
      typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame.bind(window)
        : (callback: FrameRequestCallback) =>
            window.setTimeout(() => callback(performance.now()), 16);
    const cancelFrame =
      typeof window.cancelAnimationFrame === 'function'
        ? window.cancelAnimationFrame.bind(window)
        : window.clearTimeout.bind(window);
    let velocity = 0;
    let previousTime = performance.now();
    let frame = 0;

    const animate = (now: number) => {
      const delta = Math.min((now - previousTime) / 1000, 1 / 30);
      previousTime = now;
      const acceleration = -stiffness * (currentRef.current - target) - damping * velocity;
      velocity += acceleration * delta;
      currentRef.current += velocity * delta;

      if (Math.abs(currentRef.current - target) < 0.04 && Math.abs(velocity) < 0.04) {
        currentRef.current = target;
        setValue(target);
        return;
      }

      setValue(currentRef.current);
      frame = requestFrame(animate);
    };

    frame = requestFrame(animate);
    return () => cancelFrame(frame);
  }, [target, stiffness, damping]);

  return value;
}
