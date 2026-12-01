import { describe, expect, it, vi } from 'vitest';
import { ServerProxyAdapter } from '../../brain/adapters/ServerProxyAdapter';
import { normalizeProviderError } from '../../brain/errors';

describe('ServerProxyAdapter', () => {
  it('inspects /api/providers JSON flags and falls back cleanly on static HTML hosts', async () => {
    const configuredFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          configured: { gemini: false, groq: true, openrouter: true },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const adapter = new ServerProxyAdapter({ fetchImpl: configuredFetch });
    expect(adapter.supportsModel('proxy:gemini-flash')).toBe(false);
    expect(adapter.supportsModel('proxy:groq-llama')).toBe(true);

    const status = await adapter.inspectProxyProviders();
    expect(status.reachable).toBe(true);
    expect(status.configured).toEqual({
      gemini: false,
      groq: true,
      openrouter: true,
    });
    expect(status.detail).toContain('groq, openrouter');

    const health = await adapter.checkHealth();
    expect(health.healthy).toBe(true);

    const staticHtmlFetch = vi.fn(async () =>
      new Response('<!doctype html><html><body>SPA</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    ) as unknown as typeof fetch;

    const staticAdapter = new ServerProxyAdapter({ fetchImpl: staticHtmlFetch });
    const staticStatus = await staticAdapter.inspectProxyProviders();
    expect(staticStatus.reachable).toBe(false);
    expect(staticStatus.detail).toContain('static-only hosting');
  });

  it('streams SSE and JSON responses from /api/chat and normalizes HTTP status errors', async () => {
    const encoder = new TextEncoder();
    const sseStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ text: 'Proxy ' })}\n\n`),
        );
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ text: 'stream' })}\n\n`),
        );
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });

    const sseFetch = vi.fn(
      async () =>
        new Response(sseStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    ) as unknown as typeof fetch;

    const sseAdapter = new ServerProxyAdapter({ fetchImpl: sseFetch });
    const chunks = [];
    for await (const chunk of sseAdapter.streamChat({
      requestId: 'req-proxy-1',
      modelId: 'proxy:groq-llama',
      messages: [{ role: 'user', content: 'Hello proxy' }],
      isIncognito: false,
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([
      { type: 'delta', text: 'Proxy ' },
      { type: 'delta', text: 'stream' },
      { type: 'done', finishReason: 'stop' },
    ]);

    const rateLimitedFetch = vi.fn(
      async () => new Response('Too Many Requests', { status: 429 }),
    ) as unknown as typeof fetch;
    const limitedAdapter = new ServerProxyAdapter({ fetchImpl: rateLimitedFetch });

    let capturedError: unknown;
    try {
      for await (const _chunk of limitedAdapter.streamChat({
        requestId: 'req-proxy-429',
        modelId: 'proxy:groq-llama',
        messages: [{ role: 'user', content: 'Hello proxy' }],
        isIncognito: false,
      })) {
        // drain
      }
    } catch (err) {
      capturedError = err;
    }

    const normalized = normalizeProviderError(capturedError, {
      providerId: 'server-proxy',
      modelId: 'proxy:groq-llama',
    });
    expect(normalized.code).toBe('RATE_LIMITED');
    expect(normalized.fallbackEligible).toBe(true);
  });

  it('rejects truncated SSE streams and mid-stream read errors as PROVIDER_UNAVAILABLE', async () => {
    const encoder = new TextEncoder();
    const truncatedStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ text: 'Partial ' })}\n\n`),
        );
        controller.close();
      },
    });
    const truncatedFetch = vi.fn(
      async () =>
        new Response(truncatedStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    ) as unknown as typeof fetch;

    const adapter = new ServerProxyAdapter({ fetchImpl: truncatedFetch });
    await expect(async () => {
      for await (const _chunk of adapter.streamChat({
        requestId: 'req-proxy-trunc',
        modelId: 'proxy:groq-llama',
        messages: [{ role: 'user', content: 'Hello' }],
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
          encoder.encode(`data: ${JSON.stringify({ text: 'Clean' })}\n\n`),
        );
        controller.enqueue(encoder.encode('data: [DONE]'));
        controller.close();
      },
    });
    const trailingFetch = vi.fn(
      async () =>
        new Response(trailingStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    ) as unknown as typeof fetch;
    const trailingAdapter = new ServerProxyAdapter({ fetchImpl: trailingFetch });
    const chunks = [];
    for await (const chunk of trailingAdapter.streamChat({
      requestId: 'req-proxy-trailing',
      modelId: 'proxy:groq-llama',
      messages: [{ role: 'user', content: 'Hello' }],
      isIncognito: false,
    })) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([
      { type: 'delta', text: 'Clean' },
      { type: 'done', finishReason: 'stop' },
    ]);
  });

  it('forwards optional session access passcode to /api/chat and surfaces authRequired flags', async () => {
    const authFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith('/providers')) {
        return new Response(
          JSON.stringify({
            configured: { gemini: false, groq: true, openrouter: false },
            authRequired: true,
            accessBlockedUnconfigured: false,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ text: 'Authorized reply' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const adapter = new ServerProxyAdapter({
      fetchImpl: authFetch,
      accessToken: 'secret-passcode-123',
      sessionStorage: null,
    });

    const status = await adapter.inspectProxyProviders();
    expect(status.authRequired).toBe(true);
    expect(status.detail).toContain('Access passcode required');

    const chunks = [];
    for await (const chunk of adapter.streamChat({
      requestId: 'req-proxy-auth',
      modelId: 'proxy:groq-llama',
      messages: [{ role: 'user', content: 'Hello' }],
      maxOutputTokens: 512,
      isIncognito: false,
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([
      { type: 'delta', text: 'Authorized reply' },
      { type: 'done', finishReason: 'stop' },
    ]);

    const chatCall = (authFetch as ReturnType<typeof vi.fn>).mock.calls[1];
    const init = chatCall?.[1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-passcode-123',
    );
    expect(JSON.parse(String(init.body))).toMatchObject({
      maxOutputTokens: 512,
    });
  });

  it('rejects oversized unterminated SSE stream chunks exceeding the buffer limit', async () => {
    const encoder = new TextEncoder();
    const oversizedStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${'x'.repeat(1_100_000)}`));
        controller.close();
      },
    });
    const oversizedFetch = vi.fn(
      async () =>
        new Response(oversizedStream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        }),
    ) as unknown as typeof fetch;

    const adapter = new ServerProxyAdapter({ fetchImpl: oversizedFetch });
    await expect(async () => {
      for await (const _chunk of adapter.streamChat({
        requestId: 'req-proxy-oversized',
        modelId: 'proxy:groq-llama',
        messages: [{ role: 'user', content: 'Hello' }],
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
