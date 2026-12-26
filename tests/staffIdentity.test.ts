import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import axios, { type AxiosRequestConfig } from 'axios';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mindbodyAuth } from '../src/api/auth.js';
import { AUTH_SETUP_ENV, useRemoteOAuth, useSharedLogin } from './support/auth-setup.js';
import { runWithCaller } from '../src/api/callerContext.js';
import type { IMindbodyClient } from '../src/api/client.js';
import { InMemoryTokenStore, type StoredMindbodyToken } from '../src/api/tokenStore.js';
import { SimpleCache } from '../src/cache/index.js';
import { getSignedInStaffTool } from '../src/tools/staffIdentity.js';

const MANAGED_ENV = [
  ...AUTH_SETUP_ENV,
  'MINDBODY_API_KEY',
  'MINDBODY_SITE_ID',
  'MINDBODY_SOURCE_NAME',
  'MINDBODY_SOURCE_PASSWORD',
] as const;

const encodePart = (value: Record<string, unknown>): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

const encodeJwt = (claims: Record<string, unknown>): string =>
  `${encodePart({ alg: 'none', typ: 'JWT' })}.${encodePart(claims)}.stub-signature`;

const SHARED_BEARER = encodeJwt({ UserType: 'MindbodyAccountStaff', sub: 'shared-source-sub' });
const CALLER = 'alice@example.com';
const CALLER_BEARER = 'caller-access-token';

const ADA = {
  Id: 42,
  FirstName: 'Ada',
  LastName: 'Lovelace',
  DisplayName: 'Ada L',
  Name: 'Ada Lovelace',
  Email: 'ada@example.invalid',
};
const CHARLES = {
  Id: 43,
  FirstName: 'Charles',
  LastName: 'Babbage',
  DisplayName: 'Charles B',
  Name: 'Charles Babbage',
  Email: 'charles@example.invalid',
};

interface IdentityRequest {
  method: string;
  path: string;
  authorization: string | undefined;
}

interface IdentityServer {
  url: string;
  requests: IdentityRequest[];
  respond: (answer: { status: number; body: unknown }) => void;
  stop: () => Promise<void>;
}

async function startIdentityServer(): Promise<IdentityServer> {
  const requests: IdentityRequest[] = [];
  let answer: { status: number; body: unknown } = {
    status: 200,
    body: { email: ADA.Email },
  };
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method ?? '',
      path: (req.url ?? '').split('?')[0],
      authorization: req.headers.authorization,
    });
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    respond: (next) => {
      answer = next;
    },
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function staffClient(rows: ReadonlyArray<Record<string, unknown>>): {
  client: IMindbodyClient;
  reads: Array<Record<string, unknown> | undefined>;
} {
  const reads: Array<Record<string, unknown> | undefined> = [];
  const client = {
    async get(url: string, config?: AxiosRequestConfig) {
      reads.push(config?.params as Record<string, unknown> | undefined);
      if (url !== '/staff/staff') throw new Error(`unexpected GET ${url}`);
      const limit = Number(config?.params?.Limit ?? rows.length);
      const offset = Number(config?.params?.Offset ?? 0);
      const page = rows.slice(offset, offset + limit);
      return {
        StaffMembers: page,
        PaginationResponse: {
          RequestedLimit: limit,
          RequestedOffset: offset,
          PageSize: page.length,
          TotalResults: rows.length,
        },
      };
    },
    async post() {
      throw new Error('no POST expected');
    },
  } as IMindbodyClient;
  return { client, reads };
}

function withSharedTokenIssue() {
  return spyOn(axios, 'post').mockImplementation((async (url: string) => {
    if (!String(url).includes('/usertoken/issue')) throw new Error(`unexpected POST ${url}`);
    return {
      data: { TokenType: 'Bearer', AccessToken: SHARED_BEARER, Expires: '2099-01-01T00:00:00.000Z' },
    };
  }) as unknown as typeof axios.post);
}

function storedToken(accessToken: string): StoredMindbodyToken {
  return {
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    subject: 'mindbody-login-1',
    siteId: '-99',
    clientId: 'mindbody-oauth-client-1',
  };
}

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe('getSignedInStaffTool', () => {
  let envSnapshot: Record<string, string | undefined>;

  beforeEach(() => {
    envSnapshot = snapshotEnv();
    useSharedLogin();
    process.env['MINDBODY_API_KEY'] = 'stub-api-key';
    process.env.MINDBODY_SITE_ID = '-99';
    process.env.MINDBODY_SOURCE_NAME = 'stub-source';
    process.env['MINDBODY_SOURCE_PASSWORD'] = 'stub-source-password';
    mindbodyAuth.resetTokenState();
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    mindbodyAuth.resetTokenState();
  });

  it('matches the staff row by email, ignoring case and surrounding whitespace, and returns only that row', async () => {
    const identity = await startIdentityServer();
    const post = withSharedTokenIssue();
    try {
      identity.respond({ status: 200, body: { email: '  ADA@Example.INVALID ' } });
      const { client, reads } = staffClient([CHARLES, ADA]);

      const result = await getSignedInStaffTool(client, new SimpleCache(5), identity.url);

      expect(result).toEqual({
        staffId: 42,
        firstName: 'Ada',
        lastName: 'Lovelace',
        displayName: 'Ada L',
        email: 'ada@example.invalid',
        siteId: '-99',
        userType: 'MindbodyAccountStaff',
        matchCount: 1,
      });
      expect(identity.requests).toHaveLength(1);
      expect(identity.requests[0].path).toBe('/connect/userinfo');
      expect(identity.requests[0].authorization).toBe(`Bearer ${SHARED_BEARER}`);
      expect(reads).toEqual([{ Limit: 200, Offset: 0 }]);

      const output = JSON.stringify(result);
      expect(output).not.toContain(CHARLES.Email);
      expect(output).not.toContain(CHARLES.FirstName);
      expect(output).not.toContain(CHARLES.LastName);
      expect(output).not.toContain(SHARED_BEARER);
    } finally {
      post.mockRestore();
      await identity.stop();
    }
  });

  it("reports the bearer token's userType even when userinfo names another", async () => {
    const identity = await startIdentityServer();
    const post = withSharedTokenIssue();
    try {
      identity.respond({ status: 200, body: { email: ADA.Email, UserType: 'MindbodyUniversalConsumer' } });
      const { client } = staffClient([ADA]);

      const result = await getSignedInStaffTool(client, new SimpleCache(5), identity.url);

      expect(result.userType).toBe('MindbodyAccountStaff');
    } finally {
      post.mockRestore();
      await identity.stop();
    }
  });

  it('returns no ID and a reason when no staff row carries the login email', async () => {
    const identity = await startIdentityServer();
    const post = withSharedTokenIssue();
    try {
      identity.respond({ status: 200, body: { email: 'nobody@example.invalid' } });
      const { client } = staffClient([CHARLES, ADA]);

      const result = await getSignedInStaffTool(client, new SimpleCache(5), identity.url);

      expect(result.staffId).toBeUndefined();
      expect(result.matchCount).toBe(0);
      expect(result.reason).toContain('No staff member');
      const output = JSON.stringify(result);
      for (const staff of [ADA, CHARLES]) {
        expect(output).not.toContain(staff.Email);
        expect(output).not.toContain(staff.FirstName);
        expect(output).not.toContain(staff.LastName);
      }
      expect(output).not.toContain(SHARED_BEARER);
    } finally {
      post.mockRestore();
      await identity.stop();
    }
  });

  it('returns no ID and a reason when several staff rows share the login email', async () => {
    const identity = await startIdentityServer();
    const post = withSharedTokenIssue();
    try {
      const twins = [
        { Id: 51, FirstName: 'Grace', LastName: 'Hopper', DisplayName: 'Grace H', Email: 'shared@example.invalid' },
        { Id: 52, FirstName: 'Alan', LastName: 'Turing', DisplayName: 'Alan T', Email: ' SHARED@example.invalid ' },
      ];
      identity.respond({ status: 200, body: { email: 'shared@example.invalid' } });
      const { client } = staffClient(twins);

      const result = await getSignedInStaffTool(client, new SimpleCache(5), identity.url);

      expect(result.staffId).toBeUndefined();
      expect(result.matchCount).toBe(2);
      expect(result.reason).toContain('2 staff members');
      const output = JSON.stringify(result);
      for (const twin of twins) {
        expect(output).not.toContain(twin.FirstName);
        expect(output).not.toContain(twin.LastName);
        expect(output).not.toContain('shared@example.invalid');
      }
      expect(output).not.toContain(SHARED_BEARER);
    } finally {
      post.mockRestore();
      await identity.stop();
    }
  });

  it('names the HTTP status when userinfo fails and reads no staff list', async () => {
    const identity = await startIdentityServer();
    const post = withSharedTokenIssue();
    try {
      identity.respond({ status: 401, body: { error: 'invalid_token' } });
      const { client, reads } = staffClient([ADA]);

      const error = await getSignedInStaffTool(client, new SimpleCache(5), identity.url).catch(
        (caught: unknown) => caught
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('HTTP 401');
      expect((error as Error).message).not.toContain(SHARED_BEARER);
      expect(reads).toHaveLength(0);
    } finally {
      post.mockRestore();
      await identity.stop();
    }
  });

  it("uses the caller's stored token in per-user mode and never issues a source token", async () => {
    useRemoteOAuth();
    const store = new InMemoryTokenStore();
    store.set(CALLER, storedToken(CALLER_BEARER));
    const identity = await startIdentityServer();
    const post = spyOn(axios, 'post').mockImplementation(async () => {
      throw new Error('per-user mode must not call /usertoken/issue');
    });
    try {
      const { client } = staffClient([ADA]);

      const result = await runWithCaller({ caller: CALLER, tokens: store }, () =>
        getSignedInStaffTool(client, new SimpleCache(5), identity.url)
      );

      expect(result.staffId).toBe(42);
      expect(result.userType).toBeUndefined();
      expect(identity.requests[0].authorization).toBe(`Bearer ${CALLER_BEARER}`);
      expect(post).not.toHaveBeenCalled();
    } finally {
      post.mockRestore();
      await identity.stop();
    }
  });

  it('serves the staff list from cache for 60 minutes, then reads it again', async () => {
    const start = new Date('2026-06-15T12:00:00Z');
    const minutesLater = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
    const identity = await startIdentityServer();
    const post = withSharedTokenIssue();
    try {
      const { client, reads } = staffClient([ADA]);
      const cache = new SimpleCache(5);

      setSystemTime(start);
      await getSignedInStaffTool(client, cache, identity.url);
      setSystemTime(minutesLater(59));
      await getSignedInStaffTool(client, cache, identity.url);
      expect(reads).toHaveLength(1);
      expect(identity.requests).toHaveLength(2);

      setSystemTime(minutesLater(61));
      await getSignedInStaffTool(client, cache, identity.url);
      expect(reads).toHaveLength(2);
    } finally {
      setSystemTime();
      post.mockRestore();
      await identity.stop();
    }
  });
});
