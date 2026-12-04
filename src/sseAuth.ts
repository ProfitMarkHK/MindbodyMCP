import { timingSafeEqual } from 'node:crypto';
import type http from 'node:http';

const LOOPBACK_ONLY_BIND_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function isLoopbackBindHost(host: string): boolean {
  return LOOPBACK_ONLY_BIND_HOSTS.has(host.trim().toLowerCase());
}

export function resolveSseAuthToken(
  host: string,
  rawToken: string | undefined,
  warn: (message: string) => void = console.error,
): string | undefined {
  const token = rawToken?.trim();
  if (token) {
    return token;
  }
  if (!isLoopbackBindHost(host)) {
    throw new Error(
      `Refusing to start the SSE transport on ${host} without MCP_AUTH_TOKEN. ` +
      'Set MCP_AUTH_TOKEN to a long random secret (clients send it as "Authorization: Bearer <token>"), ' +
      'or bind to 127.0.0.1 with --host / MCP_HOST.',
    );
  }
  warn(
    `WARNING: MCP_AUTH_TOKEN is not set. SSE clients are not authenticated; ` +
    `this is allowed only because the server is bound to loopback (${host}).`,
  );
  return undefined;
}

export function hasValidBearerToken(
  authorization: string | undefined,
  expected: string,
): boolean {
  const credential = bearerCredentialParsedWithoutRegex(authorization);
  return credential !== undefined && equalsInConstantTime(credential, expected);
}

function bearerCredentialParsedWithoutRegex(authorization: string | undefined): string | undefined {
  if (!authorization) {
    return undefined;
  }
  const value = authorization.trim();
  const scheme = 'bearer';
  if (value.length <= scheme.length || value.slice(0, scheme.length).toLowerCase() !== scheme) {
    return undefined;
  }
  const separator = value[scheme.length];
  if (separator !== ' ' && separator !== '\t') {
    return undefined;
  }
  return value.slice(scheme.length + 1).trim() || undefined;
}

function equalsInConstantTime(presentedText: string, expectedText: string): boolean {
  const presented = Buffer.from(presentedText, 'utf8');
  const wanted = Buffer.from(expectedText, 'utf8');
  if (presented.length !== wanted.length) {
    return false;
  }
  return timingSafeEqual(presented, wanted);
}

function isCorsPreflightOrHealthProbe(req: http.IncomingMessage): boolean {
  return req.method === 'OPTIONS' || (req.method === 'GET' && req.url === '/health');
}

type RequestListener = (req: http.IncomingMessage, res: http.ServerResponse) => unknown;

export function withBearerAuth(token: string | undefined, next: RequestListener): RequestListener {
  if (token === undefined) {
    return next;
  }
  return (req, res) => {
    if (!isCorsPreflightOrHealthProbe(req) && !hasValidBearerToken(req.headers.authorization, token)) {
      res.writeHead(401, {
        'Content-Type': 'text/plain',
        'WWW-Authenticate': 'Bearer',
      });
      res.end('Unauthorized');
      return;
    }
    return next(req, res);
  };
}
