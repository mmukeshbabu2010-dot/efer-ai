import { NormalizedBrainError } from '../errors';
import type {
  BrainRequest,
  ProviderHealthStatus,
  ProviderRawChunk,
} from '../types';
import type { ProviderAdapter } from './ProviderAdapter';

export const PROXY_ACCESS_TOKEN_STORAGE_KEY = 'efer-proxy-access-token-v1';
const PROXY_PROBE_TIMEOUT_MS = 10_000;
const MAX_PROXY_SSE_BUFFER_CHARS = 1_048_576;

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

export function loadProxyAccessTokenFromSession(
  storage: Storage | null = getDefaultSessionStorage(),
): string {
  if (!storage) return '';
  try {
    return (storage.getItem(PROXY_ACCESS_TOKEN_STORAGE_KEY) ?? '').trim();
  } catch {
    return '';
  }
}

export function saveProxyAccessTokenToSession(
  token: string,
  storage: Storage | null = getDefaultSessionStorage(),
): void {
  if (!storage) return;
  const cleaned = token.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  try {
    if (!cleaned) {
      storage.removeItem(PROXY_ACCESS_TOKEN_STORAGE_KEY);
    } else {
      storage.setItem(PROXY_ACCESS_TOKEN_STORAGE_KEY, cleaned);
    }
  } catch {
    // Ignore storage write restriction cleanly
  }
}

export interface ServerProxyAdapterOptions {
  endpointBase?: string;
  fetchImpl?: typeof fetch;
  accessToken?: string;
  sessionStorage?: Storage | null;
}

export interface ServerProxyStatus {
  reachable: boolean;
  configured: {
    gemini: boolean;
    groq: boolean;
    openrouter: boolean;
  };
  authRequired?: boolean;
  accessBlockedUnconfigured?: boolean;
  detail: string;
}

export class ServerProxyAdapter implements ProviderAdapter {
  readonly id = 'server-proxy';
  readonly displayName = 'Server Proxy (/api/*)';
  readonly isMock = false;

  private readonly endpointBase: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sessionStorageRef: Storage | null;
  private accessTokenOverride: string | undefined;

  constructor(options: ServerProxyAdapterOptions = {}) {
    this.endpointBase = (options.endpointBase ?? '/api').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sessionStorageRef =
      options.sessionStorage !== undefined
        ? options.sessionStorage
        : getDefaultSessionStorage();
    this.accessTokenOverride = options.accessToken;
  }

  getAccessToken(): string {
    if (this.accessTokenOverride !== undefined) {
      return this.accessTokenOverride.trim();
    }
    return loadProxyAccessTokenFromSession(this.sessionStorageRef);
  }

  setAccessToken(token: string): void {
    const cleaned = token.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    this.accessTokenOverride = cleaned;
    saveProxyAccessTokenToSession(cleaned, this.sessionStorageRef);
  }

  supportsModel(modelId: string): boolean {
    return modelId.startsWith('proxy:') && modelId !== 'proxy:gemini-flash';
  }

  async inspectProxyProviders(): Promise<ServerProxyStatus> {
    const timeoutController = new AbortController();
    const timeoutId = globalThis.setTimeout(
      () => timeoutController.abort(),
      PROXY_PROBE_TIMEOUT_MS,
    );
    try {
      const response = await this.fetchImpl(`${this.endpointBase}/providers`, {
        method: 'GET',
        signal: timeoutController.signal,
      });
      const contentType = response.headers.get('content-type') ?? '';
      if (!response.ok || !contentType.includes('application/json')) {
        return {
          reachable: false,
          configured: { gemini: false, groq: false, openrouter: false },
          detail:
            'No /api/providers backend is active on this host (normal for static-only hosting).',
        };
      }
      const data = (await response.json()) as {
        configured?: Partial<ServerProxyStatus['configured']>;
        authRequired?: boolean;
        accessBlockedUnconfigured?: boolean;
      };
      const configured = {
        gemini: Boolean(data.configured?.gemini),
        groq: Boolean(data.configured?.groq),
        openrouter: Boolean(data.configured?.openrouter),
      };
      const authRequired = Boolean(data.authRequired);
      const accessBlockedUnconfigured = Boolean(data.accessBlockedUnconfigured);
      const activeNames = Object.entries(configured)
        .filter(([, enabled]) => enabled)
        .map(([name]) => name);

      let detail: string;
      if (accessBlockedUnconfigured) {
        detail =
          'Server proxy is disabled on this public deployment until EFER_PROXY_ACCESS_TOKEN is configured.';
      } else if (activeNames.length > 0) {
        detail = `Server proxy reachable. Configured server-side keys: ${activeNames.join(', ')}.${authRequired ? ' Access passcode required.' : ''}`;
      } else {
        detail = 'Server proxy reachable, with no server-side provider keys configured yet.';
      }

      return {
        reachable: true,
        configured,
        authRequired,
        accessBlockedUnconfigured,
        detail,
      };
    } catch {
      return {
        reachable: false,
        configured: { gemini: false, groq: false, openrouter: false },
        detail: timeoutController.signal.aborted
          ? 'Server proxy health probe timed out.'
          : 'Server proxy endpoint is unreachable.',
      };
    } finally {
      globalThis.clearTimeout(timeoutId);
    }
  }

  async checkHealth(): Promise<ProviderHealthStatus> {
    const status = await this.inspectProxyProviders();
    const anyConfigured = Object.values(status.configured).some(Boolean);
    return {
      providerId: this.id,
      healthy:
        status.reachable && anyConfigured && !status.accessBlockedUnconfigured,
      detail: status.detail,
    };
  }

  async *streamChat(request: BrainRequest): AsyncIterable<ProviderRawChunk> {
    let response: Response;
    const accessToken = this.getAccessToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }

    try {
      response = await this.fetchImpl(`${this.endpointBase}/chat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          modelId: request.modelId,
          messages: request.messages,
          isIncognito: request.isIncognito,
          ...(typeof request.maxOutputTokens === 'number'
            ? { maxOutputTokens: request.maxOutputTokens }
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
        message: 'Backend /api/chat proxy is not reachable.',
        providerId: this.id,
        modelId: request.modelId,
        retryable: true,
        fallbackEligible: true,
      });
    }

    if (!response.ok) {
      throw Object.assign(new Error(`Proxy HTTP ${response.status}`), {
        status: response.status,
      });
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      const payload = (await response.json()) as { text?: string };
      if (payload.text) {
        yield { type: 'delta', text: payload.text };
      }
      yield { type: 'done', finishReason: 'stop' };
      return;
    }

    if (contentType.includes('text/event-stream') && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let sawDone = false;

      const onAbort = () => {
        void reader.cancel().catch(() => undefined);
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });

      const parseSseLine = (
        rawLine: string,
      ): { isDone?: boolean; text?: string } | null => {
        const line = rawLine.trim();
        if (!line || line.startsWith(':') || !line.startsWith('data:')) {
          return null;
        }
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          return { isDone: true };
        }
        try {
          const parsed = JSON.parse(payload) as { text?: string; error?: string };
          if (parsed.error) {
            throw new NormalizedBrainError({
              code: 'PROVIDER_UNAVAILABLE',
              message: 'Backend /api/chat proxy reported a streaming error.',
              providerId: this.id,
              modelId: request.modelId,
              retryable: true,
              fallbackEligible: true,
            });
          }
          return parsed.text ? { text: parsed.text } : null;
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
              message: 'Backend /api/chat proxy stream was interrupted before completing.',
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
          if (buffer.length > MAX_PROXY_SSE_BUFFER_CHARS) {
            await reader.cancel().catch(() => undefined);
            throw new NormalizedBrainError({
              code: 'PROVIDER_UNAVAILABLE',
              message: 'Backend /api/chat proxy stream exceeded maximum SSE line buffer limit.',
              providerId: this.id,
              modelId: request.modelId,
              retryable: false,
              fallbackEligible: true,
            });
          }
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const rawLine of lines) {
            const item = parseSseLine(rawLine);
            if (!item) continue;
            if (item.isDone) {
              sawDone = true;
              yield { type: 'done', finishReason: 'stop' };
              return;
            }
            if (item.text) {
              yield { type: 'delta', text: item.text };
            }
          }
        }

        if (buffer.trim().length > 0) {
          for (const rawLine of buffer.split('\n')) {
            const item = parseSseLine(rawLine);
            if (!item) continue;
            if (item.isDone) {
              sawDone = true;
              yield { type: 'done', finishReason: 'stop' };
              return;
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

      if (!sawDone) {
        throw new NormalizedBrainError({
          code: 'PROVIDER_UNAVAILABLE',
          message: 'Backend /api/chat proxy stream ended unexpectedly before completion.',
          providerId: this.id,
          modelId: request.modelId,
          retryable: true,
          fallbackEligible: true,
        });
      }

      yield { type: 'done', finishReason: 'stop' };
      return;
    }

    throw new NormalizedBrainError({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'Backend /api/chat proxy is not configured on this static deployment.',
      providerId: this.id,
      modelId: request.modelId,
      retryable: false,
      fallbackEligible: true,
    });
  }
}
