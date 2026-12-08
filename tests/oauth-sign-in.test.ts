import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHttpServer, type HttpServerOptions } from '../src/httpServer.js';
import { AUTH_MODE_ENV } from '../src/api/authMode.js';
import { mindbodyAuth } from '../src/api/auth.js';
import { InMemoryTokenStore, type StoredMindbodyToken } from '../src/api/tokenStore.js';
import { pkceChallenge, SIGN_IN_SCOPE } from '../src/api/signIn.js';

const ALICE = 'alice@studio.example';
const BOB = 'bob@studio.example';
const ACCESS_HEADER = 'Cf-Access-Jwt-Assertion';
const ALICE_JWT = 'alice-access-jwt';
const BOB_JWT = 'bob-access-jwt';
const SITE = '-99';
const CODE = 'CODE-SENTINEL-8f2a';
const webClientSecret = 'CLIENT-SECRET-SENTINEL';
const refreshValue = 'REFRESH-SENTINEL';

const b64urlJson = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

const accessTokenWith = (claims: Record<string, unknown>): string =>
  `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson(claims)}.signature`;

const staffClaims = (sub: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  UserType: 'MindbodyAccountStaff',
  SubscriberId: -99,
  sub,
  ...extra,
});

const tokenBody = (claims: Record<string, unknown>, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  access_token: accessTokenWith(claims),
  refresh_token: refreshValue,
  expires_in: 3600,
  token_type: 'Bearer',
  ...overrides,
});

const accessVerifier = async (jwt: string | undefined): Promise<string | undefined> => {
  if (jwt === ALICE_JWT) return ALICE;
  if (jwt === BOB_JWT) return BOB;
  return undefined;
};

function createStubServer(): Server {
  const server = new Server({ name: 'stub', version: '0.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return server;
}

function createTokenEchoServer(): Server {
  const server = new Server({ name: 'token-echo', version: '0.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'token', description: 'token', inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => {
    const headers = await mindbodyAuth.getAuthHeaders();
    return { content: [{ type: 'text', text: headers.Authorization ?? 'none' }] };
  });
  return server;
}

async function listen(opts: Partial<HttpServerOptions>) {
  const server = createHttpServer({ createServer: createStubServer, port: 0, host: '127.0.0.1', ...opts });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    server,
    base,
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

interface IdentityRequest {
  path: string;
  params: URLSearchParams;
}

interface IdentityProvider {
  url: string;
  requests: IdentityRequest[];
  stop: () => Promise<void>;
}

async function startIdentityProvider(
  answer: (request: IdentityRequest) => { status: number; body: unknown }
): Promise<IdentityProvider> {
  const requests: IdentityRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const request = {
        path: (req.url ?? '/').split('?')[0],
        params: new URLSearchParams(Buffer.concat(chunks).toString('utf8')),
      };
      requests.push(request);
      const { status, body } = answer(request);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function startSignIn(base: string, jwt: string = ALICE_JWT): Promise<URL> {
  const response = await fetch(`${base}/oauth/start`, {
    headers: { [ACCESS_HEADER]: jwt },
    redirect: 'manual',
  });
  expect(response.status).toBe(302);
  return new URL(response.headers.get('location') ?? '');
}

function completeSignIn(
  base: string,
  authorize: URL,
  input: { jwt?: string; code?: string; state?: string } = {}
): Promise<Response> {
  const query = new URLSearchParams({
    state: input.state ?? authorize.searchParams.get('state') ?? '',
    code: input.code ?? CODE,
  });
  const headers: Record<string, string> = {};
  if (input.jwt !== '') headers[ACCESS_HEADER] = input.jwt ?? ALICE_JWT;
  return fetch(`${base}/oauth/callback?${query}`, { headers, redirect: 'manual' });
}

function storedToken(accessToken: string): StoredMindbodyToken {
  return {
    accessToken,
    refreshToken: 'earlier-refresh',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    subject: 'earlier-subject',
    siteId: SITE,
  };
}

describe('OAuth sign-in routes', () => {
  const store = new InMemoryTokenStore();
  let envSnapshot: Record<string, string | undefined>;

  beforeEach(() => {
    envSnapshot = Object.fromEntries(
      [AUTH_MODE_ENV, 'MINDBODY_API_KEY', 'MINDBODY_SITE_ID'].map((key) => [key, process.env[key]])
    );
    process.env[AUTH_MODE_ENV] = 'per-user';
    process.env['MINDBODY_API_KEY'] = 'stub-api-key';
    process.env.MINDBODY_SITE_ID = SITE;
    store.clear();
    mindbodyAuth.resetTokenState();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(envSnapshot)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    mindbodyAuth.resetTokenState();
  });

  it('stores a checked token under the Access identity and the next tool call sends it', async () => {
    const claims = staffClaims('staff-sub-1');
    const accessToken = accessTokenWith(claims);
    const idp = await startIdentityProvider(() => ({
      status: 200,
      body: tokenBody(claims, { access_token: accessToken }),
    }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      createServer: createTokenEchoServer,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      const authorize = await startSignIn(svc.base);
      const callback = await completeSignIn(svc.base, authorize);
      expect(callback.status).toBe(200);

      const record = store.get(ALICE);
      expect(record?.subject).toBe('staff-sub-1');
      expect(record?.siteId).toBe(SITE);
      expect(record?.accessToken).toBe(accessToken);

      const client = new Client({ name: 't', version: '0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${svc.base}/mcp`), {
          requestInit: { headers: { [ACCESS_HEADER]: ALICE_JWT } },
        })
      );
      const result = await client.callTool({ name: 'token', arguments: {} });
      await client.close();
      expect((result.content as Array<{ text: string }>)[0].text).toBe(`Bearer ${accessToken}`);
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('renews an expired stored token through the identity provider before a tool call', async () => {
    const freshAccess = accessTokenWith(staffClaims('staff-sub-1'));
    const idp = await startIdentityProvider(() => ({
      status: 200,
      body: tokenBody(staffClaims('staff-sub-1'), { access_token: freshAccess, refresh_token: 'rotated-refresh' }),
    }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      createServer: createTokenEchoServer,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      store.set(ALICE, { ...storedToken('stale-access'), expiresAt: new Date(Date.now() - 1_000).toISOString() });

      const client = new Client({ name: 't', version: '0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${svc.base}/mcp`), {
          requestInit: { headers: { [ACCESS_HEADER]: ALICE_JWT } },
        })
      );
      const result = await client.callTool({ name: 'token', arguments: {} });
      await client.close();

      expect((result.content as Array<{ text: string }>)[0].text).toBe(`Bearer ${freshAccess}`);
      expect(idp.requests.map((request) => request.path)).toEqual(['/connect/token']);
      expect(idp.requests[0].params.get('refresh_token')).toBe('earlier-refresh');
      expect(store.get(ALICE)?.refreshToken).toBe('rotated-refresh');
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('replaces the record when the caller signs in again with a different staff login', async () => {
    let subject = 'staff-sub-1';
    const idp = await startIdentityProvider(() => ({ status: 200, body: tokenBody(staffClaims(subject)) }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      expect((await completeSignIn(svc.base, await startSignIn(svc.base))).status).toBe(200);
      subject = 'staff-sub-2';
      expect((await completeSignIn(svc.base, await startSignIn(svc.base))).status).toBe(200);

      expect(store.get(ALICE)?.subject).toBe('staff-sub-2');
      expect(store.get(ALICE)?.accessToken).toBe(accessTokenWith(staffClaims('staff-sub-2')));
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('returns 400 and stores nothing for an unknown state', async () => {
    const idp = await startIdentityProvider(() => ({ status: 200, body: tokenBody(staffClaims('staff-sub-1')) }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      const response = await fetch(`${svc.base}/oauth/callback?state=unknown-state&code=${CODE}`, {
        headers: { [ACCESS_HEADER]: ALICE_JWT },
      });
      expect(response.status).toBe(400);
      expect(store.get(ALICE)).toBeUndefined();
      expect(idp.requests).toHaveLength(0);
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('returns 400 for a state already used, without exchanging the code again', async () => {
    const idp = await startIdentityProvider(() => ({ status: 200, body: tokenBody(staffClaims('staff-sub-1')) }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      const authorize = await startSignIn(svc.base);
      expect((await completeSignIn(svc.base, authorize)).status).toBe(200);
      const reused = await completeSignIn(svc.base, authorize);
      expect(reused.status).toBe(400);
      expect(idp.requests).toHaveLength(1);
      expect(store.get(ALICE)?.subject).toBe('staff-sub-1');
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('returns 400 for a state older than 10 minutes and stores nothing', async () => {
    let clock = 1_000_000;
    const idp = await startIdentityProvider(() => ({ status: 200, body: tokenBody(staffClaims('staff-sub-1')) }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url, now: () => clock },
    });
    try {
      const authorize = await startSignIn(svc.base);
      clock += 10 * 60 * 1000 + 1;
      const response = await completeSignIn(svc.base, authorize);
      expect(response.status).toBe(400);
      expect(store.get(ALICE)).toBeUndefined();
      expect(idp.requests).toHaveLength(0);
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('returns 403 and stores nothing when the callback comes from a different Access email', async () => {
    const idp = await startIdentityProvider(() => ({ status: 200, body: tokenBody(staffClaims('staff-sub-1')) }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      const authorize = await startSignIn(svc.base);
      const response = await completeSignIn(svc.base, authorize, { jwt: BOB_JWT });
      expect(response.status).toBe(403);
      expect(store.get(ALICE)).toBeUndefined();
      expect(store.get(BOB)).toBeUndefined();
      expect(idp.requests).toHaveLength(0);
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('refuses a consumer token, names the user type check and deletes the earlier record', async () => {
    store.set(ALICE, storedToken('earlier-token'));
    const idp = await startIdentityProvider(() => ({
      status: 200,
      body: tokenBody({ UserType: 'MindbodyUniversalConsumer', SubscriberId: -99, sub: 'consumer-sub' }),
    }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      const response = await completeSignIn(svc.base, await startSignIn(svc.base));
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('user type check failed');
      expect(store.get(ALICE)).toBeUndefined();
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('refuses a token for another site, names the site check and deletes the earlier record', async () => {
    store.set(ALICE, storedToken('earlier-token'));
    const idp = await startIdentityProvider(() => ({
      status: 200,
      body: tokenBody({ UserType: 'MindbodyAccountStaff', SubscriberId: 42, sub: 'staff-sub-1' }),
    }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      const response = await completeSignIn(svc.base, await startSignIn(svc.base));
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('site check failed');
      expect(store.get(ALICE)).toBeUndefined();
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('returns 502 and stores nothing when the token endpoint fails', async () => {
    const idp = await startIdentityProvider(() => ({ status: 500, body: { error: 'server_error' } }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      const response = await completeSignIn(svc.base, await startSignIn(svc.base));
      expect(response.status).toBe(502);
      expect(store.get(ALICE)).toBeUndefined();
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('accepts a token whose email differs from the Access email and never calls userinfo', async () => {
    const idp = await startIdentityProvider(() => ({
      status: 200,
      body: tokenBody(staffClaims('staff-sub-1', { email: 'someone-else@mindbody.example' })),
    }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      const response = await completeSignIn(svc.base, await startSignIn(svc.base));
      expect(response.status).toBe(200);
      expect(store.get(ALICE)?.subject).toBe('staff-sub-1');
      expect(idp.requests.map((request) => request.path)).toEqual(['/connect/token']);
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('returns 401 on start and callback without a valid Access JWT', async () => {
    const idp = await startIdentityProvider(() => ({ status: 200, body: tokenBody(staffClaims('staff-sub-1')) }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      for (const path of ['/oauth/start', '/oauth/callback?state=x&code=y']) {
        expect((await fetch(`${svc.base}${path}`)).status).toBe(401);
        expect((await fetch(`${svc.base}${path}`, { headers: { [ACCESS_HEADER]: 'garbage' } })).status).toBe(401);
      }
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('redirects with staff=true, the pinned site, an S256 challenge and the recorded scopes', async () => {
    const idp = await startIdentityProvider(() => ({ status: 200, body: tokenBody(staffClaims('staff-sub-1')) }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    try {
      const authorize = await startSignIn(svc.base);
      expect(authorize.origin).toBe(idp.url);
      expect(authorize.pathname).toBe('/connect/authorize');
      const params = authorize.searchParams;
      expect(params.get('staff')).toBe('true');
      expect(params.get('subscriberId')).toBe(SITE);
      expect(params.get('code_challenge_method')).toBe('S256');
      expect(params.get('scope')).toBe(SIGN_IN_SCOPE);
      expect(params.get('client_id')).toBe('web-client');
      expect(params.get('response_type')).toBe('code');
      expect(params.get('redirect_uri')).toBe(`${svc.base}/oauth/callback`);

      expect((await completeSignIn(svc.base, authorize)).status).toBe(200);
      const exchange = idp.requests[0].params;
      expect(exchange.get('grant_type')).toBe('authorization_code');
      expect(exchange.get('client_id')).toBe('web-client');
      expect(exchange.get('client_secret')).toBe(webClientSecret);
      expect(exchange.get('code')).toBe(CODE);
      expect(exchange.get('redirect_uri')).toBe(params.get('redirect_uri'));
      expect(pkceChallenge(exchange.get('code_verifier') ?? '')).toBe(params.get('code_challenge'));
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('returns 404 on both routes in shared mode', async () => {
    const svc = await listen({ verifyAccessJwt: accessVerifier });
    try {
      for (const path of ['/oauth/start', '/oauth/callback?state=x&code=y']) {
        expect((await fetch(`${svc.base}${path}`, { headers: { [ACCESS_HEADER]: ALICE_JWT } })).status).toBe(404);
        expect((await fetch(`${svc.base}${path}`)).status).toBe(404);
      }
    } finally {
      svc.stop();
    }
  });

  it('never logs the code, tokens, client secret or state', async () => {
    const claims = staffClaims('staff-sub-1');
    const accessToken = accessTokenWith(claims);
    const idp = await startIdentityProvider(() => ({
      status: 200,
      body: tokenBody(claims, { access_token: accessToken, refresh_token: refreshValue }),
    }));
    const svc = await listen({
      verifyAccessJwt: accessVerifier,
      tokenStore: store,
      signIn: { siteId: SITE, clientId: 'web-client', clientSecret: webClientSecret, identityBaseUrl: idp.url },
    });
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const authorize = await startSignIn(svc.base);
      const state = authorize.searchParams.get('state') ?? '';
      expect((await completeSignIn(svc.base, authorize)).status).toBe(200);
      const lines = logged.mock.calls.map((args) => args.join(' '));
      for (const secret of [CODE, accessToken, refreshValue, webClientSecret, state]) {
        expect(lines.some((line) => line.includes(secret))).toBe(false);
      }
      expect(lines.some((line) => line.includes('OAuth sign-in completed'))).toBe(true);
    } finally {
      logged.mockRestore();
      svc.stop();
      await idp.stop();
    }
  });
});
