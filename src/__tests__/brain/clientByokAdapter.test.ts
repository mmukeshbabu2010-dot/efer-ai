import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BYOK_CREDENTIALS_STORAGE_KEY,
  BYOK_STORAGE_KEY,
  ClientByokAdapter,
  clearByokCredentialsFromStorage,
  loadByokProvidersFromStorage,
  loadByokProvidersWithMigrationStatus,
  maskApiKey,
  normalizeByokBaseUrl,
  saveByokProvidersToStorage,
  toByokRegistryModelId,
  validateByokDraft,
  type ByokProviderConfig,
} from '../../brain/adapters/ClientByokAdapter';
import { AdapterRegistry } from '../../brain/adapters/ProviderAdapter';
import { MockDemoAdapter } from '../../brain/adapters/MockDemoAdapter';
import { EferBrain } from '../../brain/eferBrain';
import { FallbackCoordinator } from '../../brain/fallbackPolicy';
import { ModelRegistry } from '../../brain/modelRegistry';
import type { BrainStreamEvent } from '../../brain/types';

function createSseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

function makeSampleConfig(
  overrides: Partial<ByokProviderConfig> = {},
): ByokProviderConfig {
  return {
    id: 'groq-1',
    presetId: 'groq',
    displayName: 'My Groq Key',
    baseUrl: 'https://api.groq.com/openai/v1',
    modelId: 'llama-3.3-70b-versatile',
    apiKey: 'gsk_secret_key_89a2',
    capabilities: ['chat', 'code', 'think'],
    enabled: true,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
    ...overrides,
  };
}

describe('ClientByokAdapter', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  it('masks keys safely, validates BYOK URLs, and persists configs in localStorage', () => {
    expect(maskApiKey('gsk_secret_key_89a2')).toBe('••••89a2');
    expect(maskApiKey('abc')).toBe('••••');

    expect(() => normalizeByokBaseUrl('ftp://example.com')).toThrow(/http: or https:/i);
    expect(() => normalizeByokBaseUrl('https://user:pass@example.com/v1')).toThrow(
      /credentials/i,
    );
    expect(() => normalizeByokBaseUrl('http://169.254.169.254/latest')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeByokBaseUrl('http://[fe80::1]/v1')).toThrow(/metadata/i);
    expect(() => normalizeByokBaseUrl('http://[fd00:ec2::254]/v1')).toThrow(/metadata/i);
    expect(() => normalizeByokBaseUrl('http://0.0.0.0:8080/v1')).toThrow(/metadata/i);
    expect(() => normalizeByokBaseUrl('http://[::]:8080/v1')).toThrow(/metadata/i);
    expect(() => normalizeByokBaseUrl('http://[::ffff:169.254.169.254]/v1')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeByokBaseUrl('http://[::ffff:0.0.0.0]/v1')).toThrow(/metadata/i);
    expect(() => normalizeByokBaseUrl('https://metadata.google.internal./v1')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeByokBaseUrl('http://remote-provider.example/v1')).toThrow(
      /https:\/\//i,
    );
    expect(normalizeByokBaseUrl('http://localhost:1234/v1/')).toBe('http://localhost:1234/v1');
    expect(normalizeByokBaseUrl('http://[::1]:1234/v1/')).toBe('http://[::1]:1234/v1');
    expect(normalizeByokBaseUrl('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1');

    const activeItem = makeSampleConfig();
    const disabledItem = makeSampleConfig({
      id: 'disabled-1',
      displayName: 'Disabled Key',
      enabled: false,
    });
    saveByokProvidersToStorage([activeItem, disabledItem]);

    const loaded = loadByokProvidersFromStorage();
    expect(loaded).toHaveLength(2);
    expect(localStorage.getItem(BYOK_STORAGE_KEY)).toContain('My Groq Key');
    expect(localStorage.getItem(BYOK_STORAGE_KEY)).not.toContain('gsk_secret_key_89a2');
    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain('gsk_secret_key_89a2');
    expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toBeNull();
  });

  it('separates session vs remembered credentials and disables providers after credential clearing', () => {
    const sessionItem = makeSampleConfig({
      id: 'session-only-1',
      displayName: 'Session Provider',
      apiKey: 'sk-session-only-1111',
      rememberKeyOnDevice: false,
    });
    const rememberedItem = makeSampleConfig({
      id: 'device-1',
      displayName: 'Remembered Provider',
      apiKey: 'sk-device-saved-2222',
      rememberKeyOnDevice: true,
    });

    saveByokProvidersToStorage([sessionItem, rememberedItem]);

    expect(localStorage.getItem(BYOK_STORAGE_KEY)).not.toContain('sk-session-only-1111');
    expect(localStorage.getItem(BYOK_STORAGE_KEY)).not.toContain('sk-device-saved-2222');
    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain('sk-session-only-1111');
    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).not.toContain('sk-device-saved-2222');
    expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain('sk-device-saved-2222');
    expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).not.toContain('sk-session-only-1111');

    clearByokCredentialsFromStorage();
    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toBeNull();

    const reloaded = loadByokProvidersFromStorage();
    expect(reloaded).toHaveLength(2);
    expect(reloaded.every((p) => p.apiKey === '' && !p.enabled)).toBe(true);

    const adapter = new ClientByokAdapter();
    const registry = new ModelRegistry();
    adapter.syncModelsToRegistry(registry);
    expect(adapter.supportsModel(toByokRegistryModelId('session-only-1'))).toBe(false);
    expect(registry.getModel(toByokRegistryModelId('device-1'))).toBeUndefined();
  });

  it('dynamically registers enabled BYOK providers and strips unsupported media capabilities', () => {
    const enabledConfig = makeSampleConfig({
      id: 'fal-1',
      presetId: 'fal',
      displayName: 'Fal Text',
      baseUrl: 'https://api.fal.ai/v1',
      modelId: 'fal-ai/any-llm',
      capabilities: ['chat', 'image', 'video', 'audio'],
      enabled: true,
    });
    const disabledConfig = makeSampleConfig({
      id: 'off-1',
      displayName: 'Paused Provider',
      enabled: false,
    });
    saveByokProvidersToStorage([enabledConfig, disabledConfig]);

    const adapter = new ClientByokAdapter();
    const registry = new ModelRegistry();
    adapter.syncModelsToRegistry(registry);

    expect(registry.getModel('proxy:gemini-flash')?.capabilities.vision).toBe(false);

    const registeredId = toByokRegistryModelId('fal-1');
    const descriptor = registry.getModel(registeredId);
    expect(descriptor).toBeDefined();
    expect(descriptor?.providerId).toBe('client-byok');
    expect(descriptor?.privacyTier).toBe('byok-browser');
    expect(descriptor?.availability).toBe('active');
    expect(descriptor?.capabilities).toMatchObject({
      chat: true,
      code: false,
      reasoning: false,
      vision: false,
      image: false,
      video: false,
      audio: false,
      localExecution: false,
    });

    const loaded = loadByokProvidersFromStorage();
    expect(loaded.find((item) => item.id === 'fal-1')?.capabilities).toEqual(['chat']);

    expect(registry.getModel(toByokRegistryModelId('off-1'))).toBeUndefined();
    expect(adapter.supportsModel(registeredId)).toBe(true);
    expect(adapter.supportsModel(toByokRegistryModelId('off-1'))).toBe(false);
  });

  it('safely migrates legacy inline apiKey entries out of localStorage and scrubs config storage', () => {
    localStorage.setItem(
      BYOK_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'legacy-session',
          presetId: 'groq',
          displayName: 'Legacy Session Key',
          baseUrl: 'https://api.groq.com/openai/v1',
          modelId: 'llama-3.3-70b-versatile',
          apiKey: 'gsk_legacy_session_1234',
          capabilities: ['chat', 'code'],
          enabled: true,
        },
        {
          id: 'legacy-remembered',
          presetId: 'openai',
          displayName: 'Legacy Remembered Key',
          baseUrl: 'https://api.openai.com/v1',
          modelId: 'gpt-4o-mini',
          apiKey: 'sk-legacy-device-5678',
          rememberKeyOnDevice: true,
          capabilities: ['chat'],
          enabled: true,
        },
      ]),
    );

    const migrated = loadByokProvidersFromStorage();
    expect(migrated).toHaveLength(2);
    expect(migrated[0].apiKey).toBe('gsk_legacy_session_1234');
    expect(migrated[1].apiKey).toBe('sk-legacy-device-5678');

    const scrubbedConfigRaw = localStorage.getItem(BYOK_STORAGE_KEY) ?? '';
    expect(scrubbedConfigRaw).not.toContain('apiKey');
    expect(scrubbedConfigRaw).not.toContain('gsk_legacy_session_1234');
    expect(scrubbedConfigRaw).not.toContain('sk-legacy-device-5678');

    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain(
      'gsk_legacy_session_1234',
    );
    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).not.toContain(
      'sk-legacy-device-5678',
    );
    expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain(
      'sk-legacy-device-5678',
    );
    expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).not.toContain(
      'gsk_legacy_session_1234',
    );
  });

  it('preserves legacy BYOK_STORAGE_KEY and returns recovery warning when credential write fails during migration', () => {
    const legacyPayload = JSON.stringify([
      {
        id: 'legacy-at-risk',
        presetId: 'groq',
        displayName: 'At Risk Key',
        baseUrl: 'https://api.groq.com/openai/v1',
        modelId: 'llama-3.3-70b-versatile',
        apiKey: 'gsk_must_not_be_lost_9999',
        capabilities: ['chat'],
        enabled: true,
      },
    ]);
    localStorage.setItem(BYOK_STORAGE_KEY, legacyPayload);

    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key: string) {
        if (this === sessionStorage && key === BYOK_CREDENTIALS_STORAGE_KEY) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        }
      });

    try {
      const result = loadByokProvidersWithMigrationStatus();
      expect(result.migrationStatus).toBe('failed');
      expect(result.warning).toMatch(/preserved/i);
      expect(result.providers).toHaveLength(1);
      expect(result.providers[0].apiKey).toBe('gsk_must_not_be_lost_9999');

      // Legacy config must NOT be scrubbed if separated credential write failed
      const storedAfterFailure = localStorage.getItem(BYOK_STORAGE_KEY) ?? '';
      expect(storedAfterFailure).toContain('gsk_must_not_be_lost_9999');
      expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toBeNull();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('rolls back session and persistent credential stores cleanly if persistent or config write fails', () => {
    const initialSession = makeSampleConfig({
      id: 'existing-session',
      apiKey: 'sk-existing-session',
      rememberKeyOnDevice: false,
    });
    const initialDevice = makeSampleConfig({
      id: 'existing-device',
      apiKey: 'sk-existing-device',
      rememberKeyOnDevice: true,
    });
    saveByokProvidersToStorage([initialSession, initialDevice]);

    const nextSession = makeSampleConfig({
      id: 'next-session',
      apiKey: 'sk-next-session',
      rememberKeyOnDevice: false,
    });
    const nextDevice = makeSampleConfig({
      id: 'next-device',
      apiKey: 'sk-next-device',
      rememberKeyOnDevice: true,
    });

    const makeMemoryStorage = (failOnKey?: string): Storage => {
      const store = new Map<string, string>();
      return {
        get length() {
          return store.size;
        },
        clear: () => store.clear(),
        key: (index: number) => Array.from(store.keys())[index] ?? null,
        getItem: (key: string) => store.get(key) ?? null,
        removeItem: (key: string) => {
          store.delete(key);
        },
        setItem: (key: string, value: string) => {
          if (failOnKey && key === failOnKey) {
            throw new DOMException('QuotaExceededError', 'QuotaExceededError');
          }
          store.set(key, value);
        },
      };
    };

    const configStore = makeMemoryStorage();
    const sessionStore = makeMemoryStorage();
    const persistentStore = makeMemoryStorage();

    expect(
      saveByokProvidersToStorage(
        [initialSession, initialDevice],
        configStore,
        sessionStore,
        persistentStore,
      ).ok,
    ).toBe(true);

    const failingConfigStore: Storage = {
      ...configStore,
      setItem: (key: string, value: string) => {
        if (key === BYOK_STORAGE_KEY) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        }
        configStore.setItem(key, value);
      },
    };

    const failResult = saveByokProvidersToStorage(
      [nextSession, nextDevice],
      failingConfigStore,
      sessionStore,
      persistentStore,
    );
    expect(failResult.ok).toBe(false);
    // Session and persistent credentials must be rolled back to initial values
    expect(sessionStore.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain('sk-existing-session');
    expect(sessionStore.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).not.toContain('sk-next-session');
    expect(persistentStore.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain('sk-existing-device');
    expect(persistentStore.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).not.toContain('sk-next-device');
  });

  it('blocks the incompatible Anthropic preset in draft validation, testConnection, and registry sync', async () => {
    const presetCheck = validateByokDraft({
      presetId: 'anthropic',
      displayName: 'My Claude',
      baseUrl: 'https://api.anthropic.com/v1',
      modelId: 'claude-3-7-sonnet-latest',
      apiKey: 'sk-ant-1234',
      capabilities: ['chat'],
    });
    expect(presetCheck.ok).toBe(false);
    if (!presetCheck.ok) {
      expect(presetCheck.error).toMatch(/Anthropic/i);
    }

    const customAnthropicHostCheck = validateByokDraft({
      presetId: 'custom',
      displayName: 'Custom Anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      modelId: 'claude-3-7-sonnet-latest',
      apiKey: 'sk-ant-1234',
      capabilities: ['chat'],
    });
    expect(customAnthropicHostCheck.ok).toBe(false);

    const mockFetch = vi.fn<typeof fetch>();
    const adapter = new ClientByokAdapter({ fetchImpl: mockFetch });
    const testResult = await adapter.testConnection({
      presetId: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      modelId: 'claude-3-7-sonnet-latest',
      apiKey: 'sk-ant-1234',
    });
    expect(testResult.healthy).toBe(false);
    expect(testResult.detail).toMatch(/Anthropic/i);
    expect(mockFetch).not.toHaveBeenCalled();

    localStorage.setItem(
      BYOK_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'legacy-anthropic',
          presetId: 'anthropic',
          displayName: 'Legacy Claude',
          baseUrl: 'https://api.anthropic.com/v1',
          modelId: 'claude-3-7-sonnet-latest',
          apiKey: 'sk-ant-legacy',
          capabilities: ['chat'],
          enabled: true,
        },
      ]),
    );
    const registry = new ModelRegistry();
    const loadedAdapter = new ClientByokAdapter();
    loadedAdapter.syncModelsToRegistry(registry);
    expect(loadedAdapter.supportsModel(toByokRegistryModelId('legacy-anthropic'))).toBe(
      false,
    );
    expect(registry.getModel(toByokRegistryModelId('legacy-anthropic'))).toBeUndefined();
  });

  it('defers Google Gemini preset, hostnames, stored configs, and proxy slot pending eligibility review', async () => {
    const presetCheck = validateByokDraft({
      presetId: 'gemini',
      displayName: 'My Gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      modelId: 'gemini-2.5-flash',
      apiKey: 'AIza-test-1234',
      capabilities: ['chat'],
    });
    expect(presetCheck.ok).toBe(false);
    if (!presetCheck.ok) {
      expect(presetCheck.error).toMatch(/deferred/i);
    }

    const customHostCheck = validateByokDraft({
      presetId: 'custom',
      displayName: 'Custom Gemini Host',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      modelId: 'gemini-2.5-flash',
      apiKey: 'AIza-test-1234',
      capabilities: ['chat'],
    });
    expect(customHostCheck.ok).toBe(false);

    const mockFetch = vi.fn<typeof fetch>();
    const adapter = new ClientByokAdapter({ fetchImpl: mockFetch });
    const testResult = await adapter.testConnection({
      presetId: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      modelId: 'gemini-2.5-flash',
      apiKey: 'AIza-test-1234',
    });
    expect(testResult.healthy).toBe(false);
    expect(testResult.detail).toMatch(/deferred/i);
    expect(mockFetch).not.toHaveBeenCalled();

    localStorage.setItem(
      BYOK_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'legacy-gemini',
          presetId: 'gemini',
          displayName: 'Legacy Gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          modelId: 'gemini-2.5-flash',
          apiKey: 'AIza-legacy',
          capabilities: ['chat'],
          enabled: true,
        },
      ]),
    );
    const registry = new ModelRegistry();
    expect(registry.getModel('proxy:gemini-flash')?.availability).toBe('planned');
    registry.setProviderAvailability('server-proxy', 'active');
    expect(registry.getModel('proxy:gemini-flash')?.availability).toBe('planned');

    const loadedAdapter = new ClientByokAdapter({ fetchImpl: mockFetch });
    loadedAdapter.syncModelsToRegistry(registry);
    expect(loadedAdapter.supportsModel(toByokRegistryModelId('legacy-gemini'))).toBe(
      false,
    );
    expect(registry.getModel(toByokRegistryModelId('legacy-gemini'))).toBeUndefined();

    await expect(async () => {
      for await (const _chunk of loadedAdapter.streamChat({
        requestId: 'req-gem-blocked',
        modelId: toByokRegistryModelId('legacy-gemini'),
        isIncognito: false,
        messages: [{ role: 'user', content: 'Hi' }],
      })) {
        // drain
      }
    }).rejects.toMatchObject({
      code: 'MODEL_UNSUPPORTED',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('streams OpenAI-compatible SSE chunks and sends Bearer auth directly to provider URL', async () => {
    const config = makeSampleConfig();
    saveByokProvidersToStorage([config]);

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        createSseStream([
          'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"from Groq!"},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        },
      ),
    );

    const adapter = new ClientByokAdapter({ fetchImpl: mockFetch });
    const chunks: string[] = [];
    let finishReason: string | undefined;

    for await (const chunk of adapter.streamChat({
      requestId: 'req-1',
      modelId: toByokRegistryModelId(config.id),
      isIncognito: false,
      messages: [{ role: 'user', content: 'Say hello' }],
    })) {
      if (chunk.type === 'delta') chunks.push(chunk.text);
      if (chunk.type === 'done') finishReason = chunk.finishReason;
    }

    expect(chunks.join('')).toBe('Hello from Groq!');
    expect(finishReason).toBe('stop');
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect(url).not.toContain('/api/chat');
    expect(init?.redirect).toBe('error');
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${config.apiKey}`,
    );
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: 'llama-3.3-70b-versatile',
      stream: true,
    });
  });

  it('normalizes 429/401 errors via EferBrain and triggers Fallback Permission consent prompt', async () => {
    const config = makeSampleConfig();
    saveByokProvidersToStorage([config]);

    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const adapters = new AdapterRegistry();
    const models = new ModelRegistry();
    const byokAdapter = new ClientByokAdapter({ fetchImpl: mockFetch });
    adapters.register(new MockDemoAdapter({ chunkDelayMs: 0 }));
    adapters.register(byokAdapter);
    byokAdapter.syncModelsToRegistry(models);

    const brain = new EferBrain({
      adapterRegistry: adapters,
      modelRegistry: models,
      fallbackCoordinator: new FallbackCoordinator('ask-first'),
    });

    const events: BrainStreamEvent[] = [];
    const onFallbackConsent = vi.fn().mockResolvedValue('allow-once');

    for await (const event of brain.streamTurn({
      requestId: 'req-fallback-byok',
      modelId: toByokRegistryModelId(config.id),
      isIncognito: false,
      messages: [
        {
          id: 'm1',
          role: 'user',
          content: 'Explain closures briefly',
          timestamp: '10:00 AM',
        },
      ],
      onFallbackConsent,
    })) {
      events.push(event);
    }

    expect(onFallbackConsent).toHaveBeenCalledTimes(1);
    const consentArg = onFallbackConsent.mock.calls[0][0];
    expect(consentArg.errorCode).toBe('AUTH_ERROR');
    expect(consentArg.fromModel.id).toBe(toByokRegistryModelId(config.id));
    expect(events.some((e) => e.type === 'fallback-switched')).toBe(true);
    expect(events.some((e) => e.type === 'complete')).toBe(true);
  });

  it('runs minimal 1-token testConnection checks cleanly for OpenAI-compatible endpoints', async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Unauthorized' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const adapter = new ClientByokAdapter({ fetchImpl: mockFetch });

    const okResult = await adapter.testConnection({
      presetId: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4o-mini',
      apiKey: 'sk-test-1234',
    });
    expect(okResult.healthy).toBe(true);
    expect(okResult.detail).toContain('Connected to gpt-4o-mini');

    const failResult = await adapter.testConnection({
      presetId: 'groq',
      baseUrl: 'https://api.groq.com/openai/v1',
      modelId: 'llama-3.3-70b-versatile',
      apiKey: 'bad-key',
    });
    expect(failResult.healthy).toBe(false);
    expect(failResult.detail).toContain('HTTP 401');
    expect(failResult.detail).not.toContain('bad-key');
    expect(mockFetch.mock.calls[0][1]?.redirect).toBe('error');
    expect(mockFetch.mock.calls[1][1]?.redirect).toBe('error');
  });

  it('rejects truncated OpenAI-compatible SSE streams and mid-stream read errors instead of emitting stop', async () => {
    const openAiConfig = makeSampleConfig({ id: 'trunc-openai' });
    saveByokProvidersToStorage([openAiConfig]);

    const truncatedOpenAiFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        createSseStream([
          'data: {"choices":[{"delta":{"content":"Partial..."}}]}\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );
    const openAiAdapter = new ClientByokAdapter({ fetchImpl: truncatedOpenAiFetch });

    await expect(async () => {
      for await (const _chunk of openAiAdapter.streamChat({
        requestId: 'req-trunc-oai',
        modelId: toByokRegistryModelId(openAiConfig.id),
        isIncognito: false,
        messages: [{ role: 'user', content: 'Hi' }],
      })) {
        // drain
      }
    }).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      fallbackEligible: true,
    });

    const readErrorStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"Chunk 1"}}]}\n\n',
          ),
        );
        controller.error(new TypeError('network error'));
      },
    });
    const readErrFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(readErrorStream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const readErrAdapter = new ClientByokAdapter({ fetchImpl: readErrFetch });

    await expect(async () => {
      for await (const _chunk of readErrAdapter.streamChat({
        requestId: 'req-read-err',
        modelId: toByokRegistryModelId(openAiConfig.id),
        isIncognito: false,
        messages: [{ role: 'user', content: 'Hi' }],
      })) {
        // drain
      }
    }).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      fallbackEligible: true,
    });

    const trailingFrameFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        createSseStream([
          'data: {"choices":[{"delta":{"content":"Buffered"}}]}\n\n',
          'data: [DONE]',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      ),
    );
    const trailingAdapter = new ClientByokAdapter({ fetchImpl: trailingFrameFetch });
    const chunks = [];
    for await (const chunk of trailingAdapter.streamChat({
      requestId: 'req-trailing',
      modelId: toByokRegistryModelId(openAiConfig.id),
      isIncognito: false,
      messages: [{ role: 'user', content: 'Hi' }],
    })) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([
      { type: 'delta', text: 'Buffered' },
      { type: 'done', finishReason: 'stop' },
    ]);

    expect(
      validateByokDraft({
        presetId: 'custom',
        displayName: 'Trailing Dot Gemini',
        baseUrl: 'https://generativelanguage.googleapis.com./v1beta',
        modelId: 'gemini-2.5-flash',
        apiKey: 'AIza-example-key',
        capabilities: ['chat'],
      }),
    ).toMatchObject({ ok: false });

    expect(
      validateByokDraft({
        presetId: 'custom',
        displayName: 'Trailing Dot Anthropic',
        baseUrl: 'https://api.anthropic.com./v1',
        modelId: 'claude-3-7-sonnet-latest',
        apiKey: 'sk-ant-example-key',
        capabilities: ['chat'],
      }),
    ).toMatchObject({ ok: false });

    const oversizedChunk = 'data: ' + 'x'.repeat(1_100_000);
    const oversizedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(createSseStream([oversizedChunk]), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const boundedAdapter = new ClientByokAdapter({ fetchImpl: oversizedFetch });
    await expect(async () => {
      for await (const _chunk of boundedAdapter.streamChat({
        requestId: 'req-oversized-sse',
        modelId: toByokRegistryModelId(openAiConfig.id),
        isIncognito: false,
        messages: [{ role: 'user', content: 'Hi' }],
      })) {
        // drain
      }
    }).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      message: expect.stringMatching(/buffer limit/i),
    });
  });
});
