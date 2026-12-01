import type { IncomingMessage, Server, ServerResponse } from 'node:http';

export interface ProductionServerOptions {
  fetchImpl?: typeof fetch;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
}

export type RateLimitCheck = (clientKey: string) => {
  allowed: boolean;
  retryAfterSec: number;
};

export function createRateLimiter(
  maxRequests?: number,
  windowMs?: number,
): RateLimitCheck;

export function sendJsonError(
  req: IncomingMessage,
  res: ServerResponse,
  statusCode: number,
  message: string,
  extraHeaders?: Record<string, string>,
): void;

export function forwardOpenAiCompatibleStream(
  upstreamRes: Response,
  req: IncomingMessage,
  res: ServerResponse,
  signal?: AbortSignal,
): Promise<void>;

export function forwardGeminiStream(
  upstreamRes: Response,
  req: IncomingMessage,
  res: ServerResponse,
  signal?: AbortSignal,
): Promise<void>;

export interface ApiHealthOptions {
  buildReady?: boolean;
}

export function handleApiHealth(
  req: IncomingMessage,
  res: ServerResponse,
  options?: ApiHealthOptions,
): void;

export function handleApiProviders(req: IncomingMessage, res: ServerResponse): void;

export function handleProxyChat(
  req: IncomingMessage,
  res: ServerResponse,
  fetchImpl: typeof fetch,
  checkRateLimit: RateLimitCheck,
): Promise<void>;

export function createProductionServer(
  distDir?: string,
  options?: ProductionServerOptions,
): Server;
