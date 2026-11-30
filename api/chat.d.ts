import type { IncomingMessage, ServerResponse } from 'node:http';

export const config: { api: { bodyParser: boolean } };

export default function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void>;
