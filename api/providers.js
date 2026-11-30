import { handleApiProviders, sendJsonError } from '../server.js';

export default function handler(req, res) {
  const method = req.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') {
    sendJsonError(req, res, 405, 'Method Not Allowed.', { Allow: 'GET, HEAD' });
    return;
  }
  handleApiProviders(req, res);
}
