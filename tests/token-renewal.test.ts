import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import axios from 'axios';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mindbodyAuth, MindbodyAuthError } from '../src/api/auth.js';
import { AUTH_SETUP_ENV, useRemoteOAuth, useSharedLogin } from './support/auth-setup.js';
import { runWithCaller, type CallerContext } from '../src/api/callerContext.js';
import { MindbodyApiClient } from '../src/api/client.js';
import { STAFF_USER_TYPE } from '../src/api/oauthSignIn.js';
import { InMemoryTokenStore, type StoredMindbodyToken } from '../src/api/tokenStore.js';
import {
  CallerTokenRenewal,
  EXPIRY_MARGIN_MS,
  type TokenRenewalSettings,
} from '../src/api/tokenRenewal.js';
import { getClientAccountBalancesTool } from '../src/tools/clientAccount.js';

const SITE = '-99';
const CALLER = 'alice@example.com';
const CLIENT_ID = 'stub-web-client';
const CLIENT_AUTH = 'stub-web-auth';
const MARGIN_START = Date.parse('2026-12-13T12:00:00.000Z');

const MANAGED_ENV = [
  ...AUTH_SETUP_ENV,
  'MINDBODY_API_KEY',
  'MINDBODY_SITE_ID',
  'MINDBODY_SOURCE_NAME',
  'MINDBODY_SOURCE_PASSWORD',
  'MINDBODY_API_URL',
] as const;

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

const bearer = (claims: Record<string, unknown>): string => `Bearer ${encodeJwt(claims)}`;

interface IdpAnswer {
  status: number;
  body: unknown;
  delayMs?: number;
  hang?: boolean;
}

interface StubIdentityProvider {
  url: string;
  tokenRequests: Record<string, string>[];
  respond: (answer: (fields: Record<string, string>, attempt: number) => IdpAnswer) => void;
  stop: () => Promise<void>;
}

interface RecordedApiRequest {
  method: string;
  path: string;
  authorization: string | undefined;
}

interface RecordingApi {
  url: string;
  requests: RecordedApiRequest[];
  stop: () => Promise<void>;
}

interface RecorderAnswer {
  status: number;
  body: unknown;
}

const servers: Array<{ stop: () => Promise<void> }> = [];

let clock = MARGIN_START;
let envSnapshot: Record<string, string | undefined>;

function tokenFor(overrides: Partial<StoredMindbodyToken> = {}): StoredMindbodyToken {
  return {
    accessToken: encodeJwt(staffClaims({ marker: 'initial' })),
    refreshToken: 'refresh-1',
    expiresAt: new Date(clock + 3_600_000).toISOString(),
    subject: 'staff-sub-1',
    siteId: SITE,
    clientId: CLIENT_ID,
    ...overrides,
  };
}

function renewalFor(
  idp: StubIdentityProvider,
  tokens: InMemoryTokenStore,
  overrides: Partial<TokenRenewalSettings> = {}
): CallerTokenRenewal {
  return new CallerTokenRenewal({
    siteId: SITE,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_AUTH,
    tokens,
    identityUrl: idp.url,
    now: () => clock,
    ...overrides,
  });
}

function contextFor(tokens: InMemoryTokenStore, renewal?: CallerTokenRenewal): CallerContext {
  return { caller: CALLER, tokens, ...(renewal ? { renewal } : {}) };
}

function tokenAnswer(
  claims: Record<string, unknown>,
  overrides: Record<string, unknown> = {}
): IdpAnswer {
  return {
    status: 200,
    body: {
      access_token: encodeJwt(claims),
      refresh_token: 'refresh-next',
      expires_in: 3600,
      token_type: 'Bearer',
      ...overrides,
    },
  };
}

async function startIdentityProvider(): Promise<StubIdentityProvider> {
  const tokenRequests: Record<string, string>[] = [];
  let responder: (fields: Record<string, string>, attempt: number) => IdpAnswer = () => ({ status: 200, body: {} });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (path !== '/connect/token' || req.method !== 'POST') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const fields = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
      tokenRequests.push(fields);
      const answer = responder(fields, tokenRequests.length);
      if (answer.hang) return;
      const send = () => {
        if (res.destroyed || res.writableEnded) return;
        res.writeHead(answer.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(answer.body));
      };
      if (answer.delayMs) setTimeout(send, answer.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const stub: StubIdentityProvider = {
    url: `http://127.0.0.1:${port}`,
    tokenRequests,
    respond: (answer) => {
      responder = answer;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  servers.push(stub);
  return stub;
}

async function startRecorder(
  respond: (request: RecordedApiRequest, attempt: number) => RecorderAnswer = () => ({ status: 200, body: {} })
): Promise<RecordingApi> {
  const requests: RecordedApiRequest[] = [];
  const server = http.createServer((req, res) => {
    req.on('data', () => undefined);
    req.on('end', () => {
      const request: RecordedApiRequest = {
        method: req.method ?? '',
        path: (req.url ?? '').split('?')[0],
        authorization: req.headers.authorization,
      };
      requests.push(request);
      const answer = respond(request, requests.length);
      res.writeHead(answer.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const recorder: RecordingApi = {
    url: `http://127.0.0.1:${port}`,
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  servers.push(recorder);
  return recorder;
}

const clientFor = (api: RecordingApi): MindbodyApiClient =>
  new MindbodyApiClient({ apiUrl: api.url, readOnly: false, retryDelayMs: 1 });

const zeroBalance = { status: 200, body: { Clients: [{ Id: '1', AccountBalance: 0 }], PaginationResponse: { TotalResults: 1 } } };

beforeEach(() => {
  envSnapshot = Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
  useRemoteOAuth();
  process.env['MINDBODY_API_KEY'] = 'stub-api-key';
  process.env.MINDBODY_SITE_ID = SITE;
  delete process.env.MINDBODY_SOURCE_NAME;
  delete process.env.MINDBODY_SOURCE_PASSWORD;
  clock = MARGIN_START;
  mindbodyAuth.resetTokenState();
});

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const [key, value] of Object.entries(envSnapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  mindbodyAuth.resetTokenState();
});

describe('renewal before a request', () => {
  it('refreshes a token within the expiry margin, then sends the tool request with the new token', async () => {
    const idp = await startIdentityProvider();
    const api = await startRecorder(() => zeroBalance);
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock + EXPIRY_MARGIN_MS - 1_000).toISOString() }));
    idp.respond(() => tokenAnswer(staffClaims({ marker: 'renewed' })));

    const result = await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () =>
      getClientAccountBalancesTool('1', clientFor(api))
    );

    expect(result.accountBalance).toBe(0);
    expect(idp.tokenRequests).toHaveLength(1);
    expect(idp.tokenRequests[0]).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      client_id: CLIENT_ID,
      client_secret: CLIENT_AUTH,
    });
    expect(api.requests).toHaveLength(1);
    expect(api.requests[0].authorization).toBe(bearer(staffClaims({ marker: 'renewed' })));
    expect(tokens.get(CALLER)?.accessToken).toBe(encodeJwt(staffClaims({ marker: 'renewed' })));
  });

  it('refreshes only when the token is within the 60 s margin', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const renewal = renewalFor(idp, tokens);

    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock + EXPIRY_MARGIN_MS + 1).toISOString() }));
    await runWithCaller(contextFor(tokens, renewal), () => mindbodyAuth.getAuthHeaders());
    expect(idp.tokenRequests).toHaveLength(0);

    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock + EXPIRY_MARGIN_MS).toISOString() }));
    idp.respond(() => tokenAnswer(staffClaims({ marker: 'renewed' })));
    const headers = await runWithCaller(contextFor(tokens, renewal), () => mindbodyAuth.getAuthHeaders());

    expect(idp.tokenRequests).toHaveLength(1);
    expect(headers.Authorization).toBe(bearer(staffClaims({ marker: 'renewed' })));
  });

  it('sends exactly one refresh request for ten concurrent calls', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond(() => ({ ...tokenAnswer(staffClaims({ marker: 'renewed' })), delayMs: 30 }));
    const renewal = renewalFor(idp, tokens);

    const headers = await Promise.all(
      Array.from({ length: 10 }, () =>
        runWithCaller(contextFor(tokens, renewal), () => mindbodyAuth.getAuthHeaders())
      )
    );

    expect(idp.tokenRequests).toHaveLength(1);
    for (const header of headers) {
      expect(header.Authorization).toBe(bearer(staffClaims({ marker: 'renewed' })));
    }
  });
});

describe('renewal after a 401', () => {
  it('refreshes once and replays the request once', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const initial = tokenFor();
    tokens.set(CALLER, initial);
    idp.respond(() => tokenAnswer(staffClaims({ marker: 'renewed' })));
    const api = await startRecorder((request) =>
      request.authorization === `Bearer ${initial.accessToken}` ? { status: 401, body: {} } : zeroBalance
    );

    await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () =>
      getClientAccountBalancesTool('1', clientFor(api))
    );

    expect(idp.tokenRequests).toHaveLength(1);
    expect(api.requests).toHaveLength(2);
    expect(api.requests[1].authorization).toBe(bearer(staffClaims({ marker: 'renewed' })));
  });

  it('fails on a second 401 without sending another refresh', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor());
    idp.respond(() => tokenAnswer(staffClaims({ marker: 'renewed' })));
    const api = await startRecorder(() => ({ status: 401, body: {} }));

    const error = await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () =>
      getClientAccountBalancesTool('1', clientFor(api))
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(idp.tokenRequests).toHaveLength(1);
    expect(api.requests).toHaveLength(2);
  });

  it('shares one refresh between concurrent 401s', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const initial = tokenFor();
    tokens.set(CALLER, initial);
    idp.respond(() => ({ ...tokenAnswer(staffClaims({ marker: 'renewed' })), delayMs: 30 }));
    const api = await startRecorder((request) =>
      request.authorization === `Bearer ${initial.accessToken}` ? { status: 401, body: {} } : zeroBalance
    );
    const renewal = renewalFor(idp, tokens);

    await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        runWithCaller(contextFor(tokens, renewal), () => getClientAccountBalancesTool(String(index), clientFor(api)))
      )
    );

    expect(idp.tokenRequests).toHaveLength(1);
    expect(api.requests).toHaveLength(10);
    expect(api.requests.filter((request) => request.authorization === bearer(staffClaims({ marker: 'renewed' })))).toHaveLength(5);
  });

  it('refreshes and replays once on a 401 that reports a permission failure, then fails on the second 401', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor());
    idp.respond(() => tokenAnswer(staffClaims({ marker: 'renewed' })));
    const api = await startRecorder(() => ({
      status: 401,
      body: { Error: { Code: 'DeniedAccess', Message: 'not a token problem' } },
    }));

    const error = await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () =>
      getClientAccountBalancesTool('1', clientFor(api))
    ).catch((caught: unknown) => caught);

    expect((error as Error).message).toBe('Mindbody API Error: not a token problem (Code: DeniedAccess)');
    expect(idp.tokenRequests).toHaveLength(1);
    expect(api.requests).toHaveLength(2);
  });

  it('does not replay a POST that answers 502 after a successful refresh', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    const initial = tokenFor();
    tokens.set(CALLER, initial);
    idp.respond(() => tokenAnswer(staffClaims({ marker: 'renewed' })));
    const api = await startRecorder((request) =>
      request.authorization === `Bearer ${initial.accessToken}`
        ? { status: 401, body: {} }
        : { status: 502, body: { Error: { Message: 'boom', Code: 'ServerError' } } }
    );

    const error = await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () =>
      clientFor(api).post('/class/addclienttoclass', {})
    ).catch((caught: unknown) => caught);

    expect((error as Error).message).toMatch(/NOT retried/);
    expect(idp.tokenRequests).toHaveLength(1);
    expect(api.requests).toHaveLength(2);
  });
});

describe('rotated refresh tokens', () => {
  it('writes the rotated token before the new access token is used, and sends it next time', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond((fields) =>
      fields.refresh_token === 'refresh-1'
        ? tokenAnswer(staffClaims({ marker: 'first-renewal' }), { refresh_token: 'refresh-2' })
        : tokenAnswer(staffClaims({ marker: 'second-renewal' }), { refresh_token: 'refresh-3' })
    );
    let storeDuringRequest: StoredMindbodyToken | undefined;
    const api = await startRecorder(() => {
      storeDuringRequest = tokens.get(CALLER);
      return zeroBalance;
    });
    const renewal = renewalFor(idp, tokens);

    await runWithCaller(contextFor(tokens, renewal), () => getClientAccountBalancesTool('1', clientFor(api)));

    expect(storeDuringRequest?.refreshToken).toBe('refresh-2');
    expect(storeDuringRequest?.accessToken).toBe(encodeJwt(staffClaims({ marker: 'first-renewal' })));

    clock += 3_600_000 + EXPIRY_MARGIN_MS;
    await runWithCaller(contextFor(tokens, renewal), () => mindbodyAuth.getAuthHeaders());

    expect(idp.tokenRequests).toHaveLength(2);
    expect(idp.tokenRequests[1].refresh_token).toBe('refresh-2');
  });
});

describe('refusals and token checks', () => {
  it('deletes the record, returns the sign-in message and never calls /usertoken/issue', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    process.env.MINDBODY_SOURCE_NAME = 'stub-source';
    process.env['MINDBODY_SOURCE_PASSWORD'] = 'stub-source-password';
    idp.respond(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    const realPost = axios.post;
    const post = spyOn(axios, 'post').mockImplementation(((url: string, ...rest: unknown[]) => {
      if (String(url).includes('/usertoken/issue')) {
        throw new Error('per-user mode must not call /usertoken/issue');
      }
      return (realPost as (...args: unknown[]) => unknown)(url, ...rest);
    }) as typeof axios.post);
    try {
      const error = await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () =>
        mindbodyAuth.getAuthHeaders()
      ).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(MindbodyAuthError);
      expect((error as Error).message).toContain('/oauth/start');
      expect(tokens.get(CALLER)).toBeUndefined();
      expect(idp.tokenRequests).toHaveLength(1);
    } finally {
      post.mockRestore();
    }
  });

  it('deletes a record whose refreshed token names another site', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond(() => tokenAnswer(staffClaims({ SubscriberId: '1' })));

    const error = await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () =>
      mindbodyAuth.getAuthHeaders()
    ).catch((caught: unknown) => caught);

    expect((error as Error).message).toContain('/oauth/start');
    expect(tokens.get(CALLER)).toBeUndefined();
  });

  it('deletes a record whose refreshed token is not a staff token', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond(() => tokenAnswer(staffClaims({ UserType: 'MindbodyUniversalConsumer' })));

    const error = await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () =>
      mindbodyAuth.getAuthHeaders()
    ).catch((caught: unknown) => caught);

    expect((error as Error).message).toContain('/oauth/start');
    expect(tokens.get(CALLER)).toBeUndefined();
  });

  it('deletes a record whose refreshed token names another subject', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond(() => tokenAnswer(staffClaims({ sub: 'another-login' })));

    const error = await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () =>
      mindbodyAuth.getAuthHeaders()
    ).catch((caught: unknown) => caught);

    expect((error as Error).message).toContain('/oauth/start');
    expect(tokens.get(CALLER)).toBeUndefined();
  });
});

describe('B102 B104: the sign-in changes while a refresh is in flight', () => {
  const newerSignIn = (subject: string) =>
    tokenFor({ accessToken: encodeJwt(staffClaims({ sub: subject, marker: 'newer' })), refreshToken: 'refresh-newer', subject });

  async function renewWhile(change: (tokens: InMemoryTokenStore) => void, answer: IdpAnswer) {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond(() => {
      change(tokens);
      return answer;
    });
    const result = await runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () => mindbodyAuth.getAuthHeaders()).then(
      (headers) => ({ authorization: headers.Authorization }),
      (error: unknown) => ({ error })
    );
    expect(idp.tokenRequests).toHaveLength(1);
    return { result, stored: tokens.get(CALLER) };
  }

  const answers: Array<[string, IdpAnswer]> = [
    ['200', tokenAnswer(staffClaims({ marker: 'renewed' }))],
    ['200 for another subject', tokenAnswer(staffClaims({ sub: 'staff-sub-9' }))],
    ['invalid_grant', { status: 400, body: { error: 'invalid_grant' } }],
    ['503', { status: 503, body: {} }],
  ];

  it.each(answers)('a sign-out stays signed out when the refresh answers %s', async (_label, answer) => {
    const { result, stored } = await renewWhile((tokens) => tokens.delete(CALLER), answer);
    expect(stored).toBeUndefined();
    expect(result).toMatchObject({ error: { name: 'MindbodyAuthError', message: expect.stringContaining('No Mindbody credential is stored') } });
  });

  it.each(answers)('a new sign-in by the same staff member is kept and used when the refresh answers %s', async (_label, answer) => {
    const newer = newerSignIn('staff-sub-1');
    const { result, stored } = await renewWhile((tokens) => tokens.set(CALLER, newer), answer);
    expect(stored).toEqual(newer);
    expect(result).toEqual({ authorization: `Bearer ${newer.accessToken}` });
  });

  it.each(answers)('a new sign-in by another staff member is kept, and the older call fails, when the refresh answers %s', async (_label, answer) => {
    const newer = newerSignIn('staff-sub-2');
    const { result, stored } = await renewWhile((tokens) => tokens.set(CALLER, newer), answer);
    expect(stored).toEqual(newer);
    expect(result).toMatchObject({ error: { name: 'MindbodyAuthError', message: expect.stringContaining('another staff login') } });
  });

  it('reports a refused refresh as final when the old record cannot be deleted', async () => {
    const { result } = await renewWhile(
      (tokens) => {
        tokens.delete = () => {
          throw new Error('could not be deleted (EBUSY)');
        };
      },
      { status: 400, body: { error: 'invalid_grant' } }
    );
    expect(result).toMatchObject({ error: { name: 'MindbodyAuthError', message: expect.stringContaining('could not be deleted (EBUSY)') } });
  });
});

describe('transient refresh failures', () => {
  it('keeps the record after a 5xx and refreshes again once the provider recovers', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond((_fields, attempt) =>
      attempt === 1 ? { status: 503, body: {} } : tokenAnswer(staffClaims({ marker: 'renewed' }))
    );
    const renewal = renewalFor(idp, tokens);

    await expect(
      runWithCaller(contextFor(tokens, renewal), () => mindbodyAuth.getAuthHeaders())
    ).rejects.toThrow(/stored sign-in is kept/);
    expect(tokens.get(CALLER)).toBeDefined();

    const headers = await runWithCaller(contextFor(tokens, renewal), () => mindbodyAuth.getAuthHeaders());
    expect(headers.Authorization).toBe(bearer(staffClaims({ marker: 'renewed' })));
    expect(idp.tokenRequests).toHaveLength(2);
  });

  it('keeps the record when the identity provider cannot be reached', async () => {
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    const renewal = new CallerTokenRenewal({
      siteId: SITE,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_AUTH,
      tokens,
      identityUrl: 'http://127.0.0.1:1',
      now: () => clock,
      timeoutMs: 2_000,
    });

    await expect(
      runWithCaller(contextFor(tokens, renewal), () => mindbodyAuth.getAuthHeaders())
    ).rejects.toThrow(/stored sign-in is kept/);
    expect(tokens.get(CALLER)).toBeDefined();
  });

  it('times out a hanging refresh, keeps the record and releases the lock', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond((_fields, attempt) =>
      attempt === 1 ? { status: 200, body: {}, hang: true } : tokenAnswer(staffClaims({ marker: 'renewed' }))
    );
    const renewal = renewalFor(idp, tokens, { timeoutMs: 500 });

    await expect(
      runWithCaller(contextFor(tokens, renewal), () => mindbodyAuth.getAuthHeaders())
    ).rejects.toThrow(/stored sign-in is kept/);
    expect(tokens.get(CALLER)).toBeDefined();

    const headers = await runWithCaller(contextFor(tokens, renewal), () => mindbodyAuth.getAuthHeaders());
    expect(headers.Authorization).toBe(bearer(staffClaims({ marker: 'renewed' })));
  });

  it('keeps the record when our client credentials are refused', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond(() => ({ status: 401, body: { error: 'invalid_client' } }));

    await expect(
      runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () => mindbodyAuth.getAuthHeaders())
    ).rejects.toThrow(/stored sign-in is kept/);
    expect(tokens.get(CALLER)).toBeDefined();
  });

  it('keeps the record when the token answer carries no access token', async () => {
    const idp = await startIdentityProvider();
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, tokenFor({ expiresAt: new Date(clock - 1).toISOString() }));
    idp.respond(() => ({ status: 200, body: { refresh_token: 'refresh-2' } }));

    await expect(
      runWithCaller(contextFor(tokens, renewalFor(idp, tokens)), () => mindbodyAuth.getAuthHeaders())
    ).rejects.toThrow(/stored sign-in is kept/);
    expect(tokens.get(CALLER)).toBeDefined();
  });
});

describe('shared mode', () => {
  it('still re-issues the source user token and replays a 401', async () => {
    useSharedLogin();
    process.env.MINDBODY_SOURCE_NAME = 'stub-source';
    process.env['MINDBODY_SOURCE_PASSWORD'] = 'stub-source-password';
    mindbodyAuth.resetTokenState();
    let balanceHits = 0;
    const api = await startRecorder((request) => {
      if (request.path.endsWith('/usertoken/issue')) {
        return { status: 200, body: { TokenType: 'Bearer', AccessToken: 'shared-token', Expires: '2099-01-01T00:00:00Z' } };
      }
      balanceHits += 1;
      return balanceHits === 1 ? { status: 401, body: {} } : zeroBalance;
    });
    const realPost = axios.post;
    const post = spyOn(axios, 'post').mockImplementation(((url: string, ...rest: unknown[]) => {
      return (realPost as (...args: unknown[]) => unknown)(api.url + new URL(String(url)).pathname, ...rest);
    }) as typeof axios.post);
    try {
      await runWithCaller({ caller: CALLER, tokens: new InMemoryTokenStore() }, () =>
        getClientAccountBalancesTool('1', clientFor(api))
      );

      expect(api.requests.filter((request) => request.path.endsWith('/usertoken/issue'))).toHaveLength(2);
      expect(api.requests.filter((request) => request.path.endsWith('/client/clientaccountbalances'))).toHaveLength(2);
    } finally {
      post.mockRestore();
    }
  });
});
