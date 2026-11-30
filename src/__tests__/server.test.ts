// @vitest-environment node
/// <reference types="node" />
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProductionServer, forwardGeminiStream } from '../../server.js';
import providersHandler from '../../api/providers.js';
import chatHandler, { config as chatHandlerConfig } from '../../api/chat.js';

describe('production static & SPA server', () => {
  let tempDir: string;
  let distDir: string;
  let baseUrl: string;
  let server: ReturnType<typeof createProductionServer>;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'efer-server-test-'));
    distDir = path.join(tempDir, 'dist');
    await fs.mkdir(path.join(distDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(distDir, 'index.html'), '<!doctype html><html><body>EFER APP</body></html>');
    await fs.writeFile(path.join(distDir, 'assets', 'app.js'), 'console.log("efer");');

    server = createProductionServer(distDir);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('serves /health, index.html, static JS assets with proper MIME types, and SPA fallback', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: 'ok', buildReady: true });

    const rootRes = await fetch(`${baseUrl}/`);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get('content-type')).toContain('text/html');
    expect(await rootRes.text()).toContain('EFER APP');

    const assetRes = await fetch(`${baseUrl}/assets/app.js`);
    expect(assetRes.status).toBe(200);
    expect(assetRes.headers.get('content-type')).toContain('application/javascript');
    expect(assetRes.headers.get('cache-control')).toContain('immutable');

    const spaRes = await fetch(`${baseUrl}/conversations/sample-route`);
    expect(spaRes.status).toBe(200);
    expect(spaRes.headers.get('content-type')).toContain('text/html');
    expect(await spaRes.text()).toContain('EFER APP');

    const missingAssetRes = await fetch(`${baseUrl}/assets/missing.js`);
    expect(missingAssetRes.status).toBe(404);
  });

  it('blocks path traversal and returns 503 when dist/index.html is missing', async () => {
    const traversalRes = await fetch(`${baseUrl}/%2e%2e/package.json`);
    expect([403, 404]).toContain(traversalRes.status);

    const emptyDist = path.join(tempDir, 'empty-dist');
    await fs.mkdir(emptyDist, { recursive: true });
    const unbuiltServer = createProductionServer(emptyDist);
    await new Promise<void>((resolve) => unbuiltServer.listen(0, '127.0.0.1', () => resolve()));
    const unbuiltAddr = unbuiltServer.address() as AddressInfo;

    try {
      const res = await fetch(`http://127.0.0.1:${unbuiltAddr.port}/`);
      expect(res.status).toBe(503);
      expect(await res.text()).toContain('npm run build');
    } finally {
      await new Promise<void>((resolve) => unbuiltServer.close(() => resolve()));
    }
  });

  it('reports /api/providers configuration booleans without leaking secrets and keeps Gemini disabled', async () => {
    const prevGemini = process.env.GEMINI_API_KEY;
    const prevGroq = process.env.GROQ_API_KEY;
    const prevOpenRouter = process.env.OPENROUTER_API_KEY;
    process.env.GEMINI_API_KEY = 'AIza-secret-should-never-appear-in-response';
    process.env.GROQ_API_KEY = 'gsk-secret-should-never-appear';
    delete process.env.OPENROUTER_API_KEY;

    try {
      const res = await fetch(`${baseUrl}/api/providers`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('no-store');
      expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
      const rawText = await res.text();
      expect(rawText).not.toContain('AIza-secret-should-never-appear-in-response');
      expect(rawText).not.toContain('gsk-secret-should-never-appear');
      const parsed = JSON.parse(rawText) as {
        configured: { gemini: boolean; groq: boolean; openrouter: boolean };
        note: string;
      };
      expect(parsed.configured).toEqual({
        gemini: false,
        groq: true,
        openrouter: false,
      });
      expect(parsed.note).toContain('server-side');
    } finally {
      if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGemini;
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
      if (prevOpenRouter === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = prevOpenRouter;
    }
  });

  it('rejects proxy:gemini-flash with 403, validates POST /api/chat requests, and streams upstream Groq SSE chunks', async () => {
    const prevGroq = process.env.GROQ_API_KEY;
    delete process.env.GROQ_API_KEY;

    try {
      const badBodyRes = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelId: 'invalid-model', messages: [] }),
      });
      expect(badBodyRes.status).toBe(400);

      const deferredGeminiRes = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: 'proxy:gemini-flash',
          messages: [{ role: 'user', content: 'Hello Gemini' }],
        }),
      });
      expect(deferredGeminiRes.status).toBe(403);
      const geminiErrBody = (await deferredGeminiRes.json()) as { error: string };
      expect(geminiErrBody.error).toMatch(/disabled/i);

      const unconfiguredRes = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'Hello proxy' }],
        }),
      });
      expect(unconfiguredRes.status).toBe(503);
      const errBody = (await unconfiguredRes.json()) as { error: string };
      expect(errBody.error).toContain('GROQ_API_KEY');
    } finally {
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
    }

    // Mocked upstream Groq SSE server test
    const fakeGroqSse = [
      'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"from Groq!"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    const mockFetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(fakeGroqSse));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        },
      );

    const prevKey = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = 'gsk-mock-server-key-not-leaked';
    const proxyServer = createProductionServer(distDir, {
      fetchImpl: mockFetch as typeof fetch,
    });
    await new Promise<void>((resolve) => {
      proxyServer.listen(0, '127.0.0.1', () => resolve());
    });
    const proxyAddr = proxyServer.address() as AddressInfo;

    try {
      const streamRes = await fetch(`http://127.0.0.1:${proxyAddr.port}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [
            { role: 'system', content: 'Be helpful.' },
            { role: 'user', content: 'Say hi' },
          ],
        }),
      });

      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get('content-type')).toContain('text/event-stream');
      const sseText = await streamRes.text();
      expect(sseText).toContain('"text":"Hello "');
      expect(sseText).toContain('"text":"from Groq!"');
      expect(sseText).toContain('data: [DONE]');
      expect(sseText).not.toContain('gsk-mock-server-key-not-leaked');
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      if (prevKey === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevKey;
    }
  });

  it('enforces same-origin CSRF checks, JSON Content-Type, hidden dotfile blocking, and /api/chat rate limits', async () => {
    await fs.writeFile(path.join(distDir, '.env'), 'SECRET=should_never_be_served');
    const dotfileRes = await fetch(`${baseUrl}/.env`);
    expect(dotfileRes.status).toBe(403);

    const wrongTypeRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'not json',
    });
    expect(wrongTypeRes.status).toBe(415);

    const csrfRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil-attacker.example',
      },
      body: JSON.stringify({
        modelId: 'proxy:groq-llama',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    expect(csrfRes.status).toBe(403);

    const limitedServer = createProductionServer(distDir, {
      rateLimitMax: 2,
      rateLimitWindowMs: 60_000,
    });
    await new Promise<void>((resolve) => {
      limitedServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = limitedServer.address() as AddressInfo;
    const limitedUrl = `http://127.0.0.1:${addr.port}`;

    try {
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${limitedUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelId: 'invalid', messages: [] }),
        });
        expect(res.status).toBe(400);
      }

      const throttledRes = await fetch(`${limitedUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'flood' }],
        }),
      });
      expect(throttledRes.status).toBe(429);
      expect(Number(throttledRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

      // Spoofing X-Forwarded-For must not bypass IP rate limiting
      const spoofedRateRes = await fetch(`${limitedUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '203.0.113.99',
        },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'bypass rate limit' }],
        }),
      });
      expect(spoofedRateRes.status).toBe(429);
    } finally {
      await new Promise<void>((resolve) => limitedServer.close(() => resolve()));
    }
  });

  it('blocks X-Forwarded-Host origin spoofing, cross-origin Referer, malformed JSON types, and unknown /api/* routes', async () => {
    const spoofedOriginRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://evil-attacker.example',
        'X-Forwarded-Host': 'evil-attacker.example',
      },
      body: JSON.stringify({
        modelId: 'proxy:groq-llama',
        messages: [{ role: 'user', content: 'origin spoof' }],
      }),
    });
    expect(spoofedOriginRes.status).toBe(403);

    const crossRefererRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Referer: 'https://evil-attacker.example/attack.html',
      },
      body: JSON.stringify({
        modelId: 'proxy:groq-llama',
        messages: [{ role: 'user', content: 'referer spoof' }],
      }),
    });
    expect(crossRefererRes.status).toBe(403);

    const arrayBodyRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(['not', 'an', 'object']),
    });
    expect(arrayBodyRes.status).toBe(400);

    const getChatRes = await fetch(`${baseUrl}/api/chat`, { method: 'GET' });
    expect(getChatRes.status).toBe(405);
    expect(getChatRes.headers.get('allow')).toBe('POST');

    const unknownApiRes = await fetch(`${baseUrl}/api/nonexistent`);
    expect(unknownApiRes.status).toBe(404);
    expect(unknownApiRes.headers.get('content-type')).toContain('application/json');
    expect(unknownApiRes.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
    expect(unknownApiRes.headers.get('content-security-policy')).toContain('https:');
  });

  it('does not emit synthetic [DONE] when upstream OpenAI-compatible SSE stream truncates without completion', async () => {
    const prevGroq = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = 'gsk-mock-server-key-not-leaked';

    const truncatedFetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"choices":[{"delta":{"content":"Half"}}]}\n\n',
              ),
            );
            controller.close();
          },
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        },
      );

    const truncServer = createProductionServer(distDir, {
      fetchImpl: truncatedFetch as typeof fetch,
    });
    await new Promise<void>((resolve) => {
      truncServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = truncServer.address() as AddressInfo;

    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      });
      expect(res.status).toBe(200);
      const sseText = await res.text();
      expect(sseText).toContain('"text":"Half"');
      expect(sseText).not.toContain('data: [DONE]');
    } finally {
      await new Promise<void>((resolve) => truncServer.close(() => resolve()));
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
    }
  });

  it('validates finishReason/[DONE] in forwardGeminiStream and avoids synthetic [DONE] on truncated EOF', async () => {
    const makeUpstream = (chunks: string[]) =>
      new Response(
        new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            for (const c of chunks) {
              controller.enqueue(encoder.encode(c));
            }
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
      );

    // 1. Clean EOF without finishReason or [DONE] must NOT emit data: [DONE]
    const truncServer = http.createServer(async (req, res) => {
      await forwardGeminiStream(
        makeUpstream([
          'data: {"candidates":[{"content":{"parts":[{"text":"Partial"}]}}]}\n\n',
        ]),
        req,
        res,
      );
    });
    await new Promise<void>((resolve) => truncServer.listen(0, '127.0.0.1', () => resolve()));
    const truncAddr = truncServer.address() as AddressInfo;

    try {
      const truncRes = await fetch(`http://127.0.0.1:${truncAddr.port}/`);
      const truncText = await truncRes.text();
      expect(truncText).toContain('"text":"Partial"');
      expect(truncText).not.toContain('data: [DONE]');
    } finally {
      await new Promise<void>((resolve) => truncServer.close(() => resolve()));
    }

    // 2. Upstream with finishReason emits data: [DONE] after deltas
    const completeServer = http.createServer(async (req, res) => {
      await forwardGeminiStream(
        makeUpstream([
          'data: {"candidates":[{"content":{"parts":[{"text":"Complete"}]}}]}\n\n',
          'data: {"candidates":[{"content":{"parts":[{"text":" answer"}]},"finishReason":"STOP"}]}\n\n',
        ]),
        req,
        res,
      );
    });
    await new Promise<void>((resolve) =>
      completeServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const completeAddr = completeServer.address() as AddressInfo;

    try {
      const completeRes = await fetch(`http://127.0.0.1:${completeAddr.port}/`);
      const completeText = await completeRes.text();
      expect(completeText).toContain('"text":"Complete"');
      expect(completeText).toContain('"text":" answer"');
      expect(completeText).toContain('data: [DONE]');
    } finally {
      await new Promise<void>((resolve) => completeServer.close(() => resolve()));
    }
  });

  it('exposes Vercel serverless handlers for /api/providers and /api/chat with method guards', async () => {
    expect(chatHandlerConfig).toEqual({ api: { bodyParser: false } });

    const apiServer = http.createServer(async (req, res) => {
      if (req.url === '/api/providers') {
        providersHandler(req, res);
        return;
      }
      if (req.url === '/api/chat') {
        await chatHandler(req, res);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = apiServer.address() as AddressInfo;
    const apiUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const getProviders = await fetch(`${apiUrl}/api/providers`);
      expect(getProviders.status).toBe(200);
      const providersBody = (await getProviders.json()) as {
        configured: { gemini: boolean; groq: boolean; openrouter: boolean };
      };
      expect(providersBody.configured.gemini).toBe(false);

      const postProviders = await fetch(`${apiUrl}/api/providers`, { method: 'POST' });
      expect(postProviders.status).toBe(405);

      const getChat = await fetch(`${apiUrl}/api/chat`);
      expect(getChat.status).toBe(405);

      const postGeminiChat = await fetch(`${apiUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: 'proxy:gemini-flash',
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      });
      expect(postGeminiChat.status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  });
});

