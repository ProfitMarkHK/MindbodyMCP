import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import axios from 'axios';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { AUTH_MODE_ENV } from '../src/api/authMode.js';
import { mindbodyAuth, MindbodyAuthError } from '../src/api/auth.js';
import { MindbodyApiClient } from '../src/api/client.js';
import { runWithCaller } from '../src/api/callerContext.js';
import { SIGN_IN_SCOPE } from '../src/api/signIn.js';
import { InMemoryTokenStore, type StoredMindbodyToken } from '../src/api/tokenStore.js';
import { CallerTokenRefresher, REFRESH_MARGIN_MS } from '../src/api/tokenRefresh.js';
import { getClientAccountBalancesTool } from '../src/tools/clientAccount.js';

const CALLER = 'alice@studio.example';
const SITE = '-99';
const CLIENT_ID = 'web-client';
const WEB_CLIENT_SHARED_VALUE = 'client-secret-sentinel';
const OLD_ACCESS = 'old-access-sentinel';
const OLD_REFRESH = 'old-refresh-sentinel';

const b64urlJson = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

function accessTokenWith(claims: Record<string, unknown>): string {
  return `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson(claims)}.signature`;
}

function staffClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { UserType: 'MindbodyAccountStaff', SubscriberId: -99, sub: 'staff-sub-1', ...overrides };
}

function refreshedToken(accessToken: string, refreshToken = 'new-refresh', expiresIn = 3600): Record<string, unknown> {
  return { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn, token_type: 'Bearer' };
}

const MANAGED_ENV = [
  AUTH_MODE_ENV,
  'MINDBODY_API_KEY',
  'MINDBODY_SITE_ID',
  'MINDBODY_SOURCE_NAME',
  'MINDBODY_SOURCE_PASSWORD',
] as const;

const store = new InMemoryTokenStore();
let envSnapshot: Record<string, string | undefined>;

beforeEach(() => {
  envSnapshot = Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
  process.env[AUTH_MODE_ENV] = 'per-user';
  process.env['MINDBODY_API_KEY'] = 'stub-api-key';
  process.env.MINDBODY_SITE_ID = SITE;
  delete process.env.MINDBODY_SOURCE_NAME;
  delete process.env.MINDBODY_SOURCE_PASSWORD;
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

function storedToken(now: number, overrides: Partial<StoredMindbodyToken> = {}): StoredMindbodyToken {
  return {
    accessToken: OLD_ACCESS,
    refreshToken: OLD_REFRESH,
    expiresAt: new Date(now + 3_600_000).toISOString(),
    subject: 'staff-sub-1',
    siteId: SITE,
    ...overrides,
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
  answer: (index: number) => { status: number; body: unknown; delayMs?: number }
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
      const { status, body, delayMs } = answer(requests.length);
      const send = () => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (delayMs) setTimeout(send, delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

interface ApiRequest {
  method: string;
  path: string;
  authorization: string | undefined;
}

interface ApiRecorder {
  url: string;
  requests: ApiRequest[];
  stop: () => Promise<void>;
}

async function startApiRecorder(
  answer: (index: number) => { status: number; body: unknown } = () => ({
    status: 200,
    body: { Clients: [], PaginationResponse: { TotalResults: 0 } },
  }),
  onRequest?: (index: number) => void
): Promise<ApiRecorder> {
  const requests: ApiRequest[] = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method ?? '',
      path: (req.url ?? '').split('?')[0],
      authorization: req.headers.authorization,
    });
    onRequest?.(requests.length);
    const { status, body } = answer(requests.length);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function refresherFor(identity: { url: string }, now: () => number): CallerTokenRefresher {
  return new CallerTokenRefresher({
    siteId: SITE,
    clientId: CLIENT_ID,
    clientSecret: WEB_CLIENT_SHARED_VALUE,
    identityBaseUrl: identity.url,
    now,
  });
}

function asCaller<T>(refresh: CallerTokenRefresher, work: () => T): T {
  return runWithCaller({ caller: CALLER, tokens: store, refresh }, work);
}

const balancesAnswer = {
  status: 200,
  body: { Clients: [{ Id: '1', AccountBalance: 12 }], PaginationResponse: { TotalResults: 1 } },
};

describe('a stored per-user token renews before expiry', () => {
  it('refreshes an expired token once, then sends the tool request with the new token', async () => {
    const clock = Date.parse('2026-12-08T12:00:00.000Z');
    const newAccess = accessTokenWith(staffClaims());
    const idp = await startIdentityProvider(() => ({ status: 200, body: refreshedToken(newAccess) }));
    const api = await startApiRecorder(() => balancesAnswer);
    try {
      store.set(CALLER, storedToken(clock, { expiresAt: new Date(clock - 1_000).toISOString() }));
      const client = new MindbodyApiClient({ apiUrl: api.url, readOnly: false });

      const result = await asCaller(refresherFor(idp, () => clock), () =>
        getClientAccountBalancesTool('1', client)
      );

      expect(result.accountBalance).toBe(12);
      expect(idp.requests).toHaveLength(1);
      expect(idp.requests[0].path).toBe('/connect/token');
      expect(idp.requests[0].params.get('grant_type')).toBe('refresh_token');
      expect(idp.requests[0].params.get('refresh_token')).toBe(OLD_REFRESH);
      expect(idp.requests[0].params.get('scope')).toBe(SIGN_IN_SCOPE);
      expect(idp.requests[0].params.get('client_id')).toBe(CLIENT_ID);
      expect(idp.requests[0].params.get('client_secret')).toBe(WEB_CLIENT_SHARED_VALUE);
      expect(api.requests).toHaveLength(1);
      expect(api.requests[0].authorization).toBe(`Bearer ${newAccess}`);
    } finally {
      await api.stop();
      await idp.stop();
    }
  });

  it(`refreshes within ${REFRESH_MARGIN_MS / 1000} s of expiry and leaves a longer-lived token alone`, async () => {
    const clock = Date.parse('2026-12-08T12:00:00.000Z');
    const newAccess = accessTokenWith(staffClaims());
    const idp = await startIdentityProvider(() => ({ status: 200, body: refreshedToken(newAccess) }));
    try {
      const refresh = refresherFor(idp, () => clock);

      store.set(CALLER, storedToken(clock, { expiresAt: new Date(clock + REFRESH_MARGIN_MS + 1_000).toISOString() }));
      expect((await asCaller(refresh, () => mindbodyAuth.getAuthHeaders())).Authorization).toBe(`Bearer ${OLD_ACCESS}`);
      expect(idp.requests).toHaveLength(0);

      store.set(CALLER, storedToken(clock, { expiresAt: new Date(clock + REFRESH_MARGIN_MS - 1_000).toISOString() }));
      expect((await asCaller(refresh, () => mindbodyAuth.getAuthHeaders())).Authorization).toBe(`Bearer ${newAccess}`);
      expect(idp.requests).toHaveLength(1);
    } finally {
      await idp.stop();
    }
  });

  it('shares one refresh across ten concurrent calls with an expired token', async () => {
    const clock = Date.parse('2026-12-08T12:00:00.000Z');
    const newAccess = accessTokenWith(staffClaims());
    const idp = await startIdentityProvider(() => ({ status: 200, body: refreshedToken(newAccess), delayMs: 100 }));
    const api = await startApiRecorder(() => balancesAnswer);
    try {
      store.set(CALLER, storedToken(clock, { expiresAt: new Date(clock - 1_000).toISOString() }));
      const refresh = refresherFor(idp, () => clock);
      const client = new MindbodyApiClient({ apiUrl: api.url, readOnly: false });

      const results = await Promise.all(
        Array.from({ length: 10 }, () => asCaller(refresh, () => getClientAccountBalancesTool('1', client)))
      );

      expect(idp.requests).toHaveLength(1);
      for (const result of results) expect(result.accountBalance).toBe(12);
      expect(api.requests).toHaveLength(10);
      for (const request of api.requests) expect(request.authorization).toBe(`Bearer ${newAccess}`);
    } finally {
      await api.stop();
      await idp.stop();
    }
  });
});

describe('a 401 renews once and replays once', () => {
  it('replays the request with the new token after one refresh', async () => {
    const clock = Date.parse('2026-12-08T12:00:00.000Z');
    const newAccess = accessTokenWith(staffClaims());
    const idp = await startIdentityProvider(() => ({ status: 200, body: refreshedToken(newAccess) }));
    const api = await startApiRecorder((index) =>
      index === 1 ? { status: 401, body: {} } : balancesAnswer
    );
    try {
      store.set(CALLER, storedToken(clock));
      const client = new MindbodyApiClient({ apiUrl: api.url, readOnly: false, retryDelayMs: 1 });

      await asCaller(refresherFor(idp, () => clock), () => getClientAccountBalancesTool('1', client));

      expect(api.requests.map((request) => request.authorization)).toEqual([
        `Bearer ${OLD_ACCESS}`,
        `Bearer ${newAccess}`,
      ]);
      expect(idp.requests).toHaveLength(1);
      expect(idp.requests[0].params.get('refresh_token')).toBe(OLD_REFRESH);
    } finally {
      await api.stop();
      await idp.stop();
    }
  });

  it('fails on a second 401 and sends no further refresh', async () => {
    const clock = Date.parse('2026-12-08T12:00:00.000Z');
    const idp = await startIdentityProvider(() => ({
      status: 200,
      body: refreshedToken(accessTokenWith(staffClaims())),
    }));
    const api = await startApiRecorder(() => ({ status: 401, body: {} }));
    try {
      store.set(CALLER, storedToken(clock));
      const client = new MindbodyApiClient({ apiUrl: api.url, readOnly: false, retryDelayMs: 1 });

      const error = await asCaller(refresherFor(idp, () => clock), () =>
        getClientAccountBalancesTool('1', client)
      ).catch((caught: unknown) => caught);

      expect(String((error as Error).message)).toContain('401');
      expect(api.requests).toHaveLength(2);
      expect(idp.requests).toHaveLength(1);
    } finally {
      await api.stop();
      await idp.stop();
    }
  });

  it('saves a rotated refresh token before the replayed request uses the new access token', async () => {
    let clock = Date.parse('2026-12-08T12:00:00.000Z');
    const access2 = accessTokenWith(staffClaims({ sub: 'staff-sub-2' }));
    const access3 = accessTokenWith(staffClaims({ sub: 'staff-sub-3' }));
    const idp = await startIdentityProvider((index) =>
      index === 1
        ? { status: 200, body: refreshedToken(access2, 'refresh-2') }
        : { status: 200, body: refreshedToken(access3, 'refresh-3') }
    );
    const refreshTokenSeenOnReplay: Array<string | undefined> = [];
    const api = await startApiRecorder(
      (index) => (index === 1 ? { status: 401, body: {} } : balancesAnswer),
      (index) => {
        if (index === 2) refreshTokenSeenOnReplay.push(store.get(CALLER)?.refreshToken);
      }
    );
    try {
      store.set(CALLER, storedToken(clock));
      const refresh = refresherFor(idp, () => clock);
      const client = new MindbodyApiClient({ apiUrl: api.url, readOnly: false, retryDelayMs: 1 });

      await asCaller(refresh, () => getClientAccountBalancesTool('1', client));

      expect(refreshTokenSeenOnReplay).toEqual(['refresh-2']);
      expect(store.get(CALLER)?.refreshToken).toBe('refresh-2');
      expect(store.get(CALLER)?.accessToken).toBe(access2);

      clock += 3_600_001;
      await asCaller(refresh, () => mindbodyAuth.getAuthHeaders());

      expect(idp.requests.map((request) => request.params.get('refresh_token'))).toEqual([
        OLD_REFRESH,
        'refresh-2',
      ]);
      expect(store.get(CALLER)?.refreshToken).toBe('refresh-3');
    } finally {
      await api.stop();
      await idp.stop();
    }
  });
});

describe('a refused renewal sends the caller back to sign-in', () => {
  it('deletes the record, returns the sign-in message and never calls /usertoken/issue', async () => {
    const clock = Date.parse('2026-12-08T12:00:00.000Z');
    const realPost = axios.post.bind(axios);
    let issueCalls = 0;
    const post = spyOn(axios, 'post').mockImplementation((async (url: string, ...rest: unknown[]) => {
      if (String(url).includes('/usertoken/issue')) issueCalls += 1;
      return (realPost as (...args: unknown[]) => unknown)(url, ...rest);
    }) as typeof axios.post);
    const idp = await startIdentityProvider(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    const api = await startApiRecorder(() => balancesAnswer);
    try {
      store.set(CALLER, storedToken(clock, { expiresAt: new Date(clock - 1_000).toISOString() }));
      const client = new MindbodyApiClient({ apiUrl: api.url, readOnly: false });

      const error = await asCaller(refresherFor(idp, () => clock), () =>
        getClientAccountBalancesTool('1', client)
      ).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(MindbodyAuthError);
      expect((error as Error).message).toContain('/oauth/start');
      expect(store.get(CALLER)).toBeUndefined();
      expect(issueCalls).toBe(0);
      expect(api.requests).toHaveLength(0);
      expect(idp.requests).toHaveLength(1);
    } finally {
      post.mockRestore();
      await api.stop();
      await idp.stop();
    }
  });

  it('deletes the record when the renewed token is for another site', async () => {
    const clock = Date.parse('2026-12-08T12:00:00.000Z');
    const otherSite = accessTokenWith(staffClaims({ SubscriberId: 42 }));
    const idp = await startIdentityProvider(() => ({ status: 200, body: refreshedToken(otherSite) }));
    const api = await startApiRecorder(() => balancesAnswer);
    try {
      store.set(CALLER, storedToken(clock, { expiresAt: new Date(clock - 1_000).toISOString() }));
      const client = new MindbodyApiClient({ apiUrl: api.url, readOnly: false });

      const error = await asCaller(refresherFor(idp, () => clock), () =>
        getClientAccountBalancesTool('1', client)
      ).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(MindbodyAuthError);
      expect((error as Error).message).toContain('/oauth/start');
      expect(store.get(CALLER)).toBeUndefined();
      expect(api.requests).toHaveLength(0);
    } finally {
      await api.stop();
      await idp.stop();
    }
  });

  it('keeps the record when the identity provider cannot be reached', async () => {
    const clock = Date.parse('2026-12-08T12:00:00.000Z');
    store.set(CALLER, storedToken(clock, { expiresAt: new Date(clock - 1_000).toISOString() }));

    const error = await asCaller(refresherFor({ url: 'http://127.0.0.1:1' }, () => clock), () =>
      mindbodyAuth.getAuthHeaders()
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MindbodyAuthError);
    expect((error as Error).message).toContain('refresh failed');
    expect(store.get(CALLER)?.refreshToken).toBe(OLD_REFRESH);
  });
});

describe('the no-retry rule for writes is unchanged by a refresh', () => {
  it('does not replay a POST that fails with 502 after a successful refresh', async () => {
    const clock = Date.parse('2026-12-08T12:00:00.000Z');
    const idp = await startIdentityProvider(() => ({
      status: 200,
      body: refreshedToken(accessTokenWith(staffClaims())),
    }));
    const api = await startApiRecorder(() => ({ status: 502, body: {} }));
    try {
      store.set(CALLER, storedToken(clock, { expiresAt: new Date(clock - 1_000).toISOString() }));
      const client = new MindbodyApiClient({ apiUrl: api.url, readOnly: false, retryDelayMs: 1 });

      const error = await asCaller(refresherFor(idp, () => clock), () =>
        client.post('/class/addclienttoclass', { ClientId: '1', ClassId: '2' })
      ).catch((caught: unknown) => caught);

      expect((error as Error).message).toContain('NOT retried');
      expect(api.requests).toHaveLength(1);
      expect(idp.requests).toHaveLength(1);
    } finally {
      await api.stop();
      await idp.stop();
    }
  });
});
