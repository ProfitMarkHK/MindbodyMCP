import http from 'node:http';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { runWithCacheScopeOrBypass, sharedLoginScope, type CacheScope } from './cache/scope.js';
import { runWithCaller, type CallerRenewal } from './api/callerContext.js';
import { callerTokenStore, type TokenStore } from './api/tokenStore.js';
import { SIGN_IN_CALLBACK_PATH, SIGN_IN_PATH } from './api/authMode.js';
import type { OAuthSignIn, SignInPage } from './api/oauthSignIn.js';

export interface AccessRefusal {
  refuse: string;
}

export type AccessJwtVerifier = (jwt: string | undefined) => Promise<string | AccessRefusal | undefined>;

function accessEmail(payload: Record<string, unknown>): string | undefined {
  return typeof payload.email === 'string' && payload.email.trim() !== '' ? payload.email : undefined;
}

function callerIdFromClaims(payload: Record<string, unknown>): string {
  return String(payload.email || payload.common_name || payload.sub || 'cloudflare-access');
}

export function createAccessJwtVerifier(opts: {
  teamDomain: string;
  aud: string;
  keys?: JWTVerifyGetKey;
  perUser?: boolean;
}): AccessJwtVerifier {
  const issuer = `https://${opts.teamDomain}`;
  const keys = opts.keys ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  return async (jwt) => {
    if (!jwt) return undefined;
    try {
      const { payload } = await jwtVerify(jwt, keys, {
        issuer,
        audience: opts.aud,
        algorithms: ['RS256'],
        requiredClaims: ['exp'],
      });
      const email = accessEmail(payload);
      if (opts.perUser && !email) {
        return {
          refuse: `Service tokens and other headless callers are not supported on a remote server; sign in from a browser at ${SIGN_IN_PATH}`,
        };
      }
      return callerIdFromClaims(payload);
    } catch (error) {
      console.error(`[mcp] Access JWT rejected: ${(error as { code?: string }).code ?? (error as Error).name}`);
      return undefined;
    }
  };
}

export interface HttpServerOptions {
  createServer: () => Server;
  port: number;
  host: string;
  verifyAccessJwt?: AccessJwtVerifier;
  allowUnauthenticated?: boolean;
  allowedHosts?: string[];
  version?: string;
  cacheScopeFor?: (caller: string) => CacheScope | undefined;
  tokenStore?: TokenStore;
  renewal?: CallerRenewal;
  signIn?: OAuthSignIn;
  fixedCaller?: string;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const hostnameOf = (hostHeader: string): string =>
  hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0];

const json = (res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

const requestPath = (req: http.IncomingMessage): string => (req.url ?? '').split('?')[0];

const isHealthCheck = (path: string, method: string | undefined): boolean =>
  path === '/health' && method === 'GET';

function rejectInvalidHost(req: http.IncomingMessage, res: http.ServerResponse, opts: HttpServerOptions): boolean {
  const hostHeader = req.headers.host ?? '';
  if (opts.allowUnauthenticated && !LOOPBACK_HOSTS.has(hostnameOf(hostHeader))) {
    json(res, 403, { error: 'Invalid Host header' });
    return true;
  }
  if (opts.allowedHosts?.length && !opts.allowedHosts.includes(hostHeader)) {
    json(res, 403, { error: 'Invalid Host header' });
    return true;
  }
  return false;
}

async function requireCaller(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  verifyAccessJwt: AccessJwtVerifier | undefined,
): Promise<string | undefined> {
  if (!verifyAccessJwt) return 'anonymous';
  const header = req.headers['cf-access-jwt-assertion'];
  const verified = await verifyAccessJwt(Array.isArray(header) ? header[0] : header);
  if (verified === undefined) {
    json(res, 401, { error: 'Unauthorized' });
    return undefined;
  }
  if (typeof verified !== 'string') {
    json(res, 403, { error: verified.refuse });
    return undefined;
  }
  return verified;
}

const LOGGABLE_LABEL = /^[\w./-]{1,64}$/;

const loggableLabel = (value: unknown): string => {
  if (typeof value !== 'string' || !value) return 'unknown';
  return LOGGABLE_LABEL.test(value) ? value : 'invalid';
};

export function mcpToolLabel(message: JSONRPCMessage): string {
  if (!('method' in message)) return 'unknown';
  if (message.method !== 'tools/call') return loggableLabel(message.method);
  return loggableLabel((message.params as { name?: unknown } | undefined)?.name);
}

async function handleMcpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpServerOptions,
  verifiedCaller: string,
): Promise<void> {
  const who = opts.fixedCaller ?? verifiedCaller;
  const startedAt = new Date().toISOString();
  const tools: string[] = [];
  let logged = false;
  const toolField = () => `tool=${tools.length ? tools.join(',') : 'unknown'}`;
  const logRequest = () => {
    if (logged) return;
    logged = true;
    console.error(`[mcp] ${startedAt} POST /mcp client=${who} ${toolField()}`);
  };
  let server: Server | undefined;
  let transport: StreamableHTTPServerTransport | undefined;
  res.on('close', () => {
    void transport?.close();
    void server?.close();
  });
  try {
    const scope = opts.cacheScopeFor ? opts.cacheScopeFor(who) : sharedLoginScope();
    const tokens = opts.tokenStore ?? callerTokenStore;
    server = opts.createServer();
    transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    transport.onmessage = (message) => {
      if (tools.push(mcpToolLabel(message)) === 1) queueMicrotask(logRequest);
    };
    const connected = { server, transport };
    await runWithCaller({ caller: who, tokens, renewal: opts.renewal }, () =>
      runWithCacheScopeOrBypass(scope, async () => {
        await connected.server.connect(connected.transport);
        await connected.transport.handleRequest(req, res);
      })
    );
    logRequest();
  } catch (error) {
    logRequest();
    console.error(`[mcp] request failed client=${who} ${toolField()}:`, error);
    if (!res.headersSent) {
      json(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
}

export const SIGN_IN_CALLBACK_BODY_LIMIT_BYTES = 64 * 1024;

type FormBody = { params: URLSearchParams } | { status: number; error: string };

async function readFormBody(req: http.IncomingMessage): Promise<FormBody> {
  const contentType = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/x-www-form-urlencoded') {
    return { status: 415, error: 'Unsupported Media Type' };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > SIGN_IN_CALLBACK_BODY_LIMIT_BYTES) return { status: 413, error: 'Payload Too Large' };
    chunks.push(chunk as Buffer);
  }
  return { params: new URLSearchParams(Buffer.concat(chunks).toString('utf8')) };
}

async function handleSignInRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  signIn: OAuthSignIn,
  who: string,
  path: string
): Promise<void> {
  if (path === SIGN_IN_PATH) {
    if (req.method !== 'GET') {
      json(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET' });
      return;
    }
    console.error(`[auth] sign-in started client=${who}`);
    res.writeHead(302, { Location: signIn.start(who), 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    json(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
    return;
  }
  let answer: SignInPage;
  try {
    const body = await readFormBody(req);
    if ('error' in body) {
      json(res, body.status, { error: body.error });
      return;
    }
    answer = await signIn.callback(who, body.params);
  } catch {
    console.error(`[auth] sign-in request failed client=${who}`);
    json(res, 500, { error: 'Internal server error' });
    return;
  }
  console.error(`[auth] sign-in callback client=${who} status=${answer.status}`);
  res.writeHead(answer.status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(answer.html);
}

export function createHttpServer(opts: HttpServerOptions): http.Server {
  const { verifyAccessJwt, allowUnauthenticated } = opts;
  if (verifyAccessJwt && allowUnauthenticated) {
    throw new Error('MCP_ALLOW_UNAUTHENTICATED cannot be combined with Cloudflare Access auth');
  }
  if (!verifyAccessJwt && !allowUnauthenticated) {
    throw new Error('Refusing to serve HTTP with no auth: set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD (or MCP_ALLOW_UNAUTHENTICATED=true with a loopback host for local use)');
  }
  if (allowUnauthenticated && !LOOPBACK_HOSTS.has(opts.host)) {
    throw new Error(`MCP_ALLOW_UNAUTHENTICATED requires binding to a loopback host (got ${opts.host}); it would expose the studio's Mindbody login`);
  }

  return trackConnections(http.createServer(async (req, res) => {
    const path = requestPath(req);

    if (isHealthCheck(path, req.method)) {
      return json(res, 200, { status: 'healthy', server: 'mindbody-mcp', version: opts.version, transport: 'http' });
    }

    if (rejectInvalidHost(req, res, opts)) return;

    const signIn = opts.signIn;
    if (path === SIGN_IN_PATH || path === SIGN_IN_CALLBACK_PATH) {
      if (!signIn) return json(res, 404, { error: 'Not Found' });
      const who = await requireCaller(req, res, verifyAccessJwt);
      if (who === undefined) return;
      await handleSignInRequest(req, res, signIn, who, path);
      return;
    }

    if (path !== '/mcp') return json(res, 404, { error: 'Not Found' });

    const who = await requireCaller(req, res, verifyAccessJwt);
    if (who === undefined) return;

    if (req.method !== 'POST') {
      return json(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
    }

    await handleMcpRequest(req, res, opts, who);
  }));
}

const openSockets = new WeakMap<http.Server, Set<import('node:net').Socket>>();

export function trackConnections(httpServer: http.Server): http.Server {
  const sockets = new Set<import('node:net').Socket>();
  openSockets.set(httpServer, sockets);
  httpServer.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return httpServer;
}

export function gracefulClose(httpServer: http.Server, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      httpServer.closeAllConnections();
      for (const socket of openSockets.get(httpServer) ?? []) socket.destroy();
    }, timeoutMs);
    httpServer.close(() => {
      clearTimeout(timer);
      resolve();
    });
    httpServer.closeIdleConnections();
  });
}

export const SHUTDOWN_GRACE_MS = 25_000;

export async function startHttpServer(opts: HttpServerOptions): Promise<http.Server> {
  const httpServer = createHttpServer(opts);
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(opts.port, opts.host, () => resolve());
  });
  console.error(`Mindbody MCP Server (HTTP) listening on ${opts.host}:${opts.port}`);
  const signInRoute = opts.signIn ? `   Sign-in: ${SIGN_IN_PATH}` : '';
  console.error(`MCP endpoint: /mcp   Health check: /health   Auth: ${opts.verifyAccessJwt ? 'Cloudflare Access JWT' : 'NONE (loopback only)'}${signInRoute}`);

  const shutdown = (signal: string) => {
    console.error(`Shutting down HTTP server (${signal}), draining in-flight requests...`);
    void gracefulClose(httpServer, SHUTDOWN_GRACE_MS).then(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return httpServer;
}
