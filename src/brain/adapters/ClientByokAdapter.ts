import { NormalizedBrainError, normalizeProviderError } from '../errors';
import type { ModelRegistry } from '../modelRegistry';
import type {
  BrainRequest,
  ModelCapabilities,
  ModelDescriptor,
  ProviderHealthStatus,
  ProviderRawChunk,
} from '../types';
import type { ProviderAdapter } from './ProviderAdapter';

export const BYOK_STORAGE_KEY = 'efer-byok-providers-v1';
export const BYOK_CREDENTIALS_STORAGE_KEY = 'efer-byok-credentials-v1';
export const CLIENT_BYOK_PROVIDER_ID = 'client-byok';
export const CLIENT_BYOK_MODEL_PREFIX = 'byok:';

export type ByokCapabilityTag =
  | 'chat'
  | 'code'
  | 'think'
  | 'image'
  | 'video'
  | 'audio';

export const BYOK_CAPABILITY_OPTIONS: Array<{
  id: ByokCapabilityTag;
  label: string;
  supportedInBrowserAdapter: boolean;
}> = [
  { id: 'chat', label: 'Chat', supportedInBrowserAdapter: true },
  { id: 'code', label: 'Code', supportedInBrowserAdapter: true },
  { id: 'think', label: 'Think', supportedInBrowserAdapter: true },
  { id: 'image', label: 'Image', supportedInBrowserAdapter: false },
  { id: 'video', label: 'Video', supportedInBrowserAdapter: false },
  { id: 'audio', label: 'Audio', supportedInBrowserAdapter: false },
];

export type ByokPresetId =
  | 'openai'
  | 'groq'
  | 'openrouter'
  | 'anthropic'
  | 'deepseek'
  | 'together'
  | 'fal'
  | 'custom';


export interface ByokPresetDefinition {
  id: ByokPresetId;
  label: string;
  defaultBaseUrl: string;
  defaultModelPlaceholder: string;
  supportedInBrowser: boolean;
}

export const BYOK_PRESETS: ByokPresetDefinition[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModelPlaceholder: 'gpt-4o-mini',
    supportedInBrowser: true,
  },
  {
    id: 'groq',
    label: 'Groq',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    defaultModelPlaceholder: 'llama-3.3-70b-versatile',
    supportedInBrowser: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModelPlaceholder: 'openai/gpt-4o-mini',
    supportedInBrowser: true,
  },
  {
    id: 'anthropic',
    label: 'Anthropic (Unsupported in browser)',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModelPlaceholder: 'claude-3-7-sonnet-latest',
    supportedInBrowser: false,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModelPlaceholder: 'deepseek-chat',
    supportedInBrowser: true,
  },
  {
    id: 'together',
    label: 'Together AI',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    defaultModelPlaceholder: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    supportedInBrowser: true,
  },
  {
    id: 'fal',
    label: 'Fal.ai',
    defaultBaseUrl: 'https://api.fal.ai/v1',
    defaultModelPlaceholder: 'fal-ai/any-llm',
    supportedInBrowser: true,
  },
  {
    id: 'custom',
    label: 'Custom / Other',
    defaultBaseUrl: '',
    defaultModelPlaceholder: 'custom-model-id',
    supportedInBrowser: true,
  },
];

export interface ByokProviderConfig {
  id: string;
  presetId: ByokPresetId;
  displayName: string;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  capabilities: ByokCapabilityTag[];
  enabled: boolean;
  rememberKeyOnDevice?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ByokProviderDraft {
  presetId: ByokPresetId;
  displayName: string;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  capabilities: ByokCapabilityTag[];
  enabled?: boolean;
  rememberKeyOnDevice?: boolean;
}

const VALID_PRESETS = new Set<ByokPresetId>(BYOK_PRESETS.map((p) => p.id));
const SUPPORTED_TAGS = new Set<ByokCapabilityTag>(
  BYOK_CAPABILITY_OPTIONS.filter((tag) => tag.supportedInBrowserAdapter).map(
    (tag) => tag.id,
  ),
);
const UNSAFE_CREDENTIAL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== 'undefined') {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function getDefaultSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
    if (typeof sessionStorage !== 'undefined') {
      return sessionStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function stripControlChars(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

export function maskApiKey(apiKey: string): string {
  const cleaned = apiKey.trim();
  if (!cleaned) return '••••';
  if (cleaned.length <= 4) return '••••';
  return `••••${cleaned.slice(-4)}`;
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

export function normalizeByokBaseUrl(rawUrl: string): string {
  const trimmed = stripControlChars(rawUrl).replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Base URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Please enter a valid http:// or https:// Base URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL must use http: or https:.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Base URL must not contain embedded credentials.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Base URL must not include query parameters or fragments.');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === 'generativelanguage.googleapis.com') {
    throw new Error('Google Gemini integration is currently disabled.');
  }
  if (
    hostname === '0.0.0.0' ||
    hostname.startsWith('169.254.') ||
    hostname.startsWith('[fe80:') ||
    hostname.startsWith('fe80:') ||
    hostname === '[fd00:ec2::254]' ||
    hostname === 'fd00:ec2::254' ||
    hostname === 'metadata.google.internal' ||
    hostname === 'metadata'
  ) {
    throw new Error('Link-local and metadata endpoints are not allowed.');
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(hostname)) {
    throw new Error('Remote endpoints must use https:// (http:// is allowed only for localhost/127.0.0.1).');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function isAnthropicBrowserUnsupported(
  presetId: ByokPresetId,
  baseUrl: string,
): boolean {
  if (presetId === 'anthropic') return true;
  try {
    const parsed = new URL(baseUrl);
    return parsed.hostname.toLowerCase() === 'api.anthropic.com';
  } catch {
    return false;
  }
}

export const ANTHROPIC_BROWSER_UNSUPPORTED_ERROR =
  'Direct Anthropic Messages API is not supported in browser BYOK yet. Use an OpenAI-compatible gateway with "Custom / Other".';

export function buildOpenAiChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) {
    return clean;
  }
  return `${clean}/chat/completions`;
}

export function sanitizeCapabilityTags(
  rawTags: unknown,
): ByokCapabilityTag[] {
  if (!Array.isArray(rawTags)) return ['chat'];
  const unique: ByokCapabilityTag[] = [];
  for (const tag of rawTags) {
    if (
      typeof tag === 'string' &&
      SUPPORTED_TAGS.has(tag as ByokCapabilityTag) &&
      !unique.includes(tag as ByokCapabilityTag)
    ) {
      unique.push(tag as ByokCapabilityTag);
    }
  }
  return unique.length > 0 ? unique : ['chat'];
}

export function mapTagsToModelCapabilities(
  tags: ByokCapabilityTag[],
): ModelCapabilities {
  const set = new Set(sanitizeCapabilityTags(tags));
  return {
    chat: set.has('chat'),
    streaming: true,
    code: set.has('code'),
    reasoning: set.has('think'),
    vision: false,
    localExecution: false,
    image: false,
    video: false,
    audio: false,
  };
}

export function toByokRegistryModelId(configId: string): string {
  return `${CLIENT_BYOK_MODEL_PREFIX}${configId}`;
}

export function configToModelDescriptor(
  config: ByokProviderConfig,
): ModelDescriptor {
  const presetLabel =
    BYOK_PRESETS.find((p) => p.id === config.presetId)?.label ?? 'Custom API';
  const hasKey = config.apiKey.trim().length > 0;
  const unsupported = isAnthropicBrowserUnsupported(config.presetId, config.baseUrl);
  return {
    id: toByokRegistryModelId(config.id),
    providerId: CLIENT_BYOK_PROVIDER_ID,
    displayName: config.displayName,
    shortDescription: `${presetLabel} · ${config.modelId} (Browser BYOK)`,
    capabilities: mapTagsToModelCapabilities(config.capabilities),
    contextWindowTokens: 32768,
    privacyTier: 'byok-browser',
    availability: !unsupported && config.enabled && hasKey ? 'active' : 'disabled',
  };
}

export function validateByokDraft(
  draft: ByokProviderDraft,
): { ok: true; normalizedBaseUrl: string; cleanName: string; cleanModelId: string; cleanApiKey: string; tags: ByokCapabilityTag[] } | { ok: false; error: string } {
  if (draft.presetId === 'anthropic') {
    return { ok: false, error: ANTHROPIC_BROWSER_UNSUPPORTED_ERROR };
  }

  const cleanName = stripControlChars(draft.displayName).slice(0, 80);
  if (!cleanName) {
    return { ok: false, error: 'Display name is required (e.g., "My Groq Key").' };
  }

  let normalizedBaseUrl: string;
  try {
    normalizedBaseUrl = normalizeByokBaseUrl(draft.baseUrl);
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error
          ? err.message
          : 'Please enter a valid Base URL.',
    };
  }

  if (isAnthropicBrowserUnsupported(draft.presetId, normalizedBaseUrl)) {
    return { ok: false, error: ANTHROPIC_BROWSER_UNSUPPORTED_ERROR };
  }

  const cleanModelId = stripControlChars(draft.modelId).slice(0, 160);
  if (!cleanModelId) {
    return { ok: false, error: 'Model ID is required (e.g., llama-3.3-70b-versatile).' };
  }

  const cleanApiKey = stripControlChars(draft.apiKey).slice(0, 512);
  if (!cleanApiKey) {
    return { ok: false, error: 'API key is required.' };
  }

  const tags = sanitizeCapabilityTags(draft.capabilities);
  return {
    ok: true,
    normalizedBaseUrl,
    cleanName,
    cleanModelId,
    cleanApiKey,
    tags,
  };
}

function readCredentialMap(storage: Storage | null): Record<string, string> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(BYOK_CREDENTIALS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        !key ||
        key.length > 128 ||
        UNSAFE_CREDENTIAL_KEYS.has(key) ||
        typeof value !== 'string'
      ) {
        continue;
      }
      const cleanKey = stripControlChars(value).slice(0, 512);
      if (cleanKey) {
        map[key] = cleanKey;
      }
    }
    return map;
  } catch {
    return {};
  }
}

function readStorageValue(storage: Storage | null, key: string): { ok: boolean; value: string | null } {
  if (!storage) return { ok: true, value: null };
  try {
    return { ok: true, value: storage.getItem(key) };
  } catch {
    return { ok: false, value: null };
  }
}

function restoreStorageValue(storage: Storage | null, key: string, value: string | null): void {
  if (!storage) return;
  try {
    if (value === null) storage.removeItem(key);
    else storage.setItem(key, value);
  } catch {
    // Best-effort rollback; the original legacy config is retained until migration verifies.
  }
}

function writeCredentialMap(
  storage: Storage | null,
  map: Record<string, string>,
): boolean {
  if (!storage) return Object.keys(map).length === 0;
  try {
    if (Object.keys(map).length === 0) {
      storage.removeItem(BYOK_CREDENTIALS_STORAGE_KEY);
    } else {
      storage.setItem(BYOK_CREDENTIALS_STORAGE_KEY, JSON.stringify(map));
    }
    const raw = storage.getItem(BYOK_CREDENTIALS_STORAGE_KEY);
    const actual = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) return false;
    const expectedEntries = Object.entries(map);
    return Object.keys(actual).length === expectedEntries.length &&
      expectedEntries.every(([key, value]) => actual[key] === value);
  } catch {
    return false;
  }
}

function sanitizeStoredConfig(
  raw: unknown,
  sessionCreds: Record<string, string>,
  persistentCreds: Record<string, string>,
): { config: ByokProviderConfig; hadLegacyKey: boolean } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const hadLegacyKey = Object.prototype.hasOwnProperty.call(candidate, 'apiKey');
  const id = typeof candidate.id === 'string' ? stripControlChars(candidate.id) : '';
  const presetRaw = typeof candidate.presetId === 'string' ? candidate.presetId : 'custom';
  const presetId: ByokPresetId = VALID_PRESETS.has(presetRaw as ByokPresetId)
    ? (presetRaw as ByokPresetId)
    : 'custom';
  const displayName =
    typeof candidate.displayName === 'string'
      ? stripControlChars(candidate.displayName).slice(0, 80)
      : '';
  const modelId =
    typeof candidate.modelId === 'string'
      ? stripControlChars(candidate.modelId).slice(0, 160)
      : '';
  const baseUrlRaw =
    typeof candidate.baseUrl === 'string' ? candidate.baseUrl : '';

  if (!id || UNSAFE_CREDENTIAL_KEYS.has(id) || !displayName || !modelId) {
    return null;
  }

  let baseUrl: string;
  try {
    baseUrl = normalizeByokBaseUrl(baseUrlRaw);
  } catch {
    return null;
  }

  const rememberKeyOnDevice = candidate.rememberKeyOnDevice === true;
  const legacyKey =
    typeof candidate.apiKey === 'string'
      ? stripControlChars(candidate.apiKey).slice(0, 512)
      : '';
  const separatedKey = rememberKeyOnDevice
    ? persistentCreds[id] ?? sessionCreds[id] ?? ''
    : sessionCreds[id] ?? persistentCreds[id] ?? '';
  const apiKey = separatedKey || legacyKey;
  const hasKey = apiKey.length > 0;
  const unsupported = isAnthropicBrowserUnsupported(presetId, baseUrl);

  return {
    hadLegacyKey,
    config: {
      id,
      presetId,
      displayName,
      baseUrl,
      modelId,
      apiKey,
      capabilities: sanitizeCapabilityTags(candidate.capabilities),
      enabled: !unsupported && hasKey && candidate.enabled !== false,
      rememberKeyOnDevice:
        rememberKeyOnDevice || Boolean(persistentCreds[id] && !sessionCreds[id]),
      createdAt:
        typeof candidate.createdAt === 'string'
          ? candidate.createdAt
          : new Date().toISOString(),
      updatedAt:
        typeof candidate.updatedAt === 'string'
          ? candidate.updatedAt
          : new Date().toISOString(),
    },
  };
}

export function loadByokProvidersFromStorage(
  configStorage: Storage | null = getDefaultStorage(),
  sessionCredentialStorage: Storage | null = getDefaultSessionStorage(),
  persistentCredentialStorage: Storage | null = getDefaultStorage(),
): ByokProviderConfig[] {
  if (!configStorage) return [];
  try {
    const raw = configStorage.getItem(BYOK_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const sessionCreds = readCredentialMap(sessionCredentialStorage);
    const persistentCreds = readCredentialMap(persistentCredentialStorage);
    const items: ByokProviderConfig[] = [];
    let needsMigration = false;
    for (const entry of parsed.slice(0, 50)) {
      if (
        typeof entry === 'object' &&
        entry !== null &&
        Object.prototype.hasOwnProperty.call(entry, 'apiKey')
      ) {
        needsMigration = true;
      }
      const result = sanitizeStoredConfig(entry, sessionCreds, persistentCreds);
      if (result) {
        if (result.hadLegacyKey) {
          needsMigration = true;
        }
        items.push(result.config);
      }
    }
    if (needsMigration) {
      saveByokProvidersToStorage(
        items,
        configStorage,
        sessionCredentialStorage,
        persistentCredentialStorage,
      );
    }
    return items;
  } catch {
    return [];
  }
}

export function saveByokProvidersToStorage(
  providers: ByokProviderConfig[],
  configStorage: Storage | null = getDefaultStorage(),
  sessionCredentialStorage: Storage | null = getDefaultSessionStorage(),
  persistentCredentialStorage: Storage | null = getDefaultStorage(),
): boolean {
  if (!configStorage) return false;

  const sessionCreds: Record<string, string> = {};
  const persistentCreds: Record<string, string> = {};
  const configOnlyRecords = providers.slice(0, 50).map((provider) => {
    const cleanKey = stripControlChars(provider.apiKey).slice(0, 512);
    const remember = provider.rememberKeyOnDevice === true;
    if (cleanKey && !UNSAFE_CREDENTIAL_KEYS.has(provider.id)) {
      if (remember) persistentCreds[provider.id] = cleanKey;
      else sessionCreds[provider.id] = cleanKey;
    }
    return {
      id: provider.id,
      presetId: provider.presetId,
      displayName: provider.displayName,
      baseUrl: provider.baseUrl,
      modelId: provider.modelId,
      capabilities: provider.capabilities,
      enabled: cleanKey.length > 0 && provider.enabled,
      rememberKeyOnDevice: remember,
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
    };
  });

  const previousConfig = readStorageValue(configStorage, BYOK_STORAGE_KEY);
  const previousSession = readStorageValue(sessionCredentialStorage, BYOK_CREDENTIALS_STORAGE_KEY);
  const previousPersistent = readStorageValue(persistentCredentialStorage, BYOK_CREDENTIALS_STORAGE_KEY);
  if (!previousConfig.ok || !previousSession.ok || !previousPersistent.ok) return false;

  const rollbackCredentials = () => {
    restoreStorageValue(sessionCredentialStorage, BYOK_CREDENTIALS_STORAGE_KEY, previousSession.value);
    restoreStorageValue(persistentCredentialStorage, BYOK_CREDENTIALS_STORAGE_KEY, previousPersistent.value);
  };

  if (!writeCredentialMap(sessionCredentialStorage, sessionCreds)) {
    rollbackCredentials();
    return false;
  }
  if (!writeCredentialMap(persistentCredentialStorage, persistentCreds)) {
    rollbackCredentials();
    return false;
  }

  const serializedConfig = configOnlyRecords.length > 0 ? JSON.stringify(configOnlyRecords) : null;
  try {
    if (serializedConfig === null) configStorage.removeItem(BYOK_STORAGE_KEY);
    else configStorage.setItem(BYOK_STORAGE_KEY, serializedConfig);
    const actualConfig = configStorage.getItem(BYOK_STORAGE_KEY);
    if (actualConfig !== serializedConfig) throw new Error('BYOK config read-back verification failed.');
    return true;
  } catch {
    restoreStorageValue(configStorage, BYOK_STORAGE_KEY, previousConfig.value);
    rollbackCredentials();
    return false;
  }
}

export function clearByokCredentialsFromStorage(
  sessionCredentialStorage: Storage | null = getDefaultSessionStorage(),
  persistentCredentialStorage: Storage | null = getDefaultStorage(),
): void {
  writeCredentialMap(sessionCredentialStorage, {});
  writeCredentialMap(persistentCredentialStorage, {});
}

export interface ClientByokAdapterOptions {
  fetchImpl?: typeof fetch;
  storage?: Storage | null;
  sessionStorage?: Storage | null;
  providers?: ByokProviderConfig[];
}

export interface ByokConnectionTestInput {
  presetId: ByokPresetId;
  baseUrl: string;
  modelId: string;
  apiKey: string;
}

function extractOpenAiDeltaText(payload: unknown): {
  text: string;
  finishReason?: 'stop' | 'length';
} {
  if (typeof payload !== 'object' || payload === null) {
    return { text: '' };
  }
  const obj = payload as {
    choices?: Array<{
      finish_reason?: string | null;
      delta?: { content?: string | null };
      message?: { content?: string | null };
      text?: string | null;
    }>;
  };
  const choice = obj.choices?.[0];
  if (!choice) return { text: '' };
  const text =
    (typeof choice.delta?.content === 'string' ? choice.delta.content : '') ||
    (typeof choice.message?.content === 'string' ? choice.message.content : '') ||
    (typeof choice.text === 'string' ? choice.text : '');
  const finishReason =
    choice.finish_reason === 'length'
      ? 'length'
      : choice.finish_reason
        ? 'stop'
        : undefined;
  return { text, finishReason };
}

export class ClientByokAdapter implements ProviderAdapter {
  readonly id = CLIENT_BYOK_PROVIDER_ID;
  readonly displayName = 'Custom APIs (BYOK)';
  readonly isMock = false;

  private readonly fetchImpl: typeof fetch;
  private readonly storage: Storage | null;
  private readonly sessionCredStorage: Storage | null;
  private staticProviders: ByokProviderConfig[] | null;

  constructor(options: ClientByokAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.storage =
      options.storage !== undefined ? options.storage : getDefaultStorage();
    this.sessionCredStorage =
      options.sessionStorage !== undefined
        ? options.sessionStorage
        : getDefaultSessionStorage();
    this.staticProviders = options.providers ?? null;
  }

  getProviders(): ByokProviderConfig[] {
    if (this.staticProviders !== null) {
      return this.staticProviders;
    }
    return loadByokProvidersFromStorage(
      this.storage,
      this.sessionCredStorage,
      this.storage,
    );
  }

  setProviders(providers: ByokProviderConfig[]): void {
    this.staticProviders = providers;
    saveByokProvidersToStorage(
      providers,
      this.storage,
      this.sessionCredStorage,
      this.storage,
    );
  }

  findProviderForModel(registryModelId: string): ByokProviderConfig | undefined {
    if (!registryModelId.startsWith(CLIENT_BYOK_MODEL_PREFIX)) {
      return undefined;
    }
    const configId = registryModelId.slice(CLIENT_BYOK_MODEL_PREFIX.length);
    return this.getProviders().find((item) => item.id === configId);
  }

  supportsModel(modelId: string): boolean {
    if (!modelId.startsWith(CLIENT_BYOK_MODEL_PREFIX)) return false;
    const provider = this.findProviderForModel(modelId);
    return Boolean(
      provider &&
        provider.enabled &&
        provider.apiKey.trim().length > 0 &&
        !isAnthropicBrowserUnsupported(provider.presetId, provider.baseUrl),
    );
  }

  syncModelsToRegistry(registry: ModelRegistry): void {
    for (const existing of registry.listModels()) {
      if (existing.providerId === this.id) {
        registry.removeModel(existing.id);
      }
    }
    for (const provider of this.getProviders()) {
      if (
        provider.enabled &&
        provider.apiKey.trim().length > 0 &&
        !isAnthropicBrowserUnsupported(provider.presetId, provider.baseUrl)
      ) {
        registry.upsertModel(configToModelDescriptor(provider));
      }
    }
  }

  async checkHealth(): Promise<ProviderHealthStatus> {
    const enabledCount = this.getProviders().filter(
      (p) =>
        p.enabled &&
        p.apiKey.trim().length > 0 &&
        !isAnthropicBrowserUnsupported(p.presetId, p.baseUrl),
    ).length;
    return {
      providerId: this.id,
      healthy: enabledCount > 0,
      detail:
        enabledCount > 0
          ? `${enabledCount} custom browser BYOK model${enabledCount === 1 ? '' : 's'} active.`
          : 'No active custom browser BYOK APIs configured.',
    };
  }

  async testConnection(
    input: ByokConnectionTestInput,
    callerSignal?: AbortSignal,
  ): Promise<ProviderHealthStatus> {
    if (input.presetId === 'anthropic') {
      return {
        providerId: this.id,
        healthy: false,
        detail: ANTHROPIC_BROWSER_UNSUPPORTED_ERROR,
      };
    }

    let normalizedUrl: string;
    try {
      normalizedUrl = normalizeByokBaseUrl(input.baseUrl);
    } catch (err) {
      return {
        providerId: this.id,
        healthy: false,
        detail:
          err instanceof Error ? err.message : 'Invalid Base URL.',
      };
    }

    if (isAnthropicBrowserUnsupported(input.presetId, normalizedUrl)) {
      return {
        providerId: this.id,
        healthy: false,
        detail: ANTHROPIC_BROWSER_UNSUPPORTED_ERROR,
      };
    }

    const cleanModel = stripControlChars(input.modelId);
    const cleanKey = stripControlChars(input.apiKey);

    if (!cleanModel) {
      return {
        providerId: this.id,
        healthy: false,
        detail: 'Model ID is required before testing.',
      };
    }
    if (!cleanKey) {
      return {
        providerId: this.id,
        healthy: false,
        detail: 'API key is required before testing.',
      };
    }

    const timeoutController = new AbortController();
    const timeoutId = globalThis.setTimeout(() => timeoutController.abort(), 15000);
    const onCallerAbort = () => timeoutController.abort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      const url = buildOpenAiChatCompletionsUrl(normalizedUrl);
      const response = await this.fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cleanKey}`,
        },
        body: JSON.stringify({
          model: cleanModel,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          stream: false,
        }),
        signal: timeoutController.signal,
      });

      if (!response.ok) {
        const normalized = normalizeProviderError(
          Object.assign(new Error(`HTTP ${response.status}`), {
            status: response.status,
          }),
          { providerId: this.id, modelId: cleanModel },
        );
        return {
          providerId: this.id,
          healthy: false,
          detail: `HTTP ${response.status}: ${normalized.message}`,
        };
      }

      return {
        providerId: this.id,
        healthy: true,
        detail: `Connected to ${cleanModel} via an OpenAI-compatible endpoint.`,
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return {
          providerId: this.id,
          healthy: false,
          detail: callerSignal?.aborted
            ? 'Connection test cancelled.'
            : 'Connection test timed out after 15 seconds.',
        };
      }
      return {
        providerId: this.id,
        healthy: false,
        detail:
          'Unable to reach endpoint directly from the browser (check Base URL, network, or provider CORS settings).',
      };
    } finally {
      globalThis.clearTimeout(timeoutId);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  async *streamChat(request: BrainRequest): AsyncIterable<ProviderRawChunk> {
    const config = this.findProviderForModel(request.modelId);
    if (
      !config ||
      !config.enabled ||
      !config.apiKey.trim() ||
      isAnthropicBrowserUnsupported(config.presetId, config.baseUrl)
    ) {
      throw new NormalizedBrainError({
        code: 'MODEL_UNSUPPORTED',
        message:
          config && isAnthropicBrowserUnsupported(config.presetId, config.baseUrl)
            ? ANTHROPIC_BROWSER_UNSUPPORTED_ERROR
            : 'Custom BYOK provider is missing an API key or is disabled.',
        providerId: this.id,
        modelId: request.modelId,
        retryable: false,
        fallbackEligible: true,
      });
    }

    yield* this.streamOpenAiCompatible(config, request);
  }

  private async *streamOpenAiCompatible(
    config: ByokProviderConfig,
    request: BrainRequest,
  ): AsyncIterable<ProviderRawChunk> {
    const endpoint = buildOpenAiChatCompletionsUrl(config.baseUrl);

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.modelId,
          stream: true,
          messages: request.messages.map((m) => ({
            role: m.role,
            content: m.content,
          })),
          ...(typeof request.maxOutputTokens === 'number'
            ? { max_tokens: request.maxOutputTokens }
            : {}),
          ...(typeof request.temperature === 'number'
            ? { temperature: request.temperature }
            : {}),
        }),
        signal: request.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      throw new NormalizedBrainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: `Could not reach ${config.displayName} endpoint from the browser.`,
        providerId: this.id,
        modelId: request.modelId,
        retryable: true,
        fallbackEligible: true,
      });
    }

    if (!response.ok) {
      throw Object.assign(new Error(`BYOK HTTP ${response.status}`), {
        status: response.status,
      });
    }

    const contentType = response.headers?.get('content-type') ?? '';
    if (!response.body || contentType.includes('application/json')) {
      const payload = (await response.json()) as unknown;
      const { text, finishReason } = extractOpenAiDeltaText(payload);
      if (text) {
        yield { type: 'delta', text };
      }
      yield { type: 'done', finishReason: finishReason ?? 'stop' };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finishReason: 'stop' | 'length' = 'stop';
    let sawDone = false;
    let sawFinishReason = false;

    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const parseOpenAiLine = (
      rawLine: string,
    ): { isDone?: boolean; text?: string; finishReason?: 'stop' | 'length' } | null => {
      const line = rawLine.trim();
      if (!line || line.startsWith(':') || !line.startsWith('data:')) {
        return null;
      }
      const data = line.slice(5).trim();
      if (data === '[DONE]') {
        return { isDone: true };
      }
      try {
        const parsed = JSON.parse(data) as { error?: { message?: string } };
        if (parsed.error) {
          throw new NormalizedBrainError({
            code: 'PROVIDER_UNAVAILABLE',
            message: `${config.displayName} returned a streaming error.`,
            providerId: this.id,
            modelId: request.modelId,
            retryable: true,
            fallbackEligible: true,
          });
        }
        const extracted = extractOpenAiDeltaText(parsed);
        return {
          text: extracted.text || undefined,
          finishReason: extracted.finishReason,
        };
      } catch (parseErr) {
        if (parseErr instanceof NormalizedBrainError) {
          throw parseErr;
        }
        return null;
      }
    };

    try {
      while (true) {
        if (request.signal?.aborted) {
          throw new DOMException('The operation was aborted.', 'AbortError');
        }
        let readResult: ReadableStreamReadResult<Uint8Array>;
        try {
          readResult = await reader.read();
        } catch (readErr) {
          if (
            request.signal?.aborted ||
            (readErr instanceof DOMException && readErr.name === 'AbortError')
          ) {
            throw new DOMException('The operation was aborted.', 'AbortError');
          }
          throw new NormalizedBrainError({
            code: 'PROVIDER_UNAVAILABLE',
            message: `${config.displayName} stream was interrupted before completing.`,
            providerId: this.id,
            modelId: request.modelId,
            retryable: true,
            fallbackEligible: true,
          });
        }

        const { done, value } = readResult;
        if (done) {
          buffer += decoder.decode();
          break;
        }
        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const item = parseOpenAiLine(rawLine);
          if (!item) continue;
          if (item.isDone) {
            sawDone = true;
            yield { type: 'done', finishReason };
            return;
          }
          if (item.finishReason) {
            finishReason = item.finishReason;
            sawFinishReason = true;
          }
          if (item.text) {
            yield { type: 'delta', text: item.text };
          }
        }
      }

      if (buffer.trim().length > 0) {
        for (const rawLine of buffer.split('\n')) {
          const item = parseOpenAiLine(rawLine);
          if (!item) continue;
          if (item.isDone) {
            sawDone = true;
            yield { type: 'done', finishReason };
            return;
          }
          if (item.finishReason) {
            finishReason = item.finishReason;
            sawFinishReason = true;
          }
          if (item.text) {
            yield { type: 'delta', text: item.text };
          }
        }
      }
    } finally {
      request.signal?.removeEventListener('abort', onAbort);
      reader.releaseLock();
    }

    if (request.signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    if (!sawDone && !sawFinishReason) {
      throw new NormalizedBrainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: `${config.displayName} stream ended unexpectedly before completion.`,
        providerId: this.id,
        modelId: request.modelId,
        retryable: true,
        fallbackEligible: true,
      });
    }

    yield { type: 'done', finishReason };
  }


}
