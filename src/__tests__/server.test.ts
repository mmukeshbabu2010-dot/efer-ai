// @vitest-environment node
/// <reference types="node" />
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createProductionServer, forwardGeminiStream } from '../../server.js';
import providersHandler from '../../api/providers.js';
import chatHandler, { config as chatHandlerConfig } from '../../api/chat.js';
import healthHandler from '../../api/health.js';

describe('production static & SPA server', () => {
  let tempDir: string;
  let distDir: string;
  let baseUrl: string;
  let server: ReturnType<typeof createProductionServer>;
  let prevSuiteNodeEnv: string | undefined;

  beforeAll(async () => {
    prevSuiteNodeEnv = process.env.NODE_ENV;
    if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
      process.env.NODE_ENV = 'test';
    }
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
    if (prevSuiteNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevSuiteNodeEnv;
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
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ modelId: 'invalid-model', messages: [] }),
      });
      expect(badBodyRes.status).toBe(400);

      const deferredGeminiRes = await fetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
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
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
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
      const proxyOrigin = `http://127.0.0.1:${proxyAddr.port}`;
      const streamRes = await fetch(`${proxyOrigin}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: proxyOrigin },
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
      headers: { 'Content-Type': 'text/plain', Origin: baseUrl },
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
          headers: { 'Content-Type': 'application/json', Origin: limitedUrl },
          body: JSON.stringify({ modelId: 'invalid', messages: [] }),
        });
        expect(res.status).toBe(400);
      }

      const throttledRes = await fetch(`${limitedUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: limitedUrl },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'flood' }],
        }),
      });
      expect(throttledRes.status).toBe(429);
      expect(Number(throttledRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

      // Spoofing X-Forwarded-For must not bypass IP rate limiting (and non-loopback proxy header is rejected)
      const spoofedRateRes = await fetch(`${limitedUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: limitedUrl,
          'X-Forwarded-For': '203.0.113.99',
        },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'bypass rate limit' }],
        }),
      });
      expect([403, 429]).toContain(spoofedRateRes.status);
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
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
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
      const truncOrigin = `http://127.0.0.1:${addr.port}`;
      const res = await fetch(`${truncOrigin}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: truncOrigin },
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
        headers: { 'Content-Type': 'application/json', Origin: apiUrl },
        body: JSON.stringify({
          modelId: 'proxy:gemini-flash',
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      });
      expect(postGeminiChat.status).toBe(403);
      const geminiErr = (await postGeminiChat.json()) as { error: string };
      expect(geminiErr.error).toMatch(/disabled/i);
    } finally {
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  });

  it('enforces EFER_PROXY_ACCESS_TOKEN Bearer auth, VERCEL fail-closed unauthenticated guard, max_tokens cap, and /api/health', async () => {
    const prevToken = process.env.EFER_PROXY_ACCESS_TOKEN;
    const prevVercel = process.env.VERCEL;
    const prevAllowUnauth = process.env.ALLOW_UNAUTHENTICATED_PROXY;
    const prevGroq = process.env.GROQ_API_KEY;

    let capturedUpstreamBody: Record<string, unknown> | null = null;
    const captureFetch = async (_url: string | URL | Request, init?: RequestInit) => {
      capturedUpstreamBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'Protected OK' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const authServer = createProductionServer(distDir, {
      fetchImpl: captureFetch as typeof fetch,
    });
    await new Promise<void>((resolve) => authServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = authServer.address() as AddressInfo;
    const authUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. /api/health works on Node and Vercel serverless handler
      const nodeApiHealth = await fetch(`${authUrl}/api/health`);
      expect(nodeApiHealth.status).toBe(200);
      expect(await nodeApiHealth.json()).toEqual({ status: 'ok', buildReady: true });

      const vercelHealthServer = http.createServer((req, res) => healthHandler(req, res));
      await new Promise<void>((resolve) =>
        vercelHealthServer.listen(0, '127.0.0.1', () => resolve()),
      );
      const vhAddr = vercelHealthServer.address() as AddressInfo;
      try {
        const vhRes = await fetch(`http://127.0.0.1:${vhAddr.port}/api/health`);
        expect(vhRes.status).toBe(200);
        expect(await vhRes.json()).toEqual({ status: 'ok' });
        const vhMethodErr = await fetch(`http://127.0.0.1:${vhAddr.port}/api/health`, {
          method: 'POST',
        });
        expect(vhMethodErr.status).toBe(405);
      } finally {
        await new Promise<void>((resolve) => vercelHealthServer.close(() => resolve()));
      }

      // 2. Vercel unauthenticated deployment fails closed with 403
      process.env.VERCEL = '1';
      delete process.env.EFER_PROXY_ACCESS_TOKEN;
      delete process.env.ALLOW_UNAUTHENTICATED_PROXY;
      process.env.GROQ_API_KEY = 'gsk-test-secret';

      const blockedProvidersRes = await fetch(`${authUrl}/api/providers`);
      const blockedProviders = (await blockedProvidersRes.json()) as {
        accessBlockedUnconfigured?: boolean;
      };
      expect(blockedProviders.accessBlockedUnconfigured).toBe(true);

      const blockedChatRes = await fetch(`${authUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(blockedChatRes.status).toBe(403);

      // 3. Shared EFER_PROXY_ACCESS_TOKEN protects /api/chat (401 without/invalid, 200 with valid Bearer)
      process.env.EFER_PROXY_ACCESS_TOKEN = 'efer-secret-passcode-2026';

      const providersWithAuth = (await (
        await fetch(`${authUrl}/api/providers`)
      ).json()) as { authRequired?: boolean; accessBlockedUnconfigured?: boolean };
      expect(providersWithAuth.authRequired).toBe(true);
      expect(providersWithAuth.accessBlockedUnconfigured).toBe(false);

      const unauthChat = await fetch(`${authUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(unauthChat.status).toBe(401);

      const wrongAuthChat = await fetch(`${authUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer wrong-token',
        },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(wrongAuthChat.status).toBe(401);

      const validAuthChat = await fetch(`${authUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer efer-secret-passcode-2026',
        },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'hi' }],
          maxOutputTokens: 999999,
        }),
      });
      expect(validAuthChat.status).toBe(200);
      expect((capturedUpstreamBody as Record<string, unknown> | null)?.max_tokens).toBe(4096);
    } finally {
      await new Promise<void>((resolve) => authServer.close(() => resolve()));
      if (prevToken === undefined) delete process.env.EFER_PROXY_ACCESS_TOKEN;
      else process.env.EFER_PROXY_ACCESS_TOKEN = prevToken;
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
      if (prevAllowUnauth === undefined) delete process.env.ALLOW_UNAUTHENTICATED_PROXY;
      else process.env.ALLOW_UNAUTHENTICATED_PROXY = prevAllowUnauth;
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
    }
  });

  it('aborts upstream signal and cancels upstream SSE reader when client disconnects mid-stream', async () => {
    const prevGroq = process.env.GROQ_API_KEY;
    const prevVercel = process.env.VERCEL;
    const prevToken = process.env.EFER_PROXY_ACCESS_TOKEN;
    process.env.GROQ_API_KEY = 'gsk-disconnect-test';
    delete process.env.VERCEL;
    delete process.env.EFER_PROXY_ACCESS_TOKEN;

    let upstreamSignalAborted = false;
    let upstreamReaderCanceled = false;
    const encoder = new TextEncoder();

    const hangingStreamFetch = async (_url: string | URL | Request, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        upstreamSignalAborted = true;
      });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: 'First' } }] })}\n\n`,
            ),
          );
        },
        cancel() {
          upstreamReaderCanceled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const disconnectServer = createProductionServer(distDir, {
      fetchImpl: hangingStreamFetch as typeof fetch,
    });
    await new Promise<void>((resolve) =>
      disconnectServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = disconnectServer.address() as AddressInfo;

    try {
      const disconnectOrigin = `http://127.0.0.1:${addr.port}`;
      const clientAbort = new AbortController();
      const response = await fetch(`${disconnectOrigin}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: disconnectOrigin },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'Stream and disconnect' }],
        }),
        signal: clientAbort.signal,
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain('First');

      clientAbort.abort();
      await vi.waitFor(
        () => {
          expect(upstreamSignalAborted).toBe(true);
          expect(upstreamReaderCanceled).toBe(true);
        },
        { timeout: 2000 },
      );
    } finally {
      await new Promise<void>((resolve) => disconnectServer.close(() => resolve()));
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
      if (prevToken === undefined) delete process.env.EFER_PROXY_ACCESS_TOKEN;
      else process.env.EFER_PROXY_ACCESS_TOKEN = prevToken;
    }
  });

  it('enforces fail-closed production Node/Vercel auth, X-Efer-Access-Token, missing/spoofed origin rules, local dev loopback, and rejects unsafe production overrides', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVercel = process.env.VERCEL;
    const prevVercelEnv = process.env.VERCEL_ENV;
    const prevToken = process.env.EFER_PROXY_ACCESS_TOKEN;
    const prevAllowUnauth = process.env.ALLOW_UNAUTHENTICATED_PROXY;
    const prevTrustProxy = process.env.TRUST_PROXY;
    const prevGroq = process.env.GROQ_API_KEY;

    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: 'Hardened OK' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;

    const hardenedServer = createProductionServer(distDir, {
      fetchImpl: mockFetch,
    });
    await new Promise<void>((resolve) =>
      hardenedServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = hardenedServer.address() as AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    const validChatBody = JSON.stringify({
      modelId: 'proxy:groq-llama',
      messages: [{ role: 'user', content: 'Hello hardened proxy' }],
    });

    try {
      process.env.GROQ_API_KEY = 'gsk-hardened-test-secret';

      // 1. Production Node deployment without token (even with ALLOW_UNAUTHENTICATED_PROXY=true) -> 403
      process.env.NODE_ENV = 'production';
      delete process.env.VERCEL;
      delete process.env.VERCEL_ENV;
      delete process.env.EFER_PROXY_ACCESS_TOKEN;
      process.env.ALLOW_UNAUTHENTICATED_PROXY = 'true';

      const prodProvidersUnauth = (await (
        await fetch(`${base}/api/providers`)
      ).json()) as { accessBlockedUnconfigured?: boolean; authRequired?: boolean };
      expect(prodProvidersUnauth.accessBlockedUnconfigured).toBe(true);
      expect(prodProvidersUnauth.authRequired).toBe(false);

      const prodNodeBlocked = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          'Sec-Fetch-Site': 'same-origin',
        },
        body: validChatBody,
      });
      expect(prodNodeBlocked.status).toBe(403);

      // Health endpoints stay accessible in unconfigured production without leaking secrets
      const prodHealth = await fetch(`${base}/api/health`);
      expect(prodHealth.status).toBe(200);
      const prodHealthText = await prodHealth.text();
      expect(JSON.parse(prodHealthText)).toEqual({ status: 'ok', buildReady: true });
      expect(prodHealthText).not.toContain('gsk-hardened-test-secret');

      // 2. Production Vercel deployment without token + unsafe ALLOW_UNAUTHENTICATED_PROXY=true -> 403
      process.env.VERCEL = '1';
      process.env.NODE_ENV = 'development';
      const vercelUnsafeAttempt = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
        },
        body: validChatBody,
      });
      expect(vercelUnsafeAttempt.status).toBe(403);

      // 3. Production deployment with EFER_PROXY_ACCESS_TOKEN configured
      delete process.env.VERCEL;
      process.env.NODE_ENV = 'production';
      process.env.EFER_PROXY_ACCESS_TOKEN = 'prod-super-secret-token';

      const prodProvidersAuth = (await (
        await fetch(`${base}/api/providers`)
      ).json()) as { accessBlockedUnconfigured?: boolean; authRequired?: boolean };
      expect(prodProvidersAuth.accessBlockedUnconfigured).toBe(false);
      expect(prodProvidersAuth.authRequired).toBe(true);

      // 4. Missing token -> 401 (both with Origin and without Origin/Referer/Sec-Fetch-Site)
      const missingTokenWithOrigin = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: validChatBody,
      });
      expect(missingTokenWithOrigin.status).toBe(401);

      const missingTokenNoOrigin = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: validChatBody,
      });
      expect(missingTokenNoOrigin.status).toBe(401);

      // 5. Incorrect token (Bearer and X-Efer-Access-Token) -> 401
      const wrongBearer = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          Authorization: 'Bearer wrong-passcode',
        },
        body: validChatBody,
      });
      expect(wrongBearer.status).toBe(401);

      const wrongAltHeader = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          'X-Efer-Access-Token': 'wrong-passcode',
        },
        body: validChatBody,
      });
      expect(wrongAltHeader.status).toBe(401);

      // 6. Valid Bearer token & 7. Valid X-Efer-Access-Token -> 200
      const okBearer = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          'Sec-Fetch-Site': 'same-origin',
          Authorization: 'Bearer prod-super-secret-token',
        },
        body: validChatBody,
      });
      expect(okBearer.status).toBe(200);

      const okAltHeader = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Efer-Access-Token': 'prod-super-secret-token',
        },
        body: validChatBody,
      });
      expect(okAltHeader.status).toBe(200);

      // 8 & 9. Spoofed / cross-site / same-site / null origin rejected EVEN WITH valid token -> 403
      const spoofedWithValidToken = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil-attacker.example',
          'X-Efer-Access-Token': 'prod-super-secret-token',
        },
        body: validChatBody,
      });
      expect(spoofedWithValidToken.status).toBe(403);

      const nullOriginRes = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'null',
          Authorization: 'Bearer prod-super-secret-token',
        },
        body: validChatBody,
      });
      expect(nullOriginRes.status).toBe(403);

      const sameSiteWithoutOriginRes = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Sec-Fetch-Site': 'same-site',
          Authorization: 'Bearer prod-super-secret-token',
        },
        body: validChatBody,
      });
      expect(sameSiteWithoutOriginRes.status).toBe(403);

      // 10. Local development behavior (NODE_ENV=development on loopback)
      process.env.NODE_ENV = 'development';
      delete process.env.EFER_PROXY_ACCESS_TOKEN;
      delete process.env.ALLOW_UNAUTHENTICATED_PROXY;

      // Missing Origin, Referer, and Sec-Fetch-Site in local development without token -> 403
      const devMissingOrigin = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: validChatBody,
      });
      expect(devMissingOrigin.status).toBe(403);

      // Loopback browser request with matching Origin & Sec-Fetch-Site works in local dev
      const devLoopbackSameOrigin = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          'Sec-Fetch-Site': 'same-origin',
        },
        body: validChatBody,
      });
      expect(devLoopbackSameOrigin.status).toBe(200);

      // Proxied requests in local dev (x-forwarded-for or TRUST_PROXY) still require a token -> 403
      const devProxiedBlocked = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          'X-Forwarded-For': '203.0.113.42',
        },
        body: validChatBody,
      });
      expect(devProxiedBlocked.status).toBe(403);

      // Local dev with token configured still enforces token
      process.env.EFER_PROXY_ACCESS_TOKEN = 'dev-token';
      const devTokenMissing = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: validChatBody,
      });
      expect(devTokenMissing.status).toBe(401);
      const devTokenValid = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: base,
          'X-Efer-Access-Token': 'dev-token',
        },
        body: validChatBody,
      });
      expect(devTokenValid.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => hardenedServer.close(() => resolve()));
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = prevVercel;
      if (prevVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = prevVercelEnv;
      if (prevToken === undefined) delete process.env.EFER_PROXY_ACCESS_TOKEN;
      else process.env.EFER_PROXY_ACCESS_TOKEN = prevToken;
      if (prevAllowUnauth === undefined) delete process.env.ALLOW_UNAUTHENTICATED_PROXY;
      else process.env.ALLOW_UNAUTHENTICATED_PROXY = prevAllowUnauth;
      if (prevTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = prevTrustProxy;
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
    }
  });

  it('fails closed in an isolated node server.js process when NODE_ENV is unset (ordinary npm start)', async () => {
    const startSubprocess = async (extraEnv: Record<string, string>) => {
      const port = 34000 + Math.floor(Math.random() * 10000);
      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (
          v !== undefined &&
          !['NODE_ENV', 'VITEST', 'VERCEL', 'VERCEL_ENV', 'EFER_PROXY_ACCESS_TOKEN', 'ALLOW_UNAUTHENTICATED_PROXY'].includes(k)
        ) {
          cleanEnv[k] = v;
        }
      }
      const child = spawn(process.execPath, ['server.js'], {
        cwd: process.cwd(),
        env: { ...cleanEnv, PORT: String(port), ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const base = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${base}/api/health`);
          if (res.status === 200) {
            return { child, base };
          }
        } catch {
          // wait for server startup
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      child.kill('SIGTERM');
      throw new Error('Isolated server.js process failed to become healthy');
    };

    // 1. Default npm start (NODE_ENV unset, ALLOW_UNAUTHENTICATED_PROXY=true, no token) -> fails closed (403)
    const unauthProc = await startSubprocess({
      GROQ_API_KEY: 'gsk-subproc-secret',
      ALLOW_UNAUTHENTICATED_PROXY: 'true',
    });
    try {
      const healthRes = await fetch(`${unauthProc.base}/api/health`);
      expect(healthRes.status).toBe(200);

      const providersRes = (await (
        await fetch(`${unauthProc.base}/api/providers`)
      ).json()) as { accessBlockedUnconfigured?: boolean };
      expect(providersRes.accessBlockedUnconfigured).toBe(true);

      const chatRes = await fetch(`${unauthProc.base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: unauthProc.base,
        },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(chatRes.status).toBe(403);
    } finally {
      unauthProc.child.kill('SIGTERM');
    }

    // 2. Default npm start with EFER_PROXY_ACCESS_TOKEN set -> enforces token (401 without, reaches upstream with valid token)
    const authProc = await startSubprocess({
      EFER_PROXY_ACCESS_TOKEN: 'subproc-passcode-123',
    });
    try {
      const missingRes = await fetch(`${authProc.base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: authProc.base,
        },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(missingRes.status).toBe(401);

      // Valid X-Efer-Access-Token passes authentication and reaches server config check (503 because GROQ_API_KEY is unset)
      const authedRes = await fetch(`${authProc.base}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Efer-Access-Token': 'subproc-passcode-123',
        },
        body: JSON.stringify({
          modelId: 'proxy:groq-llama',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(authedRes.status).toBe(503);
    } finally {
      authProc.child.kill('SIGTERM');
    }
  });
});
