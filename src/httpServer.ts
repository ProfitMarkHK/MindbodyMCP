import http from 'node:http';
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { runWithCacheScope, sharedLoginScope, type CacheScope } from './cache/scope.js';
import { runWithCaller, type CallerContext } from './api/callerContext.js';
import { callerTokenStore, type TokenStore } from './api/tokenStore.js';
import { AUTH_MODE_ENV, isPerUserAuthMode, SIGN_IN_PATH } from './api/authMode.js';
import { CALLBACK_PATH, SignInFlow, type SignInOptions, type SignInOutcome, type TokenCheck } from './api/signIn.js';
import { CallerTokenRefresher } from './api/tokenRefresh.js';

export interface AccessRefusal {
  refuse: string;
}

export type AccessJwtVerifier = (jwt: string | undefined) => Promise<string | AccessRefusal | undefined>;

function accessIdentity(payload: JWTPayload, perUser: boolean | undefined): string | AccessRefusal {
  const email = typeof payload.email === 'string' && payload.email.trim() !== '' ? payload.email : undefined;
  if (perUser && !email) {
    return {
      refuse: `Service tokens and other headless callers are not supported in per-user mode; sign in from a browser at ${SIGN_IN_PATH}`,
    };
  }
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
      return accessIdentity(payload, opts.perUser);
    } catch (error) {
      console.error(`[mcp] Access JWT rejected: ${(error as { code?: string }).code ?? (error as Error).name}`);
      return undefined;
    }
  };
}

export const NO_SIGN_IN_PRINCIPAL_PREFIX = 'no-sign-in:';

export function perUserCacheScopeFor(tokens: TokenStore): (caller: string) => CacheScope {
  return (caller) => {
    const subject = tokens.get(caller)?.subject?.trim();
    return {
      siteId: sharedLoginScope().siteId,
      principal: subject || `${NO_SIGN_IN_PRINCIPAL_PREFIX}${caller}`,
    };
  };
}

export function cacheScopeForAuthMode(
  tokenStore: TokenStore | undefined
): ((caller: string) => CacheScope) | undefined {
  if (!isPerUserAuthMode()) return undefined;
  if (!tokenStore) throw new Error(`${AUTH_MODE_ENV}=per-user needs the caller token store`);
  return perUserCacheScopeFor(tokenStore);
}

export interface HttpServerOptions {
  createServer: () => Server;
  port: number;
  host: string;
  verifyAccessJwt?: AccessJwtVerifier;
  allowUnauthenticated?: boolean;
  allowedHosts?: string[];
  version?: string;
  cacheScopeFor?: (caller: string) => CacheScope;
  tokenStore?: TokenStore;
  signIn?: SignInOptions;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const hostnameOf = (hostHeader: string): string =>
  hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0];

const json = (res: http.ServerResponse, status: number, body: unknown, headers: http.OutgoingHttpHeaders = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

const page = (res: http.ServerResponse, status: number, title: string, detail: string) => {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(
    `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${detail}</p></body></html>`
  );
};

const publicOrigin = (req: http.IncomingMessage): string => {
  const host = req.headers.host ?? '';
  const scheme = LOOPBACK_HOSTS.has(hostnameOf(host)) ? 'http' : 'https';
  return `${scheme}://${host}`;
};

interface SignInRequest {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  path: string;
  flow: SignInFlow;
  verifyAccessJwt?: AccessJwtVerifier;
  tokens: TokenStore;
}

async function handleSignIn(input: SignInRequest): Promise<void> {
  const { req, res, flow, verifyAccessJwt, tokens } = input;
  if (!verifyAccessJwt) return json(res, 401, { error: 'Unauthorized' });
  const header = req.headers['cf-access-jwt-assertion'];
  const verified = await verifyAccessJwt(Array.isArray(header) ? header[0] : header);
  if (verified === undefined) return json(res, 401, { error: 'Unauthorized' });
  if (typeof verified !== 'string') return json(res, 403, { error: verified.refuse });
  if (req.method !== 'GET') return json(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET' });
  if (input.path === SIGN_IN_PATH) return startSignIn(req, res, flow, verified);
  return finishSignIn(req, res, flow, tokens, verified);
}

function startSignIn(req: http.IncomingMessage, res: http.ServerResponse, flow: SignInFlow, caller: string): void {
  const location = flow.start({ caller, redirectUri: `${publicOrigin(req)}${CALLBACK_PATH}` });
  console.error(`[mcp] OAuth sign-in started caller=${caller}`);
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

function tokenRefusalDetail(failedChecks: TokenCheck[]): string {
  const reasons = failedChecks.map((check) =>
    check === 'user-type'
      ? 'the user type check failed: this is not a Mindbody staff login'
      : 'the site check failed: this login belongs to a different Mindbody site'
  );
  return `The Mindbody sign-in was refused because ${reasons.join(' and ')}. Start again at ${SIGN_IN_PATH}.`;
}

async function finishSignIn(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  flow: SignInFlow,
  tokens: TokenStore,
  caller: string
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const state = url.searchParams.get('state') ?? '';
  const code = url.searchParams.get('code') ?? '';
  if (url.searchParams.has('error')) {
    console.error(`[mcp] OAuth sign-in refused caller=${caller} reason=mindbody-error`);
    return page(res, 400, 'Sign-in failed', `Mindbody refused the sign-in. Start again at ${SIGN_IN_PATH}.`);
  }
  if (!state || !code) {
    console.error(`[mcp] OAuth sign-in refused caller=${caller} reason=incomplete-callback`);
    return page(res, 400, 'Sign-in failed', `The sign-in response is incomplete. Start again at ${SIGN_IN_PATH}.`);
  }
  const outcome = await flow.complete({ caller, state, code });
  return respondToSignInOutcome(res, tokens, caller, outcome);
}

function respondToSignInOutcome(
  res: http.ServerResponse,
  tokens: TokenStore,
  caller: string,
  outcome: SignInOutcome
): void {
  if (outcome.status === 'signed-in') {
    tokens.set(caller, outcome.token);
    console.error(`[mcp] OAuth sign-in completed caller=${caller}`);
    return page(res, 200, 'Signed in', 'Your Mindbody staff sign-in is stored. You can close this window and return to your MCP client.');
  }
  if (outcome.status === 'wrong-caller') {
    console.error(`[mcp] OAuth sign-in refused caller=${caller} reason=caller-mismatch`);
    return page(res, 403, 'Sign-in refused', `This sign-in was started by a different Access identity. Start again at ${SIGN_IN_PATH}.`);
  }
  if (outcome.status === 'bad-request') {
    console.error(`[mcp] OAuth sign-in refused caller=${caller} reason=${outcome.reason}`);
    return page(res, 400, 'Sign-in failed', `This sign-in link is invalid, expired or already used. Start again at ${SIGN_IN_PATH}.`);
  }
  if (outcome.status === 'token-refused') {
    tokens.delete(caller);
    console.error(`[mcp] OAuth sign-in refused caller=${caller} reason=token-check:${outcome.failedChecks.join(',')}`);
    return page(res, 403, 'Sign-in refused', tokenRefusalDetail(outcome.failedChecks));
  }
  console.error(`[mcp] OAuth sign-in failed caller=${caller} reason=token-exchange:${outcome.providerStatus ?? 'no-response'}`);
  return page(res, 502, 'Sign-in failed', `Mindbody did not complete the sign-in. Try again at ${SIGN_IN_PATH}.`);
}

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

async function handleMcpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: HttpServerOptions,
  caller: CallerContext,
): Promise<void> {
  const who = caller.caller;
  console.error(`[mcp] ${new Date().toISOString()} POST /mcp client=${who}`);
  let server: Server | undefined;
  let transport: StreamableHTTPServerTransport | undefined;
  res.on('close', () => {
    void transport?.close();
    void server?.close();
  });
  try {
    const scope = (opts.cacheScopeFor ?? sharedLoginScope)(who);
    server = opts.createServer();
    transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const connected = { server, transport };
    await runWithCaller(caller, () =>
      runWithCacheScope(scope, async () => {
        await connected.server.connect(connected.transport);
        await connected.transport.handleRequest(req, res);
      })
    );
  } catch (error) {
    console.error('[mcp] request failed:', error);
    if (!res.headersSent) {
      json(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  }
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
  const tokens = opts.tokenStore ?? callerTokenStore;
  const signIn = opts.signIn ? new SignInFlow(opts.signIn) : undefined;
  const refresh = opts.signIn ? new CallerTokenRefresher(opts.signIn) : undefined;

  return trackConnections(http.createServer(async (req, res) => {
    const path = requestPath(req);

    if (isHealthCheck(path, req.method)) {
      return json(res, 200, { status: 'healthy', server: 'mindbody-mcp', version: opts.version, transport: 'http' });
    }

    if (rejectInvalidHost(req, res, opts)) return;

    if (signIn && (path === SIGN_IN_PATH || path === CALLBACK_PATH)) {
      return handleSignIn({ req, res, path, flow: signIn, verifyAccessJwt, tokens });
    }

    if (path !== '/mcp') return json(res, 404, { error: 'Not Found' });

    const who = await requireCaller(req, res, verifyAccessJwt);
    if (who === undefined) return;

    if (req.method !== 'POST') {
      return json(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
    }

    await handleMcpRequest(req, res, opts, { caller: who, tokens, refresh });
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
  console.error(`MCP endpoint: /mcp   Health check: /health   Auth: ${opts.verifyAccessJwt ? 'Cloudflare Access JWT' : 'NONE (loopback only)'}`);

  const shutdown = (signal: string) => {
    console.error(`Shutting down HTTP server (${signal}), draining in-flight requests...`);
    void gracefulClose(httpServer, SHUTDOWN_GRACE_MS).then(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return httpServer;
}
