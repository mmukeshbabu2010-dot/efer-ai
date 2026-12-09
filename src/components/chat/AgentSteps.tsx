import { useEffect, useId, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Circle,
  Loader2,
  Sparkles,
} from 'lucide-react';
import type { BrainTraceStep } from '../../brain/types';
import type { ChatMessage } from '../../types/workspace';

interface AgentStepsProps {
  steps: BrainTraceStep[];
  status: ChatMessage['status'];
}

const STEP_LABELS: Record<BrainTraceStep['stage'], string> = {
  intent: 'Understanding your request',
  context: 'Preparing conversation context',
  route: 'Selecting an AI model',
  fallback: 'Handling model fallback',
  stream: 'Generating your response',
  complete: 'Response ready',
  error: 'Generation needs attention',
};

export function AgentSteps({ steps, status }: AgentStepsProps) {
  const [expanded, setExpanded] = useState(
    () => status === 'streaming' || status === 'error',
  );
  const panelId = useId();

  useEffect(() => {
    if (status === 'streaming') {
      setExpanded(true);
    } else if (status === 'complete' || status === 'aborted') {
      setExpanded(false);
    }
  }, [status]);

  if (steps.length === 0) return null;

  const lastStepIndex = steps.length - 1;
  const isRunning = status === 'streaming';
  const hasError = status === 'error' || steps[lastStepIndex]?.stage === 'error';

  return (
    <section className="overflow-hidden rounded-xl border border-border/70 bg-accent/[0.035]">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((current) => !current)}
        className="flex w-full items-center gap-2 px-3 py-2.5 text-left transition-colors hover:bg-accent/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
      >
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
        <span className="text-xs font-semibold text-text-primary">Agent Steps</span>
        <span
          className={`ml-auto text-[11px] font-medium ${
            hasError ? 'text-danger' : isRunning ? 'text-accent' : 'text-text-secondary'
          }`}
          aria-live={isRunning ? 'polite' : 'off'}
        >
          {hasError ? 'Needs attention' : isRunning ? 'Working' : `${steps.length} steps`}
        </span>
        {isRunning && !hasError && (
          <Loader2
            className="h-3.5 w-3.5 animate-spin text-accent motion-reduce:animate-none"
            aria-hidden="true"
          />
        )}
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-text-secondary transition-transform duration-200 motion-reduce:transition-none ${
            expanded ? 'rotate-180' : ''
          }`}
          aria-hidden="true"
        />
      </button>

      {expanded && (
        <div id={panelId} className="border-t border-border/60 px-3 py-2.5">
          <ol className="space-y-3" aria-label="AI processing steps">
            {steps.map((step, index) => {
              const isLast = index === lastStepIndex;
              const failed = step.stage === 'error' || (hasError && isLast);
              const active = isLast && isRunning && !failed && step.stage !== 'complete';
              const complete = !active && !failed;

              return (
                <li key={`${step.timestamp}-${index}`} className="flex items-start gap-2.5">
                  <span className="mt-0.5 shrink-0" aria-hidden="true">
                    {failed ? (
                      <AlertCircle className="h-4 w-4 text-danger" />
                    ) : active ? (
                      <Loader2 className="h-4 w-4 animate-spin text-accent motion-reduce:animate-none" />
                    ) : complete ? (
                      <CheckCircle2 className="h-4 w-4 text-accent" />
                    ) : (
                      <Circle className="h-4 w-4 text-text-secondary" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p
                      className={`text-xs ${
                        active || failed
                          ? 'font-semibold text-text-primary'
                          : 'text-text-secondary'
                      }`}
                    >
                      {STEP_LABELS[step.stage]}
                    </p>
                    <p className="mt-0.5 line-clamp-2 break-words text-[11px] leading-relaxed text-text-secondary">
                      {step.detail}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </section>
  );
}
