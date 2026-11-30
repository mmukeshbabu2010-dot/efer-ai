import { createRateLimiter, handleProxyChat, sendJsonError } from '../server.js';

export const config = {
  api: {
    bodyParser: false,
  },
};

const rateLimiter = createRateLimiter(30, 60_000);

export default async function handler(req, res) {
  const method = req.method ?? 'POST';
  if (method !== 'POST') {
    sendJsonError(req, res, 405, 'Method Not Allowed.', { Allow: 'POST' });
    return;
  }
  await handleProxyChat(req, res, fetch, rateLimiter);
}
