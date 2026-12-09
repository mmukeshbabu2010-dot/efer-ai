import { NormalizedBrainError } from '../errors';
import type {
  BrainRequest,
  ProviderHealthStatus,
  ProviderRawChunk,
} from '../types';
import type { ProviderAdapter } from './ProviderAdapter';

export interface OllamaAdapterOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

const OLLAMA_HEALTH_TIMEOUT_MS = 10_000;
const MAX_OLLAMA_STREAM_BUFFER_CHARS = 1_048_576;

function stripOllamaControlChars(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function isBlockedMetadataOrUnspecifiedHost(rawHostname: string): boolean {
  const normalized = rawHostname
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.+$/, '');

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

export function normalizeOllamaBaseUrl(rawUrl: string): string {
  const trimmed = stripOllamaControlChars(rawUrl).replace(/\/+$/, '');
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Ollama endpoint must use http: or https:.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Ollama endpoint URL must not contain embedded credentials.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Ollama endpoint URL must not include query parameters or hashes.');
  }
  if (isBlockedMetadataOrUnspecifiedHost(parsed.hostname)) {
    throw new Error('Link-local and metadata endpoints are not allowed.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function isLocalOllamaEndpoint(rawUrl: string): boolean {
  try {
    const parsed = new URL(normalizeOllamaBaseUrl(rawUrl));
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^\[/, '')
      .replace(/\]$/, '')
      .replace(/\.+$/, '');
    return (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '::ffff:127.0.0.1'
    );
  } catch {
    return false;
  }
}

export class OllamaAdapter implements ProviderAdapter {
  readonly id = 'local-ollama';
  readonly displayName = 'Local Ollama';
  readonly isMock = false;

  private baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OllamaAdapterOptions = {}) {
    this.baseUrl = normalizeOllamaBaseUrl(
      options.baseUrl ?? 'http://localhost:11434',
    );
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setBaseUrl(nextUrl: string): void {
    this.baseUrl = normalizeOllamaBaseUrl(nextUrl);
  }

  supportsModel(modelId: string): boolean {
    return modelId.startsWith('ollama:');
  }

  async checkHealth(): Promise<ProviderHealthStatus> {
    const timeoutController = new AbortController();
    const timeoutId = globalThis.setTimeout(
      () => timeoutController.abort(),
      OLLAMA_HEALTH_TIMEOUT_MS,
    );
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/api/tags`, {
        method: 'GET',
        redirect: 'error',
        signal: timeoutController.signal,
      });
      if (!response.ok) {
        return {
          providerId: this.id,
          healthy: false,
          detail: `Ollama responded with HTTP ${response.status}.`,
        };
      }
      const data = (await response.json()) as {
        models?: Array<{ name?: string }>;
      };
      const count = Array.isArray(data.models) ? data.models.length : 0;
      return {
        providerId: this.id,
        healthy: true,
        detail: `Connected to ${this.baseUrl} (${count} local model${count === 1 ? '' : 's'} detected).`,
      };
    } catch {
      return {
        providerId: this.id,
        healthy: false,
        detail: timeoutController.signal.aborted
          ? `Ollama health check at ${this.baseUrl} timed out.`
          : `Unable to reach Ollama at ${this.baseUrl}. Ensure Ollama is running locally with CORS allowed.`,
      };
    } finally {
      globalThis.clearTimeout(timeoutId);
    }
  }

  async *streamChat(request: BrainRequest): AsyncIterable<ProviderRawChunk> {
    const modelName = request.modelId.replace(/^ollama:/, '').trim();
    if (!modelName) {
      throw new NormalizedBrainError({
        code: 'MODEL_UNSUPPORTED',
        message: 'No Ollama model name was specified.',
        providerId: this.id,
        modelId: request.modelId,
        retryable: false,
        fallbackEligible: true,
      });
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelName,
          stream: true,
          messages: request.messages.map((m) => ({
            role: m.role,
            content: m.content,
          })),
        }),
        signal: request.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      throw new NormalizedBrainError({
        code: 'PROVIDER_UNAVAILABLE',
        message: `Could not connect to local Ollama at ${this.baseUrl}.`,
        providerId: this.id,
        modelId: request.modelId,
        retryable: true,
        fallbackEligible: true,
      });
    }

    if (!response.ok) {
      throw Object.assign(new Error(`Ollama HTTP ${response.status}`), {
        status: response.status,
      });
    }

    if (!response.body) {
      const payload = (await response.json()) as {
        message?: { content?: string };
      };
      const text = payload.message?.content ?? '';
      if (text) {
        yield { type: 'delta', text };
      }
      yield { type: 'done', finishReason: 'stop' };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let sawDone = false;

    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const parseNdjsonLine = (
      rawLine: string,
    ): { isDone?: boolean; text?: string } | null => {
      const line = rawLine.trim();
      if (!line) return null;
      try {
        const parsed = JSON.parse(line) as {
          message?: { content?: string };
          done?: boolean;
          error?: string;
        };
        if (parsed.error) {
          throw new NormalizedBrainError({
            code: 'PROVIDER_UNAVAILABLE',
            message: 'Local Ollama reported a model execution error.',
            providerId: this.id,
            modelId: request.modelId,
            retryable: true,
            fallbackEligible: true,
          });
        }
        return {
          text: parsed.message?.content || undefined,
          isDone: Boolean(parsed.done),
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
            message: 'Local Ollama stream was interrupted before completing.',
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
        if (buffer.length > MAX_OLLAMA_STREAM_BUFFER_CHARS) {
          await reader.cancel().catch(() => undefined);
          throw new NormalizedBrainError({
            code: 'PROVIDER_UNAVAILABLE',
            message: 'Local Ollama stream exceeded maximum line buffer limit.',
            providerId: this.id,
            modelId: request.modelId,
            retryable: false,
            fallbackEligible: true,
          });
        }

        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const rawLine of lines) {
          const item = parseNdjsonLine(rawLine);
          if (!item) continue;
          if (item.text) {
            yield { type: 'delta', text: item.text };
          }
          if (item.isDone) {
            sawDone = true;
            yield { type: 'done', finishReason: 'stop' };
            return;
          }
        }
      }

      if (buffer.trim().length > 0) {
        for (const rawLine of buffer.split('\n')) {
          const item = parseNdjsonLine(rawLine);
          if (!item) continue;
          if (item.text) {
            yield { type: 'delta', text: item.text };
          }
          if (item.isDone) {
            sawDone = true;
            yield { type: 'done', finishReason: 'stop' };
            return;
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
        message: 'Local Ollama stream ended unexpectedly before completion.',
        providerId: this.id,
        modelId: request.modelId,
        retryable: true,
        fallbackEligible: true,
      });
    }

    yield { type: 'done', finishReason: 'stop' };
  }
}
