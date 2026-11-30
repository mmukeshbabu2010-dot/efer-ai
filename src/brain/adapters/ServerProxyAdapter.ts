import { NormalizedBrainError } from '../errors';
import type {
  BrainRequest,
  ProviderHealthStatus,
  ProviderRawChunk,
} from '../types';
import type { ProviderAdapter } from './ProviderAdapter';

export interface ServerProxyAdapterOptions {
  endpointBase?: string;
  fetchImpl?: typeof fetch;
}

export interface ServerProxyStatus {
  reachable: boolean;
  configured: {
    gemini: boolean;
    groq: boolean;
    openrouter: boolean;
  };
  detail: string;
}

export class ServerProxyAdapter implements ProviderAdapter {
  readonly id = 'server-proxy';
  readonly displayName = 'Server Proxy (/api/*)';
  readonly isMock = false;

  private readonly endpointBase: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ServerProxyAdapterOptions = {}) {
    this.endpointBase = (options.endpointBase ?? '/api').replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  supportsModel(modelId: string): boolean {
    return modelId.startsWith('proxy:') && modelId !== 'proxy:gemini-flash';
  }

  async inspectProxyProviders(): Promise<ServerProxyStatus> {
    try {
      const response = await this.fetchImpl(`${this.endpointBase}/providers`, {
        method: 'GET',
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
      };
      const configured = {
        gemini: Boolean(data.configured?.gemini),
        groq: Boolean(data.configured?.groq),
        openrouter: Boolean(data.configured?.openrouter),
      };
      const activeNames = Object.entries(configured)
        .filter(([, enabled]) => enabled)
        .map(([name]) => name);

      return {
        reachable: true,
        configured,
        detail:
          activeNames.length > 0
            ? `Server proxy reachable. Configured server-side keys: ${activeNames.join(', ')}.`
            : 'Server proxy reachable, with no server-side provider keys configured yet.',
      };
    } catch {
      return {
        reachable: false,
        configured: { gemini: false, groq: false, openrouter: false },
        detail: 'Server proxy endpoint is unreachable.',
      };
    }
  }

  async checkHealth(): Promise<ProviderHealthStatus> {
    const status = await this.inspectProxyProviders();
    const anyConfigured = Object.values(status.configured).some(Boolean);
    return {
      providerId: this.id,
      healthy: status.reachable && anyConfigured,
      detail: status.detail,
    };
  }

  async *streamChat(request: BrainRequest): AsyncIterable<ProviderRawChunk> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.endpointBase}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: request.modelId,
          messages: request.messages,
          isIncognito: request.isIncognito,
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
