import { describe, expect, it, vi } from 'vitest';
import {
  canUseRememberedPermission,
  FallbackCoordinator,
} from '../../brain/fallbackPolicy';
import type { FallbackConsentRequest, ModelDescriptor } from '../../brain/types';

function makeModel(overrides: Partial<ModelDescriptor> = {}): ModelDescriptor {
  return {
    id: 'm1',
    providerId: 'mock-demo',
    displayName: 'Model 1',
    shortDescription: 'Test model',
    capabilities: {
      chat: true,
      streaming: true,
      code: false,
      reasoning: false,
      vision: false,
      localExecution: true,
    },
    contextWindowTokens: 4096,
    privacyTier: 'mock-local',
    availability: 'active',
    ...overrides,
  };
}

describe('FallbackCoordinator scoped permissions', () => {
  it('permits remembered always-allow only for same provider, same privacy tier, and non-Incognito', () => {
    const baseReq: FallbackConsentRequest = {
      requestId: 'r1',
      fromModel: makeModel({ id: 'a', providerId: 'server-proxy', privacyTier: 'server-proxy' }),
      toModel: makeModel({ id: 'b', providerId: 'server-proxy', privacyTier: 'server-proxy' }),
      reason: 'Rate limited',
      errorCode: 'RATE_LIMITED',
      isIncognito: false,
    };

    expect(canUseRememberedPermission(baseReq)).toBe(true);
    expect(canUseRememberedPermission({ ...baseReq, isIncognito: true })).toBe(false);
    expect(
      canUseRememberedPermission({
        ...baseReq,
        toModel: makeModel({ id: 'c', providerId: 'client-byok', privacyTier: 'byok-browser' }),
      }),
    ).toBe(false);
    expect(
      canUseRememberedPermission({
        ...baseReq,
        fromModel: makeModel({ id: 'd', providerId: 'local-ollama', privacyTier: 'local-device' }),
        toModel: makeModel({ id: 'e', providerId: 'local-ollama', privacyTier: 'remote-endpoint' }),
      }),
    ).toBe(false);
  });

  it('requires fresh prompt on cross-provider or Incognito requests even when mode is always-allow', async () => {
    const coordinator = new FallbackCoordinator('always-allow');
    const prompt = vi.fn().mockResolvedValue('allow-once');

    const crossTierReq: FallbackConsentRequest = {
      requestId: 'r2',
      fromModel: makeModel({ id: 'local', providerId: 'local-ollama', privacyTier: 'local-device' }),
      toModel: makeModel({ id: 'proxy', providerId: 'server-proxy', privacyTier: 'server-proxy' }),
      reason: 'Local Ollama unavailable',
      errorCode: 'PROVIDER_UNAVAILABLE',
      isIncognito: false,
    };

    const crossDecision = await coordinator.resolveConsent(crossTierReq, prompt);
    expect(crossDecision).toBe('allow-once');
    expect(prompt).toHaveBeenCalledTimes(1);

    const incognitoSameProviderReq: FallbackConsentRequest = {
      requestId: 'r3',
      fromModel: makeModel({ id: 'm1', providerId: 'mock-demo', privacyTier: 'mock-local' }),
      toModel: makeModel({ id: 'm2', providerId: 'mock-demo', privacyTier: 'mock-local' }),
      reason: 'Rate limited',
      errorCode: 'RATE_LIMITED',
      isIncognito: true,
    };

    const incognitoPrompt = vi.fn().mockResolvedValue('always-allow');
    const incognitoDecision = await coordinator.resolveConsent(
      incognitoSameProviderReq,
      incognitoPrompt,
    );
    expect(incognitoPrompt).toHaveBeenCalledTimes(1);
    expect(incognitoDecision).toBe('allow-once');
  });
});
