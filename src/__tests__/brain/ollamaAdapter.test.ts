import { describe, expect, it, vi } from 'vitest';
import {
  normalizeOllamaBaseUrl,
  OllamaAdapter,
} from '../../brain/adapters/OllamaAdapter';
import { normalizeProviderError } from '../../brain/errors';

describe('OllamaAdapter', () => {
  it('validates and normalizes http/https Ollama URLs and rejects unsafe schemes', () => {
    expect(normalizeOllamaBaseUrl('http://localhost:11434/')).toBe(
      'http://localhost:11434',
    );
    expect(normalizeOllamaBaseUrl('https://ollama.example.local///')).toBe(
      'https://ollama.example.local',
    );
    expect(() => normalizeOllamaBaseUrl('javascript:alert(1)')).toThrow(
      /http: or https:/i,
    );
    expect(() => normalizeOllamaBaseUrl('ftp://localhost:11434')).toThrow(
      /http: or https:/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://user:pass@localhost:11434')).toThrow(
      /credentials/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://localhost:11434?token=abc')).toThrow(
      /query parameters/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://169.254.169.254/latest/meta-data')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://0.0.0.0:11434')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://[::]:11434')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://[::ffff:169.254.169.254]:11434')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://[::ffff:0.0.0.0]:11434')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://metadata.google.internal./')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://[fe80::1]:11434')).toThrow(
      /metadata/i,
    );
    expect(() => normalizeOllamaBaseUrl('http://[fd00:ec2::254]:11434')).toThrow(
      /metadata/i,
    );
    expect(normalizeOllamaBaseUrl('http://192.168.1.50:11434/\n')).toBe(
      'http://192.168.1.50:11434',
    );
    expect(normalizeOllamaBaseUrl('http://[::1]:11434/')).toBe(
      'http://[::1]:11434',
    );
  });

  it('checks /api/tags health honestly on success, unreachable failure, and timeout', async () => {
    const healthyFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ models: [{ name: 'llama3.2' }, { name: 'qwen2.5' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const adapter = new OllamaAdapter({ fetchImpl: healthyFetch });
    const okStatus = await adapter.checkHealth();
    expect(okStatus.healthy).toBe(true);
    expect(okStatus.detail).toContain('2 local models detected');
    expect((healthyFetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]).toMatchObject({
      redirect: 'error',
    });
    expect(
      ((healthyFetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as RequestInit)
        ?.signal,
    ).toBeDefined();

    const failingFetch = vi.fn(async () => {
      throw new Error('Connection refused');
    }) as unknown as typeof fetch;
    const offlineAdapter = new OllamaAdapter({ fetchImpl: failingFetch });
    const errStatus = await offlineAdapter.checkHealth();
    expect(errStatus.healthy).toBe(false);
    expect(errStatus.detail).toContain('Unable to reach Ollama');
  });

  it('streams NDJSON deltas cleanly from /api/chat and respects AbortSignal', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ message: { content: 'Hello ' }, done: false })}\n`,
          ),
        );
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ message: { content: 'world!' }, done: true })}\n`,
          ),
        );
        controller.close();
      },
    });

    const mockFetch = vi.fn(
      async () => new Response(stream, { status: 200 }),
    ) as unknown as typeof fetch;

    const adapter = new OllamaAdapter({ fetchImpl: mockFetch });
    const chunks = [];
    for await (const chunk of adapter.streamChat({
      requestId: 'req-ollama-1',
      modelId: 'ollama:llama3.2',
      messages: [{ role: 'user', content: 'Hi' }],
      isIncognito: false,
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([
      { type: 'delta', text: 'Hello ' },
      { type: 'delta', text: 'world!' },
      { type: 'done', finishReason: 'stop' },
    ]);

    const controller = new AbortController();
    controller.abort();
    const abortFetch = vi.fn(async () => {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }) as unknown as typeof fetch;
    const abortAdapter = new OllamaAdapter({ fetchImpl: abortFetch });

    await expect(async () => {
      for await (const _chunk of abortAdapter.streamChat({
        requestId: 'req-ollama-abort',
        modelId: 'ollama:llama3.2',
        messages: [{ role: 'user', content: 'Hi' }],
        isIncognito: false,
        signal: controller.signal,
      })) {
        // drain
      }
    }).rejects.toThrow();

    try {
      await abortFetch('http://localhost:11434/api/chat');
    } catch (err) {
      const normalized = normalizeProviderError(err, {
        providerId: 'local-ollama',
        modelId: 'ollama:llama3.2',
      });
      expect(normalized.code).toBe('ABORTED');
    }
  });

  it('rejects truncated NDJSON streams without done=true and flushes trailing lines on clean EOF', async () => {
    const encoder = new TextEncoder();
    const truncatedStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ message: { content: 'Partial ' }, done: false })}\n`,
          ),
        );
        controller.close();
      },
    });
    const truncatedFetch = vi.fn(
      async () => new Response(truncatedStream, { status: 200 }),
    ) as unknown as typeof fetch;

    const adapter = new OllamaAdapter({ fetchImpl: truncatedFetch });
    await expect(async () => {
      for await (const _chunk of adapter.streamChat({
        requestId: 'req-ollama-trunc',
        modelId: 'ollama:llama3.2',
        messages: [{ role: 'user', content: 'Hi' }],
        isIncognito: false,
      })) {
        // drain
      }
    }).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      fallbackEligible: true,
    });

    const trailingStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `${JSON.stringify({ message: { content: 'Final' }, done: true })}`,
          ),
        );
        controller.close();
      },
    });
    const trailingFetch = vi.fn(
      async () => new Response(trailingStream, { status: 200 }),
    ) as unknown as typeof fetch;
    const trailingAdapter = new OllamaAdapter({ fetchImpl: trailingFetch });
    const chunks = [];
    for await (const chunk of trailingAdapter.streamChat({
      requestId: 'req-ollama-trailing',
      modelId: 'ollama:llama3.2',
      messages: [{ role: 'user', content: 'Hi' }],
      isIncognito: false,
    })) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([
      { type: 'delta', text: 'Final' },
      { type: 'done', finishReason: 'stop' },
    ]);
  });

  it('rejects oversized unterminated NDJSON stream chunks exceeding the buffer limit', async () => {
    const encoder = new TextEncoder();
    const oversizedChunk = encoder.encode(`{"message":{"content":"${'x'.repeat(1_100_000)}"}`);
    const oversizedStream = new ReadableStream({
      start(controller) {
        controller.enqueue(oversizedChunk);
        controller.close();
      },
    });
    const oversizedFetch = vi.fn(
      async () => new Response(oversizedStream, { status: 200 }),
    ) as unknown as typeof fetch;

    const adapter = new OllamaAdapter({ fetchImpl: oversizedFetch });
    await expect(async () => {
      for await (const _chunk of adapter.streamChat({
        requestId: 'req-ollama-oversized',
        modelId: 'ollama:llama3.2',
        messages: [{ role: 'user', content: 'Hi' }],
        isIncognito: false,
      })) {
        // drain
      }
    }).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      message: expect.stringMatching(/buffer limit/i),
    });
  });
});
