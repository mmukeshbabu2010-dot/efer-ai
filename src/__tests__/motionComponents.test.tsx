import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { BrainTraceStep } from '../brain/types';
import { AgentSteps } from '../components/chat/AgentSteps';
import { Composer } from '../components/chat/Composer';
import { StreamingReply, StreamingThinking } from '../components/chat/StreamingReply';
import { useSpringValue } from '../components/chat/useSpringValue';
import { ModelRegistry } from '../brain/modelRegistry';

const DEFAULT_MODELS = new ModelRegistry().listModels();

const SAMPLE_STEPS: BrainTraceStep[] = [
  { timestamp: '2026-12-09T10:00:00.000Z', stage: 'intent', detail: 'Classified intent as "general"' },
  { timestamp: '2026-12-09T10:00:00.050Z', stage: 'route', detail: 'Routed to Demo model' },
  { timestamp: '2026-12-09T10:00:00.200Z', stage: 'complete', detail: 'Completed in 200ms' },
];

describe('Motion, AgentSteps, StreamingReply, and Composer regressions', () => {
  it('handles AgentSteps expansion while streaming, auto-collapse on completion, and error expansion', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <AgentSteps steps={SAMPLE_STEPS.slice(0, 2)} status="streaming" />,
    );

    const toggle = screen.getByRole('button', { name: /Agent Steps/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Understanding your request')).toBeInTheDocument();

    rerender(<AgentSteps steps={SAMPLE_STEPS} status="complete" />);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Understanding your request')).not.toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Understanding your request')).toBeInTheDocument();

    // Mounting an error state starts expanded with Needs attention indicator
    const { unmount } = render(
      <AgentSteps
        steps={[
          ...SAMPLE_STEPS.slice(0, 2),
          { timestamp: '2026-12-09T10:00:01.000Z', stage: 'error', detail: 'Upstream timed out' },
        ]}
        status="error"
      />,
    );
    expect(screen.getByText('Needs attention')).toBeInTheDocument();
    expect(screen.getByText('Upstream timed out')).toBeInTheDocument();
    unmount();
  });

  it('updates StreamingReply container height dynamically via ResizeObserver without clipping and unwraps on completion', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const originalRaf = window.requestAnimationFrame;
    const originalCancelRaf = window.cancelAnimationFrame;
    let resizeCallback: ResizeObserverCallback | null = null;
    const observeMock = vi.fn();
    const disconnectMock = vi.fn();
    const pendingRafs = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe = observeMock;
      unobserve = vi.fn();
      disconnect = disconnectMock;
    }

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      pendingRafs.set(id, cb);
      return id;
    });
    window.cancelAnimationFrame = vi.fn((id: number) => {
      pendingRafs.delete(id);
    });

    try {
      const { container, rerender } = render(
        <StreamingThinking>
          <span>Thinking...</span>
        </StreamingThinking>,
      );
      expect(screen.getByText('Thinking...')).toBeInTheDocument();

      rerender(
        <StreamingReply isStreaming={true}>
          <p>First streamed line</p>
        </StreamingReply>,
      );
      expect(observeMock).toHaveBeenCalledTimes(1);

      // Streaming additional chunks keeps the same ResizeObserver instance instead of recreating it.
      rerender(
        <StreamingReply isStreaming={true}>
          <p>First streamed line</p>
          <p>Second streamed line</p>
        </StreamingReply>,
      );
      expect(observeMock).toHaveBeenCalledTimes(1);

      const inner = screen.getByText('First streamed line').parentElement as HTMLElement;
      Object.defineProperty(inner, 'scrollHeight', { configurable: true, value: 140 });
      act(() => {
        resizeCallback?.([], {} as ResizeObserver);
        resizeCallback?.([], {} as ResizeObserver);
      });
      // Burst notifications in one frame coalesce into a single deferred measurement.
      expect(pendingRafs.size).toBe(1);
      act(() => {
        const callbacks = Array.from(pendingRafs.values());
        pendingRafs.clear();
        for (const cb of callbacks) cb(performance.now());
      });

      const outer = container.firstElementChild as HTMLElement;
      expect(outer.style.minHeight).toBeTruthy();

      // Completing stream renders children directly without wrapper div
      rerender(
        <StreamingReply isStreaming={false}>
          <p>First streamed line</p>
        </StreamingReply>,
      );
      expect(disconnectMock).toHaveBeenCalled();
      expect(container.firstElementChild?.tagName).toBe('P');
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
      window.requestAnimationFrame = originalRaf;
      window.cancelAnimationFrame = originalCancelRaf;
    }
  });

  it('snaps useSpringValue immediately under prefers-reduced-motion and listens for dynamic preference changes', () => {
    const originalMatchMedia = window.matchMedia;
    let changeHandler: ((event: MediaQueryListEvent) => void) | null = null;
    let matchesValue = true;

    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        get matches() {
          return query === '(prefers-reduced-motion: reduce)' ? matchesValue : false;
        },
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn((event: string, cb: (ev: MediaQueryListEvent) => void) => {
          if (event === 'change') changeHandler = cb;
        }),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    try {
      const { result, rerender } = renderHook(
        ({ target }) => useSpringValue(target, 300, 26, 0),
        { initialProps: { target: 0 } },
      );

      rerender({ target: 100 });
      expect(result.current).toBe(100);

      // Dynamically disabling reduced motion resets active tracking listener cleanly
      matchesValue = false;
      act(() => {
        changeHandler?.({ matches: false } as MediaQueryListEvent);
      });
      rerender({ target: 120 });
      expect(typeof result.current).toBe('number');
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('resizes Composer textarea across compact/default limits, displays errors cleanly, and inserts GhostSuggestion via button tap', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    const { rerender } = render(
      <Composer
        value="Explain photosynthesis"
        error="Draft too long"
        isSubmitting={false}
        focusTick={0}
        forceSendTick={0}
        isCompactViewport={false}
        shortcutStatusMessage={null}
        availableModels={DEFAULT_MODELS}
        selectedModelId={DEFAULT_MODELS[0].id}
        fallbackMode="ask-first"
        onSelectModel={vi.fn()}
        onChangeFallbackMode={vi.fn()}
        onStopGeneration={vi.fn()}
        onChange={onChange}
        onSend={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Draft too long');

    const textarea = screen.getByPlaceholderText('Ask anything...') as HTMLTextAreaElement;
    Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 180 });
    rerender(
      <Composer
        value="Explain photosynthesis with lots of detail"
        error={null}
        attachmentError="Attachment exceeds limit"
        isSubmitting={false}
        focusTick={0}
        forceSendTick={0}
        isCompactViewport={true}
        shortcutStatusMessage={null}
        availableModels={DEFAULT_MODELS}
        selectedModelId={DEFAULT_MODELS[0].id}
        fallbackMode="ask-first"
        onSelectModel={vi.fn()}
        onChangeFallbackMode={vi.fn()}
        onStopGeneration={vi.fn()}
        onChange={onChange}
        onSend={vi.fn()}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Attachment exceeds limit');
    // Compact viewport clamps scrollHeight 180 down to 128px
    expect(textarea.style.height).toBe('128px');
    expect(textarea.style.overflowY).toBe('auto');

    // Touch-friendly GhostSuggestion Tab button inserts local continuation
    const tapAcceptBtn = screen.getByRole('button', {
      name: /Insert local suggestion:/i,
    });
    await user.click(tapAcceptBtn);
    expect(onChange).toHaveBeenCalledWith(
      'Explain photosynthesis with lots of detail step by step, using a simple example.',
    );
  });
});
