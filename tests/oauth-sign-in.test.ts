import { describe, expect, it, spyOn } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { SIGN_IN_CALLBACK_BODY_LIMIT_BYTES, createHttpServer, type AccessJwtVerifier, type HttpServerOptions } from '../src/httpServer.js';
import {
  OAuthSignIn,
  SIGN_IN_STATE_TTL_MS,
  STAFF_USER_TYPE,
  codeHash,
  pkceChallenge,
  resolveOAuthSignInSettings,
  type OAuthSignInSettings,
} from '../src/api/oauthSignIn.js';
import { InMemoryTokenStore, type TokenStore } from '../src/api/tokenStore.js';
import { EncryptedFileTokenStore, parseTokenStoreKey } from '../src/api/fileTokenStore.js';
import { AUTH_MODE_ENV } from '../src/api/authMode.js';
import { runWithCaller } from '../src/api/callerContext.js';
import { mindbodyAuth } from '../src/api/auth.js';
import { buildStubEnv } from './support/mindbody-stub.js';

const SITE = '-99';
const CLIENT_ID = 'stub-web-client';
const CLIENT_AUTH = 'stub-web-secret';
const REDIRECT_URI = 'https://mcp.example.com/oauth/callback';
const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

const encodePart = (value: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

const encodeJwt = (claims: Record<string, unknown>): string =>
  `${encodePart({ alg: 'none', typ: 'JWT' })}.${encodePart(claims)}.stub-signature`;

const staffClaims = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  UserType: STAFF_USER_TYPE,
  SubscriberId: SITE,
  sub: 'staff-sub-1',
  ...overrides,
});

const signingKeys = await generateKeyPair('RS256');
const strangerKeys = await generateKeyPair('RS256');
const idTokenKeys = createLocalJWKSet({
  keys: [{ ...(await exportJWK(signingKeys.publicKey)), alg: 'RS256', kid: 'stub-key' }],
});

async function signIdToken(claims: Record<string, unknown>, key: CryptoKey = signingKeys.privateKey): Promise<string> {
  const present = Object.fromEntries(Object.entries(claims).filter(([, value]) => value !== undefined));
  return new SignJWT(present).setProtectedHeader({ alg: 'RS256', kid: 'stub-key' }).sign(key);
}

interface IdTokenOptions {
  claims?: Record<string, unknown>;
  key?: CryptoKey;
}

interface IdpAnswer {
  status: number;
  body: unknown;
}

interface StubIdentityProvider {
  url: string;
  tokenRequests: Record<string, string>[];
  userinfoRequests: () => number;
  respond: (answer: (fields: Record<string, string>) => IdpAnswer) => void;
  stop: () => Promise<void>;
}

function tokenAnswer(claims: Record<string, unknown>, overrides: Record<string, unknown> = {}): IdpAnswer {
  return {
    status: 200,
    body: {
      access_token: encodeJwt(claims),
      refresh_token: 'stub-refresh-token',
      expires_in: 3600,
      token_type: 'Bearer',
      ...overrides,
    },
  };
}

async function startIdentityProvider(): Promise<StubIdentityProvider> {
  const tokenRequests: Record<string, string>[] = [];
  let userinfoRequests = 0;
  let responder: (fields: Record<string, string>) => IdpAnswer = () => ({ status: 200, body: {} });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path === '/connect/token' && req.method === 'POST') {
        const fields = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
        tokenRequests.push(fields);
        const answer = responder(fields);
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer.body));
        return;
      }
      if (path === '/connect/userinfo') userinfoRequests += 1;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    tokenRequests,
    userinfoRequests: () => userinfoRequests,
    respond: (answer) => {
      responder = answer;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

async function idpResponse(
  idp: StubIdentityProvider,
  authorize: URL,
  code: string,
  options: IdTokenOptions = {}
): Promise<URLSearchParams> {
  const now = Math.floor(Date.now() / 1000);
  const idToken = await signIdToken(
    {
      iss: idp.url,
      aud: CLIENT_ID,
      sub: 'staff-sub-1',
      nonce: authorize.searchParams.get('nonce'),
      c_hash: codeHash(code),
      iat: now,
      exp: now + 300,
      ...options.claims,
    },
    options.key
  );
  return new URLSearchParams({
    code,
    id_token: idToken,
    state: authorize.searchParams.get('state')!,
    session_state: 'stub-session-state.stub-salt',
  });
}

function settingsFor(
  idp: StubIdentityProvider,
  tokens: TokenStore,
  now?: () => number
): OAuthSignInSettings {
  return {
    siteId: SITE,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_AUTH,
    redirectUri: REDIRECT_URI,
    tokens,
    identityUrl: idp.url,
    idTokenKeys,
    ...(now ? { now } : {}),
  };
}

function createStubServer(): Server {
  const server = new Server({ name: 'stub', version: '0.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [] }));
  return server;
}

const accessJwt = (email: string): string => `access:${email}`;

const verifyAccessJwt: AccessJwtVerifier = async (jwt) =>
  jwt?.startsWith('access:') ? jwt.slice('access:'.length) : undefined;

async function listen(opts: Partial<HttpServerOptions>) {
  const server = createHttpServer({ createServer: createStubServer, port: 0, host: '127.0.0.1', ...opts });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function startSignIn(base: string, email: string, query = ''): Promise<URL> {
  const res = await fetch(`${base}/oauth/start${query}`, {
    headers: { 'Cf-Access-Jwt-Assertion': accessJwt(email) },
    redirect: 'manual',
  });
  expect(res.status).toBe(302);
  return new URL(res.headers.get('location')!);
}

async function callback(base: string, email: string, params: URLSearchParams): Promise<Response> {
  return fetch(`${base}/oauth/callback`, {
    method: 'POST',
    headers: { 'Cf-Access-Jwt-Assertion': accessJwt(email), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
}

function snapshotEnv(keys: string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe('authorize request', () => {
  it('asks for a hybrid form_post staff sign-in on the pinned site with PKCE S256, the recorded scopes and a fresh nonce', async () => {
    const idp = await startIdentityProvider();
    const signIn = new OAuthSignIn(settingsFor(idp, new InMemoryTokenStore()));
    try {
      const url = new URL(signIn.start(ALICE));
      expect(`${url.origin}${url.pathname}`).toBe(`${idp.url}/connect/authorize`);
      const params = url.searchParams;
      expect(params.get('client_id')).toBe(CLIENT_ID);
      expect(params.get('redirect_uri')).toBe(REDIRECT_URI);
      expect(params.get('response_type')).toBe('code id_token');
      expect(params.get('response_mode')).toBe('form_post');
      expect(params.get('scope')).toBe('openid email profile Mindbody.Api.Public.v6 offline_access');
      expect(params.get('staff')).toBe('true');
      expect(params.get('subscriberId')).toBe(SITE);
      expect(params.get('code_challenge_method')).toBe('S256');
      expect(params.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(params.get('state')).toMatch(/^[A-Za-z0-9_-]{40,}$/);
      expect(params.get('nonce')).toMatch(/^[A-Za-z0-9_-]{40,}$/);
      expect(params.get('nonce')).not.toBe(params.get('state'));

      const second = new URL(signIn.start(ALICE));
      expect(second.searchParams.get('state')).not.toBe(params.get('state'));
      expect(second.searchParams.get('nonce')).not.toBe(params.get('nonce'));
    } finally {
      await idp.stop();
    }
  });

  it('is documented as a hybrid flow whose id_token is verified before the code is exchanged', () => {
    for (const doc of ['README.md', 'AGENTS.md', 'Claude.md']) {
      const text = readFileSync(new URL(`../${doc}`, import.meta.url), 'utf8');
      expect(text).toContain(
        "The authorize request asks for `code id_token` by `form_post` with a nonce, and the callback verifies the id_token (RS256 signature against Mindbody's JWKS, `iss`, `aud`, `exp`, `nonce` and `c_hash`) before it exchanges the code; the S256 PKCE challenge and the single-use, caller-bound state also protect the flow."
      );
    }
  });

  it('takes the site and redirect target only from its own settings', async () => {
    const idp = await startIdentityProvider();
    const svc = await listen({ signIn: new OAuthSignIn(settingsFor(idp, new InMemoryTokenStore())), verifyAccessJwt });
    try {
      const url = await startSignIn(
        svc.base,
        ALICE,
        `?subscriberId=42&siteId=43&redirect_uri=${encodeURIComponent('https://evil.example/callback')}`
      );
      expect(url.searchParams.get('subscriberId')).toBe(SITE);
      expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    } finally {
      svc.stop();
      await idp.stop();
    }
  });
});

describe('callback stores the caller token', () => {
  it('exchanges the code, checks the token and stores it under the Access identity', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const claims = staffClaims({ email: 'someone-else@example.com' });
    idp.respond(() => tokenAnswer(claims));
    const svc = await listen({ signIn: new OAuthSignIn(settingsFor(idp, tokens)), verifyAccessJwt });
    try {
      const authorize = await startSignIn(svc.base, ALICE);
      const res = await callback(svc.base, ALICE, await idpResponse(idp, authorize, 'auth-code-1'));
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('sign-in complete');

      expect(idp.tokenRequests).toHaveLength(1);
      const exchange = idp.tokenRequests[0];
      expect(exchange.grant_type).toBe('authorization_code');
      expect(exchange.code).toBe('auth-code-1');
      expect(exchange.client_id).toBe(CLIENT_ID);
      expect(exchange.client_secret).toBe(CLIENT_AUTH);
      expect(exchange.redirect_uri).toBe(REDIRECT_URI);
      expect(pkceChallenge(exchange.code_verifier)).toBe(authorize.searchParams.get('code_challenge'));

      const stored = tokens.get(ALICE);
      expect(stored).toMatchObject({
        accessToken: encodeJwt(claims),
        refreshToken: 'stub-refresh-token',
        subject: 'staff-sub-1',
        siteId: SITE,
        clientId: CLIENT_ID,
      });
      expect(Date.parse(stored!.expiresAt)).toBeGreaterThan(Date.now());
      expect(tokens.get(BOB)).toBeUndefined();
      expect(idp.userinfoRequests()).toBe(0);
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('sends the stored token on the next tool call', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const keys = [AUTH_MODE_ENV, 'MINDBODY_API_KEY', 'MINDBODY_SITE_ID'];
    const env = snapshotEnv(keys);
    process.env[AUTH_MODE_ENV] = 'per-user';
    process.env['MINDBODY_API_KEY'] = 'stub-api-key';
    process.env.MINDBODY_SITE_ID = SITE;
    mindbodyAuth.resetTokenState();
    idp.respond(() => tokenAnswer(staffClaims()));
    const svc = await listen({ signIn: new OAuthSignIn(settingsFor(idp, tokens)), verifyAccessJwt });
    try {
      const authorize = await startSignIn(svc.base, ALICE);
      await callback(svc.base, ALICE, await idpResponse(idp, authorize, 'auth-code-1'));

      const headers = await runWithCaller({ caller: ALICE, tokens }, () => mindbodyAuth.getAuthHeaders());
      expect(headers.Authorization).toBe(`Bearer ${encodeJwt(staffClaims())}`);
    } finally {
      svc.stop();
      await idp.stop();
      restoreEnv(env);
      mindbodyAuth.resetTokenState();
    }
  });

  it('replaces the record when the caller signs in again with another staff login', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const svc = await listen({ signIn: new OAuthSignIn(settingsFor(idp, tokens)), verifyAccessJwt });
    try {
      idp.respond(() => tokenAnswer(staffClaims({ sub: 'staff-a' })));
      const first = await startSignIn(svc.base, ALICE);
      await callback(svc.base, ALICE, await idpResponse(idp, first, 'first', { claims: { sub: 'staff-a' } }));

      idp.respond(() => tokenAnswer(staffClaims({ sub: 'staff-b' })));
      const second = await startSignIn(svc.base, ALICE);
      await callback(svc.base, ALICE, await idpResponse(idp, second, 'second', { claims: { sub: 'staff-b' } }));

      expect(tokens.get(ALICE)?.subject).toBe('staff-b');
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('accepts a token whose email differs from the Access email and never calls userinfo', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    idp.respond(() => tokenAnswer(staffClaims({ email: 'not-alice@example.com' })));
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    try {
      const authorize = new URL(signIn.start(ALICE));
      const page = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-1'));
      expect(page.status).toBe(200);
      expect(tokens.get(ALICE)?.subject).toBe('staff-sub-1');
      expect(idp.userinfoRequests()).toBe(0);
    } finally {
      await idp.stop();
    }
  });

  it('writes a record the encrypted file store reads back', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mindbody-oauth-sign-in-'));
    const idp = await startIdentityProvider();
    const key = randomBytes(32).toString('base64');
    idp.respond(() => tokenAnswer(staffClaims()));
    try {
      const store = new EncryptedFileTokenStore({ directory, key: parseTokenStoreKey(key), siteId: SITE, clientId: CLIENT_ID });
      const signIn = new OAuthSignIn(settingsFor(idp, store));
      const authorize = new URL(signIn.start(ALICE));
      const page = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-1'));
      expect(page.status).toBe(200);

      const reopened = new EncryptedFileTokenStore({ directory, key: parseTokenStoreKey(key), siteId: SITE, clientId: CLIENT_ID });
      expect(reopened.get(ALICE)).toMatchObject({
        accessToken: encodeJwt(staffClaims()),
        subject: 'staff-sub-1',
        siteId: SITE,
        clientId: CLIENT_ID,
      });
    } finally {
      await idp.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('callback refusals', () => {
  const signedIn = async (idp: StubIdentityProvider, tokens: TokenStore) => {
    idp.respond(() => tokenAnswer(staffClaims()));
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    const authorize = new URL(signIn.start(ALICE));
    const page = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-1'));
    expect(page.status).toBe(200);
  };

  it('returns 400 and stores nothing for an unknown state', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    try {
      const page = await signIn.callback(ALICE, new URLSearchParams({ code: 'code-1', state: 'unknown' }));
      expect(page.status).toBe(400);
      expect(tokens.get(ALICE)).toBeUndefined();
      expect(idp.tokenRequests).toHaveLength(0);
    } finally {
      await idp.stop();
    }
  });

  it('returns 400 for a state already used, keeping the earlier record', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    idp.respond(() => tokenAnswer(staffClaims()));
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    try {
      const authorize = new URL(signIn.start(ALICE));
      expect((await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-1'))).status).toBe(200);
      const before = tokens.get(ALICE);
      const reused = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-2'));
      expect(reused.status).toBe(400);
      expect(tokens.get(ALICE)).toEqual(before);
      expect(idp.tokenRequests).toHaveLength(1);
    } finally {
      await idp.stop();
    }
  });

  it('returns 400 for a state older than ten minutes', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    let clock = 1_000_000;
    const signIn = new OAuthSignIn(settingsFor(idp, tokens, () => clock));
    try {
      const authorize = new URL(signIn.start(ALICE));
      clock += SIGN_IN_STATE_TTL_MS + 1;
      const page = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-1'));
      expect(page.status).toBe(400);
      expect(tokens.get(ALICE)).toBeUndefined();
      expect(idp.tokenRequests).toHaveLength(0);
    } finally {
      await idp.stop();
    }
  });

  it('returns 403 and stores nothing when another Access email completes the sign-in', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    try {
      const authorize = new URL(signIn.start(ALICE));
      const page = await signIn.callback(BOB, await idpResponse(idp, authorize, 'code-1'));
      expect(page.status).toBe(403);
      expect(tokens.get(ALICE)).toBeUndefined();
      expect(tokens.get(BOB)).toBeUndefined();
      expect(idp.tokenRequests).toHaveLength(0);
    } finally {
      await idp.stop();
    }
  });

  it('returns 400 without exchanging when the identity provider reports an error or no code', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    try {
      const denied = new URL(signIn.start(ALICE));
      expect((await signIn.callback(ALICE, new URLSearchParams({ error: 'access_denied', state: denied.searchParams.get('state')! }))).status).toBe(400);

      const noCode = new URL(signIn.start(ALICE));
      expect((await signIn.callback(ALICE, new URLSearchParams({ state: noCode.searchParams.get('state')! }))).status).toBe(400);
      expect(idp.tokenRequests).toHaveLength(0);
    } finally {
      await idp.stop();
    }
  });

  it('returns 400 and stores nothing when the token exchange is refused', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    idp.respond(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    try {
      const authorize = new URL(signIn.start(ALICE));
      const page = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'bad-code'));
      expect(page.status).toBe(400);
      expect(page.html).toContain('HTTP 400');
      expect(tokens.get(ALICE)).toBeUndefined();
    } finally {
      await idp.stop();
    }
  });

  it('refuses a consumer token, names the user type check and deletes the earlier record', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    try {
      await signedIn(idp, tokens);
      idp.respond(() => tokenAnswer(staffClaims({ UserType: 'MindbodyUniversalConsumer', sub: 'consumer-sub' })));
      const signIn = new OAuthSignIn(settingsFor(idp, tokens));
      const authorize = new URL(signIn.start(ALICE));
      const page = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-2'));
      expect(page.status).toBe(403);
      expect(page.html).toContain('user type check failed');
      expect(page.html).not.toContain('site check failed');
      expect(tokens.get(ALICE)).toBeUndefined();
    } finally {
      await idp.stop();
    }
  });

  it('refuses another site, names the site check and deletes the earlier record', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    try {
      await signedIn(idp, tokens);
      idp.respond(() => tokenAnswer(staffClaims({ SubscriberId: '1', sub: 'other-site-sub' })));
      const signIn = new OAuthSignIn(settingsFor(idp, tokens));
      const authorize = new URL(signIn.start(ALICE));
      const page = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-2'));
      expect(page.status).toBe(403);
      expect(page.html).toContain('site check failed');
      expect(page.html).not.toContain('user type check failed');
      expect(tokens.get(ALICE)).toBeUndefined();
    } finally {
      await idp.stop();
    }
  });

  it('refuses a token with no subject and stores nothing', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    idp.respond(() => tokenAnswer(staffClaims({ sub: undefined })));
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    try {
      const authorize = new URL(signIn.start(ALICE));
      const page = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-1'));
      expect(page.status).toBe(403);
      expect(page.html).toContain('subject check failed');
      expect(tokens.get(ALICE)).toBeUndefined();
    } finally {
      await idp.stop();
    }
  });
});

describe('id_token refusals', () => {
  const refusedBeforeExchange = async (
    expected: string,
    respond: (idp: StubIdentityProvider, authorize: URL) => Promise<URLSearchParams>
  ) => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    idp.respond(() => tokenAnswer(staffClaims()));
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    try {
      const authorize = new URL(signIn.start(ALICE));
      const page = await signIn.callback(ALICE, await respond(idp, authorize));
      expect(page.status).toBe(400);
      expect(page.html).toContain(`${expected} check failed`);
      expect(page.html).toContain('Nothing was stored');
      expect(idp.tokenRequests).toHaveLength(0);
      expect(tokens.get(ALICE)).toBeUndefined();
    } finally {
      await idp.stop();
    }
  };

  it('refuses a wrong nonce', () =>
    refusedBeforeExchange('nonce', (idp, authorize) => idpResponse(idp, authorize, 'code-1', { claims: { nonce: 'another-nonce' } })));

  it('refuses an id_token without a nonce', () =>
    refusedBeforeExchange('nonce', (idp, authorize) => idpResponse(idp, authorize, 'code-1', { claims: { nonce: undefined } })));

  it('refuses an id_token signed by a key the identity provider does not publish', () =>
    refusedBeforeExchange('signature', (idp, authorize) => idpResponse(idp, authorize, 'code-1', { key: strangerKeys.privateKey })));

  it('refuses an unsigned id_token', () =>
    refusedBeforeExchange('format', async (idp, authorize) => {
      const response = await idpResponse(idp, authorize, 'code-1');
      response.set('id_token', encodeJwt({ ...staffClaims(), nonce: authorize.searchParams.get('nonce'), c_hash: codeHash('code-1') }));
      return response;
    }));

  it('refuses an id_token for another client', () =>
    refusedBeforeExchange('audience', (idp, authorize) => idpResponse(idp, authorize, 'code-1', { claims: { aud: 'another-client' } })));

  it('refuses an id_token from another issuer', () =>
    refusedBeforeExchange('issuer', (idp, authorize) =>
      idpResponse(idp, authorize, 'code-1', { claims: { iss: 'https://signin.example.com' } })));

  it('refuses an expired id_token', () =>
    refusedBeforeExchange('expiry', (idp, authorize) => {
      const past = Math.floor(Date.now() / 1000) - 3600;
      return idpResponse(idp, authorize, 'code-1', { claims: { iat: past - 300, exp: past } });
    }));

  it('refuses a c_hash that does not match the code', () =>
    refusedBeforeExchange('code hash', (idp, authorize) =>
      idpResponse(idp, authorize, 'code-1', { claims: { c_hash: codeHash('another-code') } })));

  it('refuses a code swapped in after the id_token was issued', () =>
    refusedBeforeExchange('code hash', async (idp, authorize) => {
      const response = await idpResponse(idp, authorize, 'code-1');
      response.set('code', 'code-2');
      return response;
    }));

  it('refuses a callback with no id_token', () =>
    refusedBeforeExchange('missing', async (idp, authorize) => {
      const response = await idpResponse(idp, authorize, 'code-1');
      response.delete('id_token');
      return response;
    }));

  it('refuses an access token whose subject differs from the id_token and stores nothing', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    idp.respond(() => tokenAnswer(staffClaims({ sub: 'someone-else' })));
    const signIn = new OAuthSignIn(settingsFor(idp, tokens));
    try {
      const authorize = new URL(signIn.start(ALICE));
      const page = await signIn.callback(ALICE, await idpResponse(idp, authorize, 'code-1'));
      expect(page.status).toBe(400);
      expect(page.html).toContain('subject check failed');
      expect(tokens.get(ALICE)).toBeUndefined();
    } finally {
      await idp.stop();
    }
  });
});

describe('routes behind Cloudflare Access', () => {
  it('answers 401 on both routes without a valid Access JWT', async () => {
    const idp = await startIdentityProvider();
    const svc = await listen({ signIn: new OAuthSignIn(settingsFor(idp, new InMemoryTokenStore())), verifyAccessJwt });
    try {
      for (const path of ['/oauth/start', '/oauth/callback']) {
        expect((await fetch(`${svc.base}${path}`)).status).toBe(401);
        expect((await fetch(`${svc.base}${path}`, { headers: { 'Cf-Access-Jwt-Assertion': 'garbage' } })).status).toBe(401);
      }
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('answers 404 on both routes in shared mode, even with an Access JWT', async () => {
    const svc = await listen({ verifyAccessJwt });
    try {
      for (const path of ['/oauth/start', '/oauth/callback']) {
        expect((await fetch(`${svc.base}${path}`, { headers: { 'Cf-Access-Jwt-Assertion': accessJwt(ALICE) } })).status).toBe(404);
      }
    } finally {
      svc.stop();
    }
  });

  it('answers 405 to a GET callback, since the identity provider posts the form', async () => {
    const idp = await startIdentityProvider();
    const svc = await listen({ signIn: new OAuthSignIn(settingsFor(idp, new InMemoryTokenStore())), verifyAccessJwt });
    try {
      const res = await fetch(`${svc.base}/oauth/callback?code=c&state=s`, {
        headers: { 'Cf-Access-Jwt-Assertion': accessJwt(ALICE) },
      });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
      expect(idp.tokenRequests).toHaveLength(0);
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('answers 415 to a callback that is not a form, and 413 to an oversized one', async () => {
    const idp = await startIdentityProvider();
    const svc = await listen({ signIn: new OAuthSignIn(settingsFor(idp, new InMemoryTokenStore())), verifyAccessJwt });
    try {
      const asJson = await fetch(`${svc.base}/oauth/callback`, {
        method: 'POST',
        headers: { 'Cf-Access-Jwt-Assertion': accessJwt(ALICE), 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(asJson.status).toBe(415);
      const oversized = await fetch(`${svc.base}/oauth/callback`, {
        method: 'POST',
        headers: { 'Cf-Access-Jwt-Assertion': accessJwt(ALICE), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `id_token=${'a'.repeat(SIGN_IN_CALLBACK_BODY_LIMIT_BYTES)}`,
      });
      expect(oversized.status).toBe(413);
      expect(idp.tokenRequests).toHaveLength(0);
    } finally {
      svc.stop();
      await idp.stop();
    }
  });

  it('answers 405 to a non-GET sign-in request', async () => {
    const idp = await startIdentityProvider();
    const svc = await listen({ signIn: new OAuthSignIn(settingsFor(idp, new InMemoryTokenStore())), verifyAccessJwt });
    try {
      const res = await fetch(`${svc.base}/oauth/start`, {
        method: 'POST',
        headers: { 'Cf-Access-Jwt-Assertion': accessJwt(ALICE) },
      });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET');
    } finally {
      svc.stop();
      await idp.stop();
    }
  });
});

describe('sign-in logs', () => {
  it('never contain the code, tokens, secret or state', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    idp.respond(() => tokenAnswer(staffClaims()));
    const svc = await listen({ signIn: new OAuthSignIn(settingsFor(idp, tokens)), verifyAccessJwt });
    const logged: string[] = [];
    let state = '';
    let idToken = '';
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    try {
      const authorize = await startSignIn(svc.base, ALICE);
      const response = await idpResponse(idp, authorize, 'secret-code-value');
      state = response.get('state')!;
      idToken = response.get('id_token')!;
      await callback(svc.base, ALICE, response);
    } finally {
      spy.mockRestore();
      svc.stop();
      await idp.stop();
    }
    const lines = logged.join('\n');
    expect(lines).toContain('[auth] sign-in started');
    expect(lines).toContain('[auth] sign-in callback');
    expect(state).not.toBe('');
    for (const value of ['secret-code-value', 'stub-refresh-token', encodeJwt(staffClaims()), CLIENT_AUTH, 'state=', state, idToken]) {
      expect(lines).not.toContain(value);
    }
  });
});

describe('sign-in settings', () => {
  it('names each missing platform variable in per-user mode', () => {
    const tokens = new InMemoryTokenStore();
    const complete: Record<string, string> = {
      MINDBODY_SITE_ID: SITE,
      MINDBODY_OAUTH_CLIENT_ID: CLIENT_ID,
      MINDBODY_OAUTH_CLIENT_SECRET: CLIENT_AUTH,
      MINDBODY_OAUTH_REDIRECT_URI: REDIRECT_URI,
    };
    for (const [missing, expected] of [
      ['MINDBODY_SITE_ID', 'MINDBODY_SITE_ID'],
      ['MINDBODY_OAUTH_CLIENT_ID', 'MINDBODY_OAUTH_CLIENT_ID'],
      ['MINDBODY_OAUTH_CLIENT_SECRET', 'MINDBODY_OAUTH_CLIENT_SECRET'],
      ['MINDBODY_OAUTH_REDIRECT_URI', 'MINDBODY_OAUTH_REDIRECT_URI'],
    ]) {
      const env: Record<string, string> = { ...complete };
      delete env[missing];
      expect(() => resolveOAuthSignInSettings(env, tokens)).toThrow(new RegExp(expected));
    }
    expect(resolveOAuthSignInSettings(complete, tokens)).toMatchObject({
      siteId: SITE,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_AUTH,
      redirectUri: REDIRECT_URI,
      tokens,
    });
  });

  it('refuses per-user http startup without the Web client settings', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'mindbody-oauth-startup-'));
    try {
      const env: Record<string, string> = {
        ...buildStubEnv({ apiUrl: 'http://127.0.0.1:1', scratchDir: scratch }),
        MINDBODY_AUTH_MODE: 'per-user',
        MINDBODY_TOKEN_STORE_DIR: join(scratch, 'tokens'),
        MINDBODY_TOKEN_STORE_KEY: randomBytes(32).toString('base64'),
        MINDBODY_OAUTH_CLIENT_ID: CLIENT_ID,
        MINDBODY_OAUTH_CLIENT_SECRET: CLIENT_AUTH,
      };
      delete env.MINDBODY_SOURCE_NAME;
      delete env.MINDBODY_SOURCE_PASSWORD;
      const proc = Bun.spawn([process.execPath, 'run', resolve(__dirname, '../src/index.ts'), '--transport', 'http'], {
        cwd: scratch,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
      expect(exitCode).toBe(1);
      expect(stderr).toContain('MINDBODY_OAUTH_REDIRECT_URI');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 30_000);
});
