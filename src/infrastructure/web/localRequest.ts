import type { IncomingMessage } from 'http';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/;

/** From this machine and from our own page: other sites open in the same browser are refused. */
export function isLocalRequest(req: IncomingMessage): boolean {
  const host = req.headers.host ?? '';
  const origin = req.headers.origin;
  return LOCAL_HOST.test(host) && (!origin || origin === `http://${host}`);
}
