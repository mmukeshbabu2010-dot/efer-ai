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
const MAX_BYOK_SSE_BUFFER_CHARS = 1_048_576;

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
  | 'gemini'
  | 'groq'
  | 'openrouter'
  | 'anthropic'
  | 'deepseek'
  | 'together'
  | 'fal'
  | 'custom';

export type ByokProtocol = 'openai-compatible' | 'gemini';

export interface ByokPresetDefinition {
  id: ByokPresetId;
  label: string;
  defaultBaseUrl: string;
  defaultModelPlaceholder: string;
  protocol: ByokProtocol;
  supportedInBrowser: boolean;
}

export const BYOK_PRESETS: ByokPresetDefinition[] = [
  {
    id: 'openai',
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModelPlaceholder: 'gpt-4o-mini',
    protocol: 'openai-compatible',
    supportedInBrowser: true,
  },
  {
    id: 'gemini',
    label: 'Google Gemini (Deferred — terms review)',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModelPlaceholder: 'gemini-2.5-flash',
    protocol: 'gemini',
    supportedInBrowser: false,
  },
  {
    id: 'groq',
    label: 'Groq',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    defaultModelPlaceholder: 'llama-3.3-70b-versatile',
    protocol: 'openai-compatible',
    supportedInBrowser: true,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModelPlaceholder: 'openai/gpt-4o-mini',
    protocol: 'openai-compatible',
    supportedInBrowser: true,
  },
  {
    id: 'anthropic',
    label: 'Anthropic (Unsupported in browser)',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModelPlaceholder: 'claude-3-7-sonnet-latest',
    protocol: 'openai-compatible',
    supportedInBrowser: false,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com/v1',
    defaultModelPlaceholder: 'deepseek-chat',
    protocol: 'openai-compatible',
    supportedInBrowser: true,
  },
  {
    id: 'together',
    label: 'Together AI',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    defaultModelPlaceholder: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    protocol: 'openai-compatible',
    supportedInBrowser: true,
  },
  {
    id: 'fal',
    label: 'Fal.ai',
    defaultBaseUrl: 'https://api.fal.ai/v1',
    defaultModelPlaceholder: 'fal-ai/any-llm',
    protocol: 'openai-compatible',
    supportedInBrowser: true,
  },
  {
    id: 'custom',
    label: 'Custom / Other',
    defaultBaseUrl: '',
    defaultModelPlaceholder: 'custom-model-id',
    protocol: 'openai-compatible',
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

function stripHostBracketsAndDots(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.+$/, '');
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = stripHostBracketsAndDots(hostname);
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1'
  );
}

function isBlockedByokHost(hostname: string): boolean {
  const normalized = stripHostBracketsAndDots(hostname);
  return (
    normalized === '0.0.0.0' ||
    normalized === '::' ||
    normalized === '::ffff:0:0' ||
    normalized === '::ffff:0.0.0.0' ||
    normalized.startsWith('169.254.') ||
    normalized.startsWith('::ffff:a9fe:') ||
    normalized.startsWith('::ffff:169.254.') ||
    /^fe[89ab][0-9a-f]:/.test(normalized) ||
    normalized === 'fd00:ec2::254' ||
    normalized === 'metadata.google.internal' ||
    normalized === 'metadata' ||
    normalized === 'metadata.azure.internal' ||
    normalized === 'instance-data'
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
  if (isBlockedByokHost(hostname)) {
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
    return stripHostBracketsAndDots(parsed.hostname) === 'api.anthropic.com';
  } catch {
    return false;
  }
}

export function isGeminiBrowserDeferred(
  presetId: ByokPresetId,
  baseUrl: string,
): boolean {
  if (presetId === 'gemini') return true;
  try {
    const parsed = new URL(baseUrl);
    return (
      stripHostBracketsAndDots(parsed.hostname) ===
      'generativelanguage.googleapis.com'
    );
  } catch {
    return false;
  }
}

export const ANTHROPIC_BROWSER_UNSUPPORTED_ERROR =
  'Direct Anthropic Messages API is not supported in browser BYOK yet. Use an OpenAI-compatible gateway with "Custom / Other".';

export const GEMINI_BROWSER_DEFERRED_ERROR =
  'Google Gemini integration is currently deferred pending age eligibility and provider terms review.';

export function getUnsupportedBrowserProviderReason(
  presetId: ByokPresetId,
  baseUrl: string,
): string | null {
  if (isAnthropicBrowserUnsupported(presetId, baseUrl)) {
    return ANTHROPIC_BROWSER_UNSUPPORTED_ERROR;
  }
  if (isGeminiBrowserDeferred(presetId, baseUrl)) {
    return GEMINI_BROWSER_DEFERRED_ERROR;
  }
  return null;
}

export function detectByokProtocol(
  presetId: ByokPresetId,
  baseUrl: string,
): ByokProtocol {
  if (presetId === 'gemini') return 'gemini';
  try {
    const parsed = new URL(baseUrl);
    if (
      stripHostBracketsAndDots(parsed.hostname) ===
      'generativelanguage.googleapis.com'
    ) {
      return 'gemini';
    }
  } catch {
    // Ignore parse errors; fallback to openai-compatible
  }
  return 'openai-compatible';
}

export function buildOpenAiChatCompletionsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions')) {
    return clean;
  }
  return `${clean}/chat/completions`;
}

export function buildGeminiEndpointUrl(
  baseUrl: string,
  modelId: string,
  stream: boolean,
): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanModel = modelId.trim().replace(/^models\//i, '');
  const action = stream ? 'streamGenerateContent?alt=sse' : 'generateContent';
  return `${cleanBase}/models/${encodeURIComponent(cleanModel)}:${action}`;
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
  const unsupported = Boolean(
    getUnsupportedBrowserProviderReason(config.presetId, config.baseUrl),
  );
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
  if (draft.presetId === 'gemini') {
    return { ok: false, error: GEMINI_BROWSER_DEFERRED_ERROR };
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

  const unsupportedReason = getUnsupportedBrowserProviderReason(
    draft.presetId,
    normalizedBaseUrl,
  );
  if (unsupportedReason) {
    return { ok: false, error: unsupportedReason };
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

function readStorageValue(storage: Storage | null, key: string): string | null {
  if (!storage) return null;
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function restoreStorageValue(
  storage: Storage | null,
  key: string,
  previousValue: string | null,
): void {
  if (!storage) return;
  try {
    if (previousValue === null) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, previousValue);
    }
  } catch {
    // Ignore rollback failure when storage itself is unavailable
  }
}

function writeCredentialMap(
  storage: Storage | null,
  map: Record<string, string>,
): boolean {
  const hasEntries = Object.keys(map).length > 0;
  if (!storage) {
    return !hasEntries;
  }
  try {
    if (!hasEntries) {
      storage.removeItem(BYOK_CREDENTIALS_STORAGE_KEY);
      return storage.getItem(BYOK_CREDENTIALS_STORAGE_KEY) === null;
    }
    const serialized = JSON.stringify(map);
    storage.setItem(BYOK_CREDENTIALS_STORAGE_KEY, serialized);
    return storage.getItem(BYOK_CREDENTIALS_STORAGE_KEY) === serialized;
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
  const unsupported = Boolean(
    getUnsupportedBrowserProviderReason(presetId, baseUrl),
  );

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

export const BYOK_MIGRATION_FAILED_WARNING =
  'Legacy BYOK API key migration could not write to browser credential storage. Your original configuration was preserved so no keys were lost—please back up and re-save your keys.';

export interface ByokStorageWriteOptions {
  preserveLegacyOnCredentialFailure?: boolean;
}

export interface ByokStorageWriteResult {
  ok: boolean;
  credentialsSaved: boolean;
  configSaved: boolean;
  error?: string;
}

export interface ByokLoadResult {
  providers: ByokProviderConfig[];
  migrationStatus: 'none' | 'migrated' | 'failed';
  warning?: string;
}

export function loadByokProvidersWithMigrationStatus(
  configStorage: Storage | null = getDefaultStorage(),
  sessionCredentialStorage: Storage | null = getDefaultSessionStorage(),
  persistentCredentialStorage: Storage | null = getDefaultStorage(),
): ByokLoadResult {
  if (!configStorage) {
    return { providers: [], migrationStatus: 'none' };
  }
  try {
    const raw = configStorage.getItem(BYOK_STORAGE_KEY);
    if (!raw) {
      return { providers: [], migrationStatus: 'none' };
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return { providers: [], migrationStatus: 'none' };
    }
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
      const saveResult = saveByokProvidersToStorage(
        items,
        configStorage,
        sessionCredentialStorage,
        persistentCredentialStorage,
        { preserveLegacyOnCredentialFailure: true },
      );
      if (!saveResult.ok || !saveResult.credentialsSaved || !saveResult.configSaved) {
        return {
          providers: items,
          migrationStatus: 'failed',
          warning: saveResult.error ?? BYOK_MIGRATION_FAILED_WARNING,
        };
      }
      return { providers: items, migrationStatus: 'migrated' };
    }
    return { providers: items, migrationStatus: 'none' };
  } catch {
    return { providers: [], migrationStatus: 'none' };
  }
}

export function loadByokProvidersFromStorage(
  configStorage: Storage | null = getDefaultStorage(),
  sessionCredentialStorage: Storage | null = getDefaultSessionStorage(),
  persistentCredentialStorage: Storage | null = getDefaultStorage(),
): ByokProviderConfig[] {
  return loadByokProvidersWithMigrationStatus(
    configStorage,
    sessionCredentialStorage,
    persistentCredentialStorage,
  ).providers;
}

export function saveByokProvidersToStorage(
  providers: ByokProviderConfig[],
  configStorage: Storage | null = getDefaultStorage(),
  sessionCredentialStorage: Storage | null = getDefaultSessionStorage(),
  persistentCredentialStorage: Storage | null = getDefaultStorage(),
  options: ByokStorageWriteOptions = {},
): ByokStorageWriteResult {
  const sessionCreds: Record<string, string> = {};
  const persistentCreds: Record<string, string> = {};

  const configOnlyRecords = providers.slice(0, 50).map((provider) => {
    const cleanKey = stripControlChars(provider.apiKey).slice(0, 512);
    const remember = provider.rememberKeyOnDevice === true;
    if (cleanKey && !UNSAFE_CREDENTIAL_KEYS.has(provider.id)) {
      if (remember) {
        persistentCreds[provider.id] = cleanKey;
      } else {
        sessionCreds[provider.id] = cleanKey;
      }
    }
    const unsupported = Boolean(
      getUnsupportedBrowserProviderReason(provider.presetId, provider.baseUrl),
    );
    return {
      id: provider.id,
      presetId: provider.presetId,
      displayName: provider.displayName,
      baseUrl: provider.baseUrl,
      modelId: provider.modelId,
      capabilities: provider.capabilities,
      enabled: !unsupported && cleanKey.length > 0 && provider.enabled,
      rememberKeyOnDevice: remember,
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
    };
  });

  const previousConfigRaw = readStorageValue(configStorage, BYOK_STORAGE_KEY);
  const previousSessionRaw = readStorageValue(
    sessionCredentialStorage,
    BYOK_CREDENTIALS_STORAGE_KEY,
  );
  const previousPersistentRaw = readStorageValue(
    persistentCredentialStorage,
    BYOK_CREDENTIALS_STORAGE_KEY,
  );

  // Verify separated credential writes before scrubbing/updating config storage.
  const sessionSaved = writeCredentialMap(sessionCredentialStorage, sessionCreds);
  if (!sessionSaved) {
    restoreStorageValue(
      sessionCredentialStorage,
      BYOK_CREDENTIALS_STORAGE_KEY,
      previousSessionRaw,
    );
    return {
      ok: false,
      credentialsSaved: false,
      configSaved: false,
      error: options.preserveLegacyOnCredentialFailure
        ? BYOK_MIGRATION_FAILED_WARNING
        : 'Could not write BYOK API credentials to browser session storage (quota or privacy restriction).',
    };
  }

  const persistentSaved = writeCredentialMap(
    persistentCredentialStorage,
    persistentCreds,
  );
  if (!persistentSaved) {
    restoreStorageValue(
      sessionCredentialStorage,
      BYOK_CREDENTIALS_STORAGE_KEY,
      previousSessionRaw,
    );
    restoreStorageValue(
      persistentCredentialStorage,
      BYOK_CREDENTIALS_STORAGE_KEY,
      previousPersistentRaw,
    );
    return {
      ok: false,
      credentialsSaved: false,
      configSaved: false,
      error: options.preserveLegacyOnCredentialFailure
        ? BYOK_MIGRATION_FAILED_WARNING
        : 'Could not write BYOK API credentials to browser device storage (quota or privacy restriction).',
    };
  }

  let configSaved = true;
  if (configStorage) {
    try {
      if (configOnlyRecords.length === 0) {
        configStorage.removeItem(BYOK_STORAGE_KEY);
        configSaved = configStorage.getItem(BYOK_STORAGE_KEY) === null;
      } else {
        const serialized = JSON.stringify(configOnlyRecords);
        configStorage.setItem(BYOK_STORAGE_KEY, serialized);
        configSaved = configStorage.getItem(BYOK_STORAGE_KEY) === serialized;
      }
    } catch {
      configSaved = false;
    }
  }

  if (!configSaved) {
    restoreStorageValue(configStorage, BYOK_STORAGE_KEY, previousConfigRaw);
    restoreStorageValue(
      sessionCredentialStorage,
      BYOK_CREDENTIALS_STORAGE_KEY,
      previousSessionRaw,
    );
    restoreStorageValue(
      persistentCredentialStorage,
      BYOK_CREDENTIALS_STORAGE_KEY,
      previousPersistentRaw,
    );
    return {
      ok: false,
      credentialsSaved: false,
      configSaved: false,
      error: options.preserveLegacyOnCredentialFailure
        ? BYOK_MIGRATION_FAILED_WARNING
        : 'Could not write BYOK provider configuration to browser storage.',
    };
  }

  return {
    ok: true,
    credentialsSaved: true,
    configSaved: true,
  };
}

export function clearByokCredentialsFromStorage(
  sessionCredentialStorage: Storage | null = getDefaultSessionStorage(),
  persistentCredentialStorage: Storage | null = getDefaultStorage(),
): boolean {
  const sessionCleared = writeCredentialMap(sessionCredentialStorage, {});
  const persistentCleared = writeCredentialMap(persistentCredentialStorage, {});
  return sessionCleared && persistentCleared;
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

function extractGeminiTextFromPayload(payload: unknown): {
  text: string;
  finishReason: 'stop' | 'length';
  hasFinishReason: boolean;
} {
  if (typeof payload !== 'object' || payload === null) {
    return { text: '', finishReason: 'stop', hasFinishReason: false };
  }
  const obj = payload as {
    candidates?: Array<{
      finishReason?: string;
      content?: {
        parts?: Array<{ text?: string }>;
      };
    }>;
  };
  const firstCandidate = obj.candidates?.[0];
  const parts = firstCandidate?.content?.parts ?? [];
  const text = parts
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('');
  const hasFinishReason =
    typeof firstCandidate?.finishReason === 'string' &&
    firstCandidate.finishReason.length > 0;
  const finishReason =
    firstCandidate?.finishReason === 'MAX_TOKENS' ? 'length' : 'stop';
  return { text, finishReason, hasFinishReason };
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

function buildGeminiRequestBody(
  messages: BrainRequest['messages'],
  options: { maxOutputTokens?: number; temperature?: number } = {},
) {
  const systemParts: string[] = [];
  const contents: Array<{ role: 'user' | 'model'; parts: Array<{ text: string }> }> = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.content.trim()) systemParts.push(msg.content);
      continue;
    }
    contents.push({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: msg.content }],
    });
  }

  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: 'Hello' }] });
  }

  const generationConfig: Record<string, number> = {};
  if (typeof options.maxOutputTokens === 'number') {
    generationConfig.maxOutputTokens = options.maxOutputTokens;
  }
  if (typeof options.temperature === 'number') {
    generationConfig.temperature = options.temperature;
  }

  return {
    ...(systemParts.length > 0
      ? { systemInstruction: { parts: [{ text: systemParts.join('\n\n') }] } }
      : {}),
    contents,
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };
}

export class ClientByokAdapter implements ProviderAdapter {
  readonly id = CLIENT_BYOK_PROVIDER_ID;
  readonly displayName = 'Custom APIs (BYOK)';
  readonly isMock = false;

  private readonly fetchImpl: typeof fetch;
  private readonly storage: Storage | null;
  private readonly sessionCredStorage: Storage | null;
  private staticProviders: ByokProviderConfig[] | null;
  private lastMigrationWarning: string | null = null;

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

  getLastMigrationWarning(): string | null {
    return this.lastMigrationWarning;
  }

  getProvidersWithMigrationStatus(): ByokLoadResult {
    if (this.staticProviders !== null) {
      return { providers: this.staticProviders, migrationStatus: 'none' };
    }
    const result = loadByokProvidersWithMigrationStatus(
      this.storage,
      this.sessionCredStorage,
      this.storage,
    );
    if (result.migrationStatus === 'failed' && result.warning) {
      this.lastMigrationWarning = result.warning;
    } else if (result.migrationStatus === 'migrated') {
      this.lastMigrationWarning = null;
    }
    return result;
  }

  getProviders(): ByokProviderConfig[] {
    return this.getProvidersWithMigrationStatus().providers;
  }

  setProviders(providers: ByokProviderConfig[]): ByokStorageWriteResult {
    this.staticProviders = providers;
    return saveByokProvidersToStorage(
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
        !getUnsupportedBrowserProviderReason(provider.presetId, provider.baseUrl),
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
        !getUnsupportedBrowserProviderReason(provider.presetId, provider.baseUrl)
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
        !getUnsupportedBrowserProviderReason(p.presetId, p.baseUrl),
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
    if (input.presetId === 'gemini') {
      return {
        providerId: this.id,
        healthy: false,
        detail: GEMINI_BROWSER_DEFERRED_ERROR,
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

    const unsupportedReason = getUnsupportedBrowserProviderReason(
      input.presetId,
      normalizedUrl,
    );
    if (unsupportedReason) {
      return {
        providerId: this.id,
        healthy: false,
        detail: unsupportedReason,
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

    const protocol = detectByokProtocol(input.presetId, normalizedUrl);
    const timeoutController = new AbortController();
    const timeoutId = globalThis.setTimeout(() => timeoutController.abort(), 15000);
    const onCallerAbort = () => timeoutController.abort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    try {
      let response: Response;
      if (protocol === 'gemini') {
        const url = buildGeminiEndpointUrl(normalizedUrl, cleanModel, false);
        response = await this.fetchImpl(url, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cleanKey,
          },
          body: JSON.stringify(
            buildGeminiRequestBody([{ role: 'user', content: 'ping' }], {
              maxOutputTokens: 1,
            }),
          ),
          signal: timeoutController.signal,
        });
      } else {
        const url = buildOpenAiChatCompletionsUrl(normalizedUrl);
        response = await this.fetchImpl(url, {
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
      }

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
        detail: `Connected to ${cleanModel} via ${protocol === 'gemini' ? 'Google Gemini REST' : 'OpenAI-compatible'} endpoint.`,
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
    const unsupportedReason = config
      ? getUnsupportedBrowserProviderReason(config.presetId, config.baseUrl)
      : null;
    if (
      !config ||
      !config.enabled ||
      !config.apiKey.trim() ||
      unsupportedReason
    ) {
      throw new NormalizedBrainError({
        code: 'MODEL_UNSUPPORTED',
        message:
          unsupportedReason ??
          'Custom BYOK provider is missing an API key or is disabled.',
        providerId: this.id,
        modelId: request.modelId,
        retryable: false,
        fallbackEligible: true,
      });
    }

    const protocol = detectByokProtocol(config.presetId, config.baseUrl);
    if (protocol === 'gemini') {
      yield* this.streamGemini(config, request);
      return;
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
        if (buffer.length > MAX_BYOK_SSE_BUFFER_CHARS) {
          await reader.cancel().catch(() => undefined);
          throw new NormalizedBrainError({
            code: 'PROVIDER_UNAVAILABLE',
            message: `${config.displayName} stream exceeded maximum SSE line buffer limit.`,
            providerId: this.id,
            modelId: request.modelId,
            retryable: false,
            fallbackEligible: true,
          });
        }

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

  private async *streamGemini(
    config: ByokProviderConfig,
    request: BrainRequest,
  ): AsyncIterable<ProviderRawChunk> {
    const endpoint = buildGeminiEndpointUrl(config.baseUrl, config.modelId, true);

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': config.apiKey,
        },
        body: JSON.stringify(
          buildGeminiRequestBody(request.messages, {
            maxOutputTokens: request.maxOutputTokens,
            temperature: request.temperature,
          }),
        ),
        signal: request.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      throw new NormalizedBrainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: `Could not reach ${config.displayName} Gemini REST endpoint from the browser.`,
        providerId: this.id,
        modelId: request.modelId,
        retryable: true,
        fallbackEligible: true,
      });
    }

    if (!response.ok) {
      throw Object.assign(new Error(`Gemini HTTP ${response.status}`), {
        status: response.status,
      });
    }

    const contentType = response.headers?.get('content-type') ?? '';
    if (!response.body || contentType.includes('application/json')) {
      const payload = (await response.json()) as unknown;
      const items = Array.isArray(payload) ? payload : [payload];
      let finishReason: 'stop' | 'length' = 'stop';
      for (const item of items) {
        const extracted = extractGeminiTextFromPayload(item);
        if (extracted.hasFinishReason) {
          finishReason = extracted.finishReason;
        }
        if (extracted.text) {
          yield { type: 'delta', text: extracted.text };
        }
      }
      yield { type: 'done', finishReason };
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

    const parseGeminiLine = (
      rawLine: string,
    ): {
      isDone?: boolean;
      text?: string;
      finishReason?: 'stop' | 'length';
      hasFinishReason?: boolean;
    } | null => {
      const line = rawLine.trim();
      if (!line || line.startsWith(':') || !line.startsWith('data:')) {
        return null;
      }
      const data = line.slice(5).trim();
      if (!data) return null;
      if (data === '[DONE]') {
        return { isDone: true };
      }
      try {
        const parsed = JSON.parse(data) as { error?: { status?: string; code?: number } };
        if (parsed.error) {
          throw Object.assign(
            new Error('Gemini streaming error'),
            { status: typeof parsed.error.code === 'number' ? parsed.error.code : 500 },
          );
        }
        const extracted = extractGeminiTextFromPayload(parsed);
        return {
          text: extracted.text || undefined,
          finishReason: extracted.finishReason,
          hasFinishReason: extracted.hasFinishReason,
        };
      } catch (parseErr) {
        if (parseErr instanceof NormalizedBrainError) {
          throw parseErr;
        }
        if (
          typeof parseErr === 'object' &&
          parseErr !== null &&
          'status' in parseErr
        ) {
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
            message: `${config.displayName} Gemini stream was interrupted before completing.`,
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
        if (buffer.length > MAX_BYOK_SSE_BUFFER_CHARS) {
          await reader.cancel().catch(() => undefined);
          throw new NormalizedBrainError({
            code: 'PROVIDER_UNAVAILABLE',
            message: `${config.displayName} Gemini stream exceeded maximum SSE line buffer limit.`,
            providerId: this.id,
            modelId: request.modelId,
            retryable: false,
            fallbackEligible: true,
          });
        }

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const item = parseGeminiLine(rawLine);
          if (!item) continue;
          if (item.isDone) {
            sawDone = true;
            yield { type: 'done', finishReason };
            return;
          }
          if (item.hasFinishReason && item.finishReason) {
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
          const item = parseGeminiLine(rawLine);
          if (!item) continue;
          if (item.isDone) {
            sawDone = true;
            yield { type: 'done', finishReason };
            return;
          }
          if (item.hasFinishReason && item.finishReason) {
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
        message: `${config.displayName} Gemini stream ended unexpectedly before completion.`,
        providerId: this.id,
        modelId: request.modelId,
        retryable: true,
        fallbackEligible: true,
      });
    }

    yield { type: 'done', finishReason };
  }
}
