import { useEffect, useRef, useState } from 'react';

function getPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return true;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** A small, dependency-free spring value that respects reduced-motion settings. */
export function useSpringValue(
  target: number,
  stiffness: number,
  damping: number,
  initialValue = target,
): number {
  const currentRef = useRef(initialValue);
  const velocityRef = useRef(0);
  const [value, setValue] = useState(initialValue);
  const [reducedMotion, setReducedMotion] = useState<boolean>(getPrefersReducedMotion);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mediaQuery.matches);

    const handleChange = (event: MediaQueryListEvent) => {
      setReducedMotion(event.matches);
    };

    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleChange);
      return () => mediaQuery.removeEventListener('change', handleChange);
    }
    if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(handleChange);
      return () => mediaQuery.removeListener(handleChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (reducedMotion || typeof window === 'undefined') {
      velocityRef.current = 0;
      currentRef.current = target;
      setValue(target);
      return;
    }

    if (
      Math.abs(currentRef.current - target) < 0.04 &&
      Math.abs(velocityRef.current) < 0.04
    ) {
      velocityRef.current = 0;
      if (currentRef.current !== target) {
        currentRef.current = target;
        setValue(target);
      }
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

    let previousTime = performance.now();
    let frame = 0;

    const animate = (now: number) => {
      const delta = Math.min(Math.max((now - previousTime) / 1000, 0.001), 1 / 30);
      previousTime = now;

      const acceleration =
        -stiffness * (currentRef.current - target) - damping * velocityRef.current;
      velocityRef.current += acceleration * delta;
      currentRef.current += velocityRef.current * delta;

      if (
        Math.abs(currentRef.current - target) < 0.04 &&
        Math.abs(velocityRef.current) < 0.04
      ) {
        velocityRef.current = 0;
        currentRef.current = target;
        setValue(target);
        return;
      }

      setValue(currentRef.current);
      frame = requestFrame(animate);
    };

    frame = requestFrame(animate);
    return () => cancelFrame(frame);
  }, [target, stiffness, damping, reducedMotion]);

  return value;
}
