import { describe, expect, it, vi } from 'vitest';
import { MockDemoAdapter } from '../../brain/adapters/MockDemoAdapter';
import { AdapterRegistry } from '../../brain/adapters/ProviderAdapter';
import { EferBrain } from '../../brain/eferBrain';
import {
  DEFAULT_DEMO_FALLBACK_MODEL_ID,
  DEFAULT_DEMO_PRIMARY_MODEL_ID,
  ModelRegistry,
} from '../../brain/modelRegistry';
import type { BrainStreamEvent } from '../../brain/types';
import type { ChatMessage } from '../../types/workspace';

function createFastTestBrain(): EferBrain {
  const adapters = new AdapterRegistry();
  adapters.register(new MockDemoAdapter({ chunkDelayMs: 0 }));
  return new EferBrain({
    adapterRegistry: adapters,
    modelRegistry: new ModelRegistry(),
  });
}

function makeUserHistory(text: string): ChatMessage[] {
  return [{ id: 'u1', role: 'user', content: text, timestamp: '10:00 AM' }];
}

describe('EferBrain orchestrator', () => {
  it('streams chunks from MockDemoAdapter and completes with metadata', async () => {
    const brain = createFastTestBrain();
    const events: BrainStreamEvent[] = [];

    for await (const event of brain.streamTurn({
      requestId: 'req-1',
      modelId: DEFAULT_DEMO_PRIMARY_MODEL_ID,
      messages: makeUserHistory('Explain event-driven architecture'),
      isIncognito: false,
    })) {
      events.push(event);
    }

    const startEvent = events.find((e) => e.type === 'start');
    expect(startEvent).toMatchObject({
      type: 'start',
      modelId: DEFAULT_DEMO_PRIMARY_MODEL_ID,
      providerId: 'mock-demo',
    });
    const deltas = events.filter((e) => e.type === 'delta');
    expect(deltas.length).toBeGreaterThan(2);

    expect(
      events.some((e) => e.type === 'trace' && e.step.stage === 'intent'),
    ).toBe(true);
    expect(
      events.some((e) => e.type === 'trace' && e.step.stage === 'route'),
    ).toBe(true);
    expect(
      events.some((e) => e.type === 'trace' && e.step.stage === 'context'),
    ).toBe(true);

    const complete = events.find((e) => e.type === 'complete');
    expect(complete).toBeDefined();
    if (complete?.type === 'complete') {
      expect(complete.metadata.fallbackUsed).toBe(false);
      expect(complete.metadata.isMockDemo).toBe(true);
      expect(complete.metadata.intent).toBe('reasoning');
      expect(complete.fullText).toContain('EFER Demo · Balanced');
    }
  });

  it('requests fallback permission on eligible errors and honors Allow Once vs Deny vs Always Allow', async () => {
    const brain = createFastTestBrain();
    const askConsent = vi.fn().mockResolvedValueOnce('allow-once');

    const allowOnceEvents: BrainStreamEvent[] = [];
    for await (const event of brain.streamTurn({
      requestId: 'req-allow',
      modelId: DEFAULT_DEMO_PRIMARY_MODEL_ID,
      messages: makeUserHistory('Test [demo:rate-limit] fallback'),
      isIncognito: true,
      onFallbackConsent: askConsent,
    })) {
      allowOnceEvents.push(event);
    }

    expect(askConsent).toHaveBeenCalledTimes(1);
    expect(allowOnceEvents.some((e) => e.type === 'fallback-pending')).toBe(true);
    expect(
      allowOnceEvents.some(
        (e) =>
          e.type === 'fallback-switched' &&
          e.toModelId === DEFAULT_DEMO_FALLBACK_MODEL_ID,
      ),
    ).toBe(true);

    const complete = allowOnceEvents.find((e) => e.type === 'complete');
    expect(complete?.type === 'complete' && complete.metadata.fallbackUsed).toBe(true);
    expect(
      complete?.type === 'complete' && complete.fullText.includes('isolated Incognito session'),
    ).toBe(true);

    // Deny flow stops without switching
    const denyConsent = vi.fn().mockResolvedValueOnce('deny');
    const denyEvents: BrainStreamEvent[] = [];
    for await (const event of brain.streamTurn({
      requestId: 'req-deny',
      modelId: DEFAULT_DEMO_PRIMARY_MODEL_ID,
      messages: makeUserHistory('Test [demo:timeout] deny'),
      isIncognito: false,
      onFallbackConsent: denyConsent,
    })) {
      denyEvents.push(event);
    }

    expect(denyEvents.some((e) => e.type === 'fallback-switched')).toBe(false);
    const errEvent = denyEvents.find((e) => e.type === 'error');
    expect(errEvent?.type === 'error' && errEvent.error.code).toBe('TIMEOUT');

    // Always Allow updates coordinator mode and skips prompting next time
    const alwaysAllowConsent = vi.fn().mockResolvedValueOnce('always-allow');
    for await (const _event of brain.streamTurn({
      requestId: 'req-always-1',
      modelId: DEFAULT_DEMO_PRIMARY_MODEL_ID,
      messages: makeUserHistory('Test [demo:rate-limit] always'),
      isIncognito: false,
      onFallbackConsent: alwaysAllowConsent,
    })) {
      // drain
    }
    expect(brain.getFallbackMode()).toBe('always-allow');

    const shouldNotBeCalled = vi.fn();
    const autoEvents: BrainStreamEvent[] = [];
    for await (const event of brain.streamTurn({
      requestId: 'req-always-2',
      modelId: DEFAULT_DEMO_PRIMARY_MODEL_ID,
      messages: makeUserHistory('Test [demo:rate-limit] auto'),
      isIncognito: false,
      onFallbackConsent: shouldNotBeCalled,
    })) {
      autoEvents.push(event);
    }
    expect(shouldNotBeCalled).not.toHaveBeenCalled();
    expect(autoEvents.some((e) => e.type === 'fallback-switched')).toBe(true);
  });

  it('aborts streaming cleanly when AbortSignal fires', async () => {
    const adapters = new AdapterRegistry();
    adapters.register(new MockDemoAdapter({ chunkDelayMs: 15 }));
    const brain = new EferBrain({ adapterRegistry: adapters });
    const controller = new AbortController();

    const events: BrainStreamEvent[] = [];
    for await (const event of brain.streamTurn({
      requestId: 'req-abort',
      modelId: DEFAULT_DEMO_PRIMARY_MODEL_ID,
      messages: makeUserHistory('Stream something and cancel mid-flight'),
      isIncognito: false,
      signal: controller.signal,
    })) {
      events.push(event);
      if (event.type === 'delta') {
        controller.abort();
      }
    }

    const errEvent = events.find((e) => e.type === 'error');
    expect(errEvent?.type === 'error' && errEvent.error.code).toBe('ABORTED');
    expect(events.some((e) => e.type === 'complete')).toBe(false);
  });

  it('does not trigger fallback and erase partial output once deltas have already streamed', async () => {
    const adapters = new AdapterRegistry();
    const models = new ModelRegistry();
    adapters.register(new MockDemoAdapter({ chunkDelayMs: 0 }));
    adapters.register({
      id: 'partial-drop',
      displayName: 'Partial Drop Provider',
      isMock: false,
      supportsModel: (id: string) => id === 'partial-drop-model',
      async checkHealth() {
        return { providerId: this.id, healthy: true, detail: 'ok' };
      },
      async *streamChat() {
        yield { type: 'delta', text: 'Halfway answer ' };
        throw new Error('stream dropped mid-turn');
      },
    });
    models.upsertModel({
      id: 'partial-drop-model',
      providerId: 'partial-drop',
      displayName: 'Partial Drop Model',
      shortDescription: 'Emits one chunk then drops',
      capabilities: {
        chat: true,
        streaming: true,
        code: false,
        reasoning: false,
        vision: false,
        localExecution: true,
      },
      contextWindowTokens: 4096,
      privacyTier: 'local-device',
      availability: 'active',
    });

    const brain = new EferBrain({
      adapterRegistry: adapters,
      modelRegistry: models,
    });
    brain.setFallbackMode('always-allow');

    const events: BrainStreamEvent[] = [];
    for await (const event of brain.streamTurn({
      requestId: 'req-partial-no-fallback',
      modelId: 'partial-drop-model',
      messages: makeUserHistory('Explain partial streaming safety'),
      isIncognito: false,
    })) {
      events.push(event);
    }

    expect(events.some((e) => e.type === 'fallback-pending')).toBe(false);
    expect(events.some((e) => e.type === 'fallback-switched')).toBe(false);
    expect(events.some((e) => e.type === 'delta' && e.text === 'Halfway answer ')).toBe(true);
    expect(events.some((e) => e.type === 'error')).toBe(true);
  });

  it('blocks cross-provider fallback in Incognito and never auto-switches across privacy boundaries', async () => {
    const adapters = new AdapterRegistry();
    const models = new ModelRegistry();
    adapters.register(new MockDemoAdapter({ chunkDelayMs: 0 }));
    adapters.register({
      id: 'failing-local',
      displayName: 'Failing Local Provider',
      isMock: false,
      supportsModel: (id: string) => id === 'failing-local-model',
      async checkHealth() {
        return { providerId: this.id, healthy: false, detail: 'down' };
      },
      async *streamChat() {
        throw new Error('local daemon offline');
      },
    });
    models.upsertModel({
      id: 'failing-local-model',
      providerId: 'failing-local',
      displayName: 'Failing Local Model',
      shortDescription: 'Fails before output',
      capabilities: {
        chat: true,
        streaming: true,
        code: true,
        reasoning: false,
        vision: false,
        localExecution: true,
      },
      contextWindowTokens: 4096,
      privacyTier: 'local-device',
      availability: 'active',
    });

    const brain = new EferBrain({
      adapterRegistry: adapters,
      modelRegistry: models,
    });
    brain.setFallbackMode('always-allow');

    // In Incognito, no cross-provider fallback candidate should be offered
    const incognitoEvents: BrainStreamEvent[] = [];
    for await (const event of brain.streamTurn({
      requestId: 'req-incognito-isolation',
      modelId: 'failing-local-model',
      messages: makeUserHistory('Do not send this elsewhere'),
      isIncognito: true,
    })) {
      incognitoEvents.push(event);
    }

    expect(incognitoEvents.some((e) => e.type === 'fallback-pending')).toBe(false);
    expect(incognitoEvents.some((e) => e.type === 'fallback-switched')).toBe(false);
    expect(incognitoEvents.some((e) => e.type === 'error')).toBe(true);

    // Outside Incognito, always-allow still requires explicit confirmation across providers
    const askPrompt = vi.fn().mockResolvedValue('deny');
    const crossEvents: BrainStreamEvent[] = [];
    for await (const event of brain.streamTurn({
      requestId: 'req-cross-provider-prompt',
      modelId: 'failing-local-model',
      messages: makeUserHistory('Prompt when failing-local is down'),
      isIncognito: false,
      onFallbackConsent: askPrompt,
    })) {
      crossEvents.push(event);
    }

    expect(askPrompt).toHaveBeenCalledTimes(1);
    expect(crossEvents.some((e) => e.type === 'fallback-switched')).toBe(false);
    expect(crossEvents.some((e) => e.type === 'error')).toBe(true);
  });
});
