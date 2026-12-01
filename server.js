import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const DEFAULT_HOST = '0.0.0.0';
const MAX_CHAT_BODY_BYTES = 1_048_576; // 1 MB
const MAX_SSE_BUFFER_BYTES = 1_048_576; // 1 MB per SSE line buffer
const MAX_CHAT_MESSAGES = 64;
const MAX_MESSAGE_CHARS = 64_000;
const MAX_TOTAL_CHARS = 200_000;
const DEFAULT_RATE_LIMIT_MAX = 30;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const UPSTREAM_TIMEOUT_MS = 45_000;
const DEFAULT_UPSTREAM_MAX_TOKENS = 2048;
const MAX_UPSTREAM_MAX_TOKENS = 4096;

const ALLOWED_PROXY_MODELS = new Set([
  'proxy:groq-llama',
  'proxy:openrouter',
]);

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? 'application/octet-stream';
}

function getCacheControl(relativePath, ext) {
  if (ext === '.html') {
    return 'no-cache';
  }
  if (relativePath.startsWith('assets/') || relativePath.startsWith('fonts/')) {
    return 'public, max-age=31536000, immutable';
  }
  return 'public, max-age=3600';
}

function withSecurityHeaders(req, headers = {}) {
  const merged = {
    ...SECURITY_HEADERS,
    ...headers,
  };
  if (req?.headers?.['x-forwarded-proto'] === 'https') {
    merged['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return merged;
}

function hasHiddenPathSegment(relativePath) {
  return relativePath
    .split(/[\\/]+/)
    .some((segment) => segment.startsWith('.'));
}

async function resolveSafeStaticFile(realDistDir, candidatePath) {
  try {
    const realCandidate = await fs.realpath(candidatePath);
    if (
      realCandidate !== realDistDir &&
      !realCandidate.startsWith(`${realDistDir}${path.sep}`)
    ) {
      return null;
    }
    const stat = await fs.stat(realCandidate);
    return stat.isFile() ? realCandidate : null;
  } catch {
    return null;
  }
}

export function sendJsonError(req, res, statusCode, message, extraHeaders = {}) {
  res.writeHead(
    statusCode,
    withSecurityHeaders(req, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, private',
      ...extraHeaders,
    }),
  );
  res.end(JSON.stringify({ error: message }));
}

function resolveExpectedHost(req) {
  const trustProxy = process.env.TRUST_PROXY === 'true' || process.env.VERCEL === '1';
  const forwardedHost = trustProxy ? req.headers['x-forwarded-host'] : undefined;
  const rawHost = Array.isArray(forwardedHost)
    ? forwardedHost[0]
    : forwardedHost ?? req.headers.host;
  if (typeof rawHost !== 'string' || !rawHost.trim()) {
    return null;
  }
  return rawHost.split(',')[0].trim().toLowerCase();
}

function evaluateOriginSecurity(req) {
  const rawFetchSite = req.headers['sec-fetch-site'];
  if (rawFetchSite !== undefined && typeof rawFetchSite !== 'string') {
    return { valid: false, hasOriginProof: false };
  }
  const fetchSite = typeof rawFetchSite === 'string' ? rawFetchSite.trim().toLowerCase() : '';
  const expectedHost = resolveExpectedHost(req);
  const originHeader = req.headers.origin;
  const refererHeader = req.headers.referer;

  if (fetchSite) {
    if (fetchSite === 'cross-site' || fetchSite === 'none') {
      return { valid: false, hasOriginProof: false };
    }
    if (fetchSite === 'same-site' && originHeader === undefined) {
      return { valid: false, hasOriginProof: false };
    }
    if (fetchSite !== 'same-origin' && fetchSite !== 'same-site') {
      return { valid: false, hasOriginProof: false };
    }
  }

  let hasOriginProof = fetchSite === 'same-origin';

  if (originHeader !== undefined) {
    if (typeof originHeader !== 'string') {
      return { valid: false, hasOriginProof: false };
    }
    try {
      const originUrl = new URL(originHeader);
      if (
        (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') ||
        !expectedHost ||
        originUrl.host.toLowerCase() !== expectedHost
      ) {
        return { valid: false, hasOriginProof: false };
      }
      hasOriginProof = true;
    } catch {
      return { valid: false, hasOriginProof: false };
    }
  }

  if (refererHeader !== undefined) {
    if (typeof refererHeader !== 'string') {
      return { valid: false, hasOriginProof: false };
    }
    try {
      const refererUrl = new URL(refererHeader);
      if (
        (refererUrl.protocol !== 'http:' && refererUrl.protocol !== 'https:') ||
        !expectedHost ||
        refererUrl.host.toLowerCase() !== expectedHost
      ) {
        return { valid: false, hasOriginProof: false };
      }
      hasOriginProof = true;
    } catch {
      return { valid: false, hasOriginProof: false };
    }
  }

  return { valid: true, hasOriginProof };
}

function getConfiguredProxyToken() {
  return typeof process.env.EFER_PROXY_ACCESS_TOKEN === 'string'
    ? process.env.EFER_PROXY_ACCESS_TOKEN.trim()
    : '';
}

function isProductionDeployment() {
  if (process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV)) {
    return true;
  }
  const nodeEnv = String(process.env.NODE_ENV ?? '').trim().toLowerCase();
  return nodeEnv !== 'development' && nodeEnv !== 'test';
}

function isLoopbackSocketAddress(rawAddress) {
  if (typeof rawAddress !== 'string') return false;
  const normalized = rawAddress.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

function isLoopbackHostHeader(rawHost) {
  if (typeof rawHost !== 'string' || !rawHost.trim()) return false;
  const firstHost = rawHost.split(',')[0].trim();
  try {
    const parsed = new URL(`http://${firstHost}`);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  } catch {
    return false;
  }
}

function hasReverseProxyHeaders(req) {
  const headers = req?.headers ?? {};
  return Boolean(
    headers['x-forwarded-for'] ||
      headers['x-forwarded-host'] ||
      headers['x-real-ip'] ||
      headers.forwarded,
  );
}

function isLoopbackRequest(req) {
  if (
    process.env.TRUST_PROXY === 'true' ||
    process.env.VERCEL === '1' ||
    Boolean(process.env.VERCEL_ENV)
  ) {
    return false;
  }
  if (hasReverseProxyHeaders(req)) {
    return false;
  }
  return (
    isLoopbackSocketAddress(req?.socket?.remoteAddress) &&
    isLoopbackHostHeader(req?.headers?.host)
  );
}

function isPublicProxyUnconfiguredBlocked(req) {
  if (getConfiguredProxyToken()) {
    return false;
  }
  if (isProductionDeployment()) {
    return true;
  }
  return !isLoopbackRequest(req);
}

function extractProxyAccessToken(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  const altHeader = req.headers['x-efer-access-token'];
  if (typeof altHeader === 'string' && altHeader.trim()) {
    return altHeader.trim();
  }
  return '';
}

function hasValidProxyToken(req, configuredToken) {
  if (!configuredToken) return true;
  const candidate = extractProxyAccessToken(req);
  if (!candidate) return false;
  const expectedDigest = crypto.createHash('sha256').update(configuredToken, 'utf8').digest();
  const actualDigest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  return crypto.timingSafeEqual(expectedDigest, actualDigest);
}

function getClientIp(req) {
  if (process.env.TRUST_PROXY === 'true' || process.env.VERCEL === '1') {
    const realIp = req.headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) {
      return realIp.trim();
    }
    const forwardedFor = req.headers['x-forwarded-for'];
    const rawForwarded = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
    if (typeof rawForwarded === 'string' && rawForwarded.trim()) {
      return rawForwarded.split(',')[0].trim();
    }
  }
  const socketIp = req.socket?.remoteAddress ?? 'unknown';
  return socketIp;
}

export function createRateLimiter(
  maxRequests = DEFAULT_RATE_LIMIT_MAX,
  windowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
) {
  const buckets = new Map();

  return (clientKey) => {
    const now = Date.now();
    const cutoff = now - windowMs;
    const recent = (buckets.get(clientKey) ?? []).filter((ts) => ts > cutoff);

    if (recent.length >= maxRequests) {
      buckets.set(clientKey, recent);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - now) / 1000));
      return { allowed: false, retryAfterSec };
    }

    recent.push(now);
    buckets.set(clientKey, recent);

    if (buckets.size > 1000) {
      for (const [key, timestamps] of buckets.entries()) {
        if (timestamps.every((ts) => ts <= cutoff)) {
          buckets.delete(key);
        }
      }
    }

    return { allowed: true, retryAfterSec: 0 };
  };
}

async function readJsonBody(req, maxBytes = MAX_CHAT_BODY_BYTES) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      throw Object.assign(new Error('Request payload too large.'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }

  if (chunks.length === 0 && req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
        throw Object.assign(new Error('Request payload too large.'), { statusCode: 413 });
      }
      try {
        return JSON.parse(req.body);
      } catch {
        throw Object.assign(new Error('Invalid JSON payload.'), { statusCode: 400 });
      }
    }
    if (typeof req.body === 'object' && req.body !== null) {
      const serialized = JSON.stringify(req.body);
      if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
        throw Object.assign(new Error('Request payload too large.'), { statusCode: 413 });
      }
      return req.body;
    }
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) {
    throw Object.assign(new Error('Request body is required.'), { statusCode: 400 });
  }

  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Invalid JSON payload.'), { statusCode: 400 });
  }
}

function normalizeIncomingMessages(rawMessages) {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return { error: 'Non-empty messages array is required.', messages: [] };
  }
  if (rawMessages.length > MAX_CHAT_MESSAGES) {
    return {
      error: `Messages array exceeds limit (${MAX_CHAT_MESSAGES} items).`,
      messages: [],
    };
  }

  const normalized = [];
  let totalChars = 0;

  for (const msg of rawMessages) {
    if (
      !msg ||
      typeof msg !== 'object' ||
      (msg.role !== 'system' && msg.role !== 'user' && msg.role !== 'assistant') ||
      typeof msg.content !== 'string'
    ) {
      continue;
    }

    const trimmed = msg.content.trim();
    if (!trimmed) continue;
    if (msg.content.length > MAX_MESSAGE_CHARS) {
      return {
        error: `Individual message exceeds ${MAX_MESSAGE_CHARS} characters.`,
        messages: [],
      };
    }

    totalChars += msg.content.length;
    if (totalChars > MAX_TOTAL_CHARS) {
      return {
        error: `Combined prompt payload exceeds ${MAX_TOTAL_CHARS} characters.`,
        messages: [],
      };
    }

    normalized.push({
      role: msg.role,
      content: msg.content,
    });
  }

  if (normalized.length === 0) {
    return { error: 'At least one valid non-empty message is required.', messages: [] };
  }

  return { error: null, messages: normalized };
}

function writeSseText(res, text) {
  if (!text) return;
  res.write(`data: ${JSON.stringify({ text })}\n\n`);
}

export async function forwardOpenAiCompatibleStream(upstreamRes, req, res, signal) {
  const contentType = upstreamRes.headers.get('content-type') ?? '';
  if (!upstreamRes.body || contentType.includes('application/json')) {
    const data = await upstreamRes.json();
    const text = data?.choices?.[0]?.message?.content ?? '';
    res.writeHead(
      200,
      withSecurityHeaders(req, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, private',
      }),
    );
    res.end(JSON.stringify({ text }));
    return;
  }

  res.writeHead(
    200,
    withSecurityHeaders(req, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, private',
      Connection: 'keep-alive',
    }),
  );

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;
  let sawFinishReason = false;
  let bufferOverflow = false;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const processLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(':') || !line.startsWith('data:')) return false;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      sawDone = true;
      res.write('data: [DONE]\n\n');
      res.end();
      return true;
    }
    try {
      const parsed = JSON.parse(payload);
      const choice = parsed?.choices?.[0];
      if (choice?.finish_reason) {
        sawFinishReason = true;
      }
      const text = choice?.delta?.content ?? '';
      writeSseText(res, text);
    } catch {
      // Ignore malformed keepalive chunk
    }
    return false;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        bufferOverflow = true;
        await reader.cancel();
        break;
      }
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        if (processLine(rawLine)) {
          return;
        }
      }
    }

    if (!bufferOverflow && buffer.trim().length > 0) {
      for (const rawLine of buffer.split('\n')) {
        if (processLine(rawLine)) {
          return;
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted || res.destroyed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }

  if (!bufferOverflow && !signal?.aborted && !res.destroyed && !res.writableEnded && (sawDone || sawFinishReason)) {
    res.write('data: [DONE]\n\n');
  }
  if (!res.writableEnded) {
    res.end();
  }
}

export async function forwardGeminiStream(upstreamRes, req, res, signal) {
  const contentType = upstreamRes.headers.get('content-type') ?? '';
  if (!upstreamRes.body || contentType.includes('application/json')) {
    const data = await upstreamRes.json();
    const parts = data?.candidates?.[0]?.content?.parts ?? [];
    const text = parts.map((p) => p?.text ?? '').join('');
    res.writeHead(
      200,
      withSecurityHeaders(req, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, private',
      }),
    );
    res.end(JSON.stringify({ text }));
    return;
  }

  res.writeHead(
    200,
    withSecurityHeaders(req, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, private',
      Connection: 'keep-alive',
    }),
  );

  const reader = upstreamRes.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;
  let sawFinishReason = false;
  let bufferOverflow = false;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const processLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line || line.startsWith(':') || !line.startsWith('data:')) return false;
    const payload = line.slice(5).trim();
    if (!payload) return false;
    if (payload === '[DONE]') {
      sawDone = true;
      res.write('data: [DONE]\n\n');
      res.end();
      return true;
    }
    try {
      const parsed = JSON.parse(payload);
      const candidate = parsed?.candidates?.[0];
      if (typeof candidate?.finishReason === 'string' && candidate.finishReason.length > 0) {
        sawFinishReason = true;
      }
      const parts = candidate?.content?.parts ?? [];
      for (const part of parts) {
        if (typeof part?.text === 'string' && part.text.length > 0) {
          writeSseText(res, part.text);
        }
      }
    } catch {
      // Ignore malformed SSE comment
    }
    return false;
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        buffer += decoder.decode();
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      if (buffer.length > MAX_SSE_BUFFER_BYTES) {
        bufferOverflow = true;
        await reader.cancel();
        break;
      }
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        if (processLine(rawLine)) {
          return;
        }
      }
    }

    if (!bufferOverflow && buffer.trim().length > 0) {
      for (const rawLine of buffer.split('\n')) {
        if (processLine(rawLine)) {
          return;
        }
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted || res.destroyed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }

  if (
    !bufferOverflow &&
    !signal?.aborted &&
    !res.destroyed &&
    !res.writableEnded &&
    (sawDone || sawFinishReason)
  ) {
    res.write('data: [DONE]\n\n');
  }
  if (!res.writableEnded) {
    res.end();
  }
}

export function handleApiHealth(req, res, options = {}) {
  const method = req.method ?? 'GET';
  const payload =
    typeof options.buildReady === 'boolean'
      ? { status: 'ok', buildReady: options.buildReady }
      : { status: 'ok' };
  res.writeHead(
    200,
    withSecurityHeaders(req, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, private',
    }),
  );
  res.end(method === 'HEAD' ? undefined : JSON.stringify(payload));
}

export function handleApiProviders(req, res) {
  const method = req.method ?? 'GET';
  const configuredToken = getConfiguredProxyToken();
  const body = JSON.stringify({
    configured: {
      gemini: false,
      groq: Boolean(process.env.GROQ_API_KEY),
      openrouter: Boolean(process.env.OPENROUTER_API_KEY),
    },
    authRequired: Boolean(configuredToken),
    accessBlockedUnconfigured: isPublicProxyUnconfiguredBlocked(req),
    note: 'API keys remain strictly server-side. Production deployments require EFER_PROXY_ACCESS_TOKEN. Gemini is deferred pending eligibility review.',
  });
  res.writeHead(
    200,
    withSecurityHeaders(req, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, private',
    }),
  );
  res.end(method === 'HEAD' ? undefined : body);
}

export async function handleProxyChat(req, res, fetchImpl, checkRateLimit) {
  const originCheck = evaluateOriginSecurity(req);
  if (!originCheck.valid) {
    sendJsonError(req, res, 403, 'Cross-origin API requests are not permitted.');
    return;
  }

  if (isPublicProxyUnconfiguredBlocked(req)) {
    sendJsonError(
      req,
      res,
      403,
      'Server proxy is disabled until EFER_PROXY_ACCESS_TOKEN is configured.',
    );
    return;
  }

  const configuredToken = getConfiguredProxyToken();
  if (configuredToken && !hasValidProxyToken(req, configuredToken)) {
    sendJsonError(
      req,
      res,
      401,
      'Server proxy access passcode is required or invalid.',
      { 'WWW-Authenticate': 'Bearer' },
    );
    return;
  }

  if (!originCheck.hasOriginProof && !configuredToken) {
    sendJsonError(
      req,
      res,
      403,
      'Same-origin request headers are required when no proxy access token is configured.',
    );
    return;
  }

  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    sendJsonError(req, res, 415, 'Content-Type must be application/json.');
    return;
  }

  const rateResult = checkRateLimit(getClientIp(req));
  if (!rateResult.allowed) {
    sendJsonError(
      req,
      res,
      429,
      'Rate limit exceeded. Please wait before sending another request.',
      { 'Retry-After': String(rateResult.retryAfterSec) },
    );
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJsonError(req, res, err?.statusCode ?? 400, err?.message ?? 'Invalid request body.');
    return;
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    sendJsonError(req, res, 400, 'Request body must be a JSON object.');
    return;
  }

  const modelId = typeof body?.modelId === 'string' ? body.modelId.trim() : '';
  if (modelId === 'proxy:gemini-flash') {
    sendJsonError(
      req,
      res,
      403,
      'Gemini provider is currently disabled pending age eligibility and provider terms review.',
    );
    return;
  }

  if (!ALLOWED_PROXY_MODELS.has(modelId)) {
    sendJsonError(req, res, 400, 'Unsupported or invalid model identifier.');
    return;
  }

  const { error: msgError, messages } = normalizeIncomingMessages(body?.messages);
  if (msgError) {
    sendJsonError(req, res, 400, msgError);
    return;
  }

  const requestedMaxTokens =
    typeof body?.maxOutputTokens === 'number' && Number.isFinite(body.maxOutputTokens)
      ? Math.min(MAX_UPSTREAM_MAX_TOKENS, Math.max(1, Math.trunc(body.maxOutputTokens)))
      : DEFAULT_UPSTREAM_MAX_TOKENS;

  const controller = new AbortController();
  const timeoutTimer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  const handleDisconnect = () => {
    clearTimeout(timeoutTimer);
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  req.on('aborted', handleDisconnect);
  res.on('close', handleDisconnect);

  try {
    if (modelId === 'proxy:groq-llama' || modelId === 'proxy:openrouter') {
      const isGroq = modelId === 'proxy:groq-llama';
      const apiKey = isGroq ? process.env.GROQ_API_KEY : process.env.OPENROUTER_API_KEY;
      const envName = isGroq ? 'GROQ_API_KEY' : 'OPENROUTER_API_KEY';

      if (!apiKey) {
        sendJsonError(req, res, 503, `${envName} is not configured on the server.`);
        return;
      }

      const endpoint = isGroq
        ? 'https://api.groq.com/openai/v1/chat/completions'
        : 'https://openrouter.ai/api/v1/chat/completions';
      const upstreamModel = isGroq ? 'llama-3.3-70b-versatile' : 'openrouter/auto';

      const upstreamRes = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: upstreamModel,
          stream: true,
          max_tokens: requestedMaxTokens,
          messages,
        }),
        signal: controller.signal,
      });

      if (!upstreamRes.ok) {
        sendJsonError(
          req,
          res,
          upstreamRes.status,
          `Upstream provider HTTP ${upstreamRes.status}.`,
        );
        return;
      }

      await forwardOpenAiCompatibleStream(upstreamRes, req, res, controller.signal);
      return;
    }
  } catch (err) {
    if (err?.name === 'AbortError' || controller.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!res.headersSent) {
      sendJsonError(req, res, 502, 'Upstream AI provider request failed.');
    } else if (!res.writableEnded) {
      res.end();
    }
  } finally {
    clearTimeout(timeoutTimer);
    req.off('aborted', handleDisconnect);
    res.off('close', handleDisconnect);
  }
}

export function createProductionServer(
  distDir = path.resolve(process.cwd(), 'dist'),
  options = {},
) {
  const resolvedDistDir = path.resolve(distDir);
  const indexHtmlPath = path.join(resolvedDistDir, 'index.html');
  const fetchImpl = options.fetchImpl ?? fetch;
  const checkRateLimit = createRateLimiter(
    options.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX,
    options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
  );

  return http.createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';

    let pathname = '/';
    try {
      const parsed = new URL(rawUrl, 'http://localhost');
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      res.writeHead(
        400,
        withSecurityHeaders(req, {
          'Content-Type': 'text/plain; charset=utf-8',
        }),
      );
      res.end('Bad Request');
      return;
    }

    if (pathname.includes('\0')) {
      res.writeHead(
        400,
        withSecurityHeaders(req, {
          'Content-Type': 'text/plain; charset=utf-8',
        }),
      );
      res.end('Bad Request');
      return;
    }

    let realDistDir = resolvedDistDir;
    try {
      realDistDir = await fs.realpath(resolvedDistDir);
    } catch {
      realDistDir = resolvedDistDir;
    }

    if (pathname === '/health' || pathname === '/api/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJsonError(req, res, 405, 'Method Not Allowed.', { Allow: 'GET, HEAD' });
        return;
      }
      const buildReady = (await resolveSafeStaticFile(realDistDir, indexHtmlPath)) !== null;
      handleApiHealth(req, res, { buildReady });
      return;
    }

    if (pathname === '/api/providers' && (method === 'GET' || method === 'HEAD')) {
      handleApiProviders(req, res);
      return;
    }

    if (pathname === '/api/chat') {
      if (method === 'POST') {
        await handleProxyChat(req, res, fetchImpl, checkRateLimit);
        return;
      }
      sendJsonError(req, res, 405, 'Method Not Allowed.', { Allow: 'POST' });
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJsonError(req, res, 404, 'API endpoint not found.');
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(
        405,
        withSecurityHeaders(req, {
          'Content-Type': 'text/plain; charset=utf-8',
          Allow: 'GET, HEAD',
        }),
      );
      res.end('Method Not Allowed');
      return;
    }

    const sanitizedRelative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    if (hasHiddenPathSegment(sanitizedRelative)) {
      res.writeHead(
        403,
        withSecurityHeaders(req, {
          'Content-Type': 'text/plain; charset=utf-8',
        }),
      );
      res.end('Forbidden');
      return;
    }

    const candidatePath = path.resolve(realDistDir, sanitizedRelative);

    if (
      candidatePath !== realDistDir &&
      !candidatePath.startsWith(`${realDistDir}${path.sep}`)
    ) {
      res.writeHead(
        403,
        withSecurityHeaders(req, {
          'Content-Type': 'text/plain; charset=utf-8',
        }),
      );
      res.end('Forbidden');
      return;
    }

    let fileToServe = await resolveSafeStaticFile(realDistDir, candidatePath);
    let servedRelativePath = sanitizedRelative;

    if (!fileToServe) {
      const hasExtension = path.extname(sanitizedRelative) !== '';
      if (!hasExtension) {
        const spaIndex = await resolveSafeStaticFile(realDistDir, indexHtmlPath);
        if (spaIndex) {
          fileToServe = spaIndex;
          servedRelativePath = 'index.html';
        }
      }
    }

    if (!fileToServe) {
      const hasBuild = (await resolveSafeStaticFile(realDistDir, indexHtmlPath)) !== null;
      if (!hasBuild) {
        res.writeHead(
          503,
          withSecurityHeaders(req, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          }),
        );
        res.end('Production build not found in dist/. Run "npm run build" before starting.');
        return;
      }

      res.writeHead(
        404,
        withSecurityHeaders(req, {
          'Content-Type': 'text/plain; charset=utf-8',
        }),
      );
      res.end('Not Found');
      return;
    }

    try {
      const data = await fs.readFile(fileToServe);
      const ext = path.extname(fileToServe).toLowerCase();
      res.writeHead(
        200,
        withSecurityHeaders(req, {
          'Content-Type': getMimeType(fileToServe),
          'Content-Length': data.byteLength,
          'Cache-Control': getCacheControl(servedRelativePath, ext),
        }),
      );
      if (method === 'HEAD') {
        res.end();
      } else {
        res.end(data);
      }
    } catch {
      res.writeHead(
        500,
        withSecurityHeaders(req, {
          'Content-Type': 'text/plain; charset=utf-8',
        }),
      );
      res.end('Internal Server Error');
    }
  });
}

const isExecutedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isExecutedDirectly) {
  const server = createProductionServer();
  server.listen(DEFAULT_PORT, DEFAULT_HOST, () => {
    console.log(`EFER AI server listening on http://${DEFAULT_HOST}:${DEFAULT_PORT}`);
  });
}
