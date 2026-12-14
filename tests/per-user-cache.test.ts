import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { MindbodyAuthError, mindbodyAuth } from '../src/api/auth.js';
import { runWithCaller } from '../src/api/callerContext.js';
import type { IMindbodyClient } from '../src/api/client.js';
import { AUTH_MODE_ENV } from '../src/api/authMode.js';
import { InMemoryTokenStore, type StoredMindbodyToken } from '../src/api/tokenStore.js';
import { cacheScopeForCaller } from '../src/cache/callerScope.js';
import { runWithCacheScopeOrBypass, SimpleCache } from '../src/cache/index.js';
import { addClientToClassTool, getClassDescriptionsTool, getClassesTool } from '../src/tools/classManagement.js';

const MANAGED_ENV = [AUTH_MODE_ENV, 'MINDBODY_API_KEY', 'MINDBODY_SITE_ID'] as const;
const START_DATE = '2026-01-01';
const END_DATE = '2026-01-02';

interface Outbound {
  url: string;
  authorization: string | undefined;
}

const store = new InMemoryTokenStore();

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function storedToken(subject: string, accessToken: string): StoredMindbodyToken {
  return {
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    subject,
    siteId: '-99',
    clientId: 'mindbody-oauth-client-1',
  };
}

function asCaller<T>(caller: string, work: () => Promise<T>): Promise<T> {
  const scope = cacheScopeForCaller(caller, store);
  return runWithCaller({ caller, tokens: store }, () => runWithCacheScopeOrBypass(scope, work));
}

function recordingClient(outbound: Outbound[]): IMindbodyClient {
  const authorization = async () => (await mindbodyAuth.getAuthHeaders()).Authorization;
  return {
    async get(url: string) {
      const bearer = await authorization();
      outbound.push({ url, authorization: bearer });
      if (url === '/class/classes') {
        return {
          Classes: [
            {
              Id: 1,
              ClassDescription: { Name: `classes for ${bearer}`, Description: '' },
              StartDateTime: '2026-01-01T09:00:00',
              EndDateTime: '2026-01-01T10:00:00',
              MaxCapacity: 10,
              TotalBooked: 1,
              IsWaitlistAvailable: true,
              IsCanceled: false,
              Substitute: false,
            },
          ],
          PaginationResponse: { TotalResults: 1 },
        };
      }
      if (url === '/class/classdescriptions') {
        return {
          ClassDescriptions: [{ Id: 1, Name: `descriptions for ${bearer}`, Description: '' }],
          PaginationResponse: { TotalResults: 1 },
        };
      }
      throw new Error(`unexpected GET ${url}`);
    },
    async post(url: string) {
      outbound.push({ url, authorization: await authorization() });
      return { Visit: { Id: 99 } };
    },
  } as IMindbodyClient;
}

function readClasses(caller: string, client: IMindbodyClient, cache: SimpleCache) {
  return asCaller(caller, () =>
    getClassesTool(START_DATE, END_DATE, undefined, undefined, undefined, client, cache)
  );
}

describe('per-user cache scopes', () => {
  let envSnapshot: Record<string, string | undefined>;

  beforeEach(() => {
    envSnapshot = snapshotEnv();
    process.env[AUTH_MODE_ENV] = 'per-user';
    process.env['MINDBODY_API_KEY'] = 'stub-api-key';
    process.env.MINDBODY_SITE_ID = '-99';
    store.clear();
    mindbodyAuth.resetTokenState();
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    mindbodyAuth.resetTokenState();
  });

  it('keeps two Mindbody logins apart, each read with its own outbound token', async () => {
    store.set('alice@example.com', storedToken('mindbody-login-a', 'alice-token'));
    store.set('bob@example.com', storedToken('mindbody-login-b', 'bob-token'));
    const cache = new SimpleCache(5);
    const outbound: Outbound[] = [];
    const client = recordingClient(outbound);

    const alice = await readClasses('alice@example.com', client, cache);
    const bob = await readClasses('bob@example.com', client, cache);

    expect(outbound.map((request) => request.authorization)).toEqual(['Bearer alice-token', 'Bearer bob-token']);
    expect(alice.classes[0].name).toBe('classes for Bearer alice-token');
    expect(bob.classes[0].name).toBe('classes for Bearer bob-token');
  });

  it('serves a repeated read from the cache within the TTL', async () => {
    store.set('alice@example.com', storedToken('mindbody-login-a', 'alice-token'));
    const cache = new SimpleCache(5);
    const outbound: Outbound[] = [];
    const client = recordingClient(outbound);

    await readClasses('alice@example.com', client, cache);
    const again = await readClasses('alice@example.com', client, cache);

    expect(outbound).toHaveLength(1);
    expect(again.classes[0].name).toBe('classes for Bearer alice-token');
  });

  it('shares site configuration across Mindbody logins', async () => {
    store.set('alice@example.com', storedToken('mindbody-login-a', 'alice-token'));
    store.set('bob@example.com', storedToken('mindbody-login-b', 'bob-token'));
    const cache = new SimpleCache(5);
    const outbound: Outbound[] = [];
    const client = recordingClient(outbound);

    await asCaller('alice@example.com', () => getClassDescriptionsTool(client, cache));
    await asCaller('bob@example.com', () => getClassDescriptionsTool(client, cache));

    expect(outbound.map((request) => request.url)).toEqual(['/class/classdescriptions']);
  });

  it('clears every principal cached list when one of them writes', async () => {
    store.set('alice@example.com', storedToken('mindbody-login-a', 'alice-token'));
    store.set('bob@example.com', storedToken('mindbody-login-b', 'bob-token'));
    const cache = new SimpleCache(5);
    const outbound: Outbound[] = [];
    const client = recordingClient(outbound);

    await readClasses('alice@example.com', client, cache);
    await readClasses('bob@example.com', client, cache);
    await asCaller('alice@example.com', () => addClientToClassTool('1', 1, true, false, undefined, client, cache));
    await readClasses('bob@example.com', client, cache);

    expect(outbound.filter((request) => request.url === '/class/classes')).toHaveLength(3);
  });

  it('shares entries between two callers signed in with the same Mindbody login', async () => {
    store.set('alice@example.com', storedToken('mindbody-login-a', 'alice-token'));
    store.set('carol@example.com', storedToken('mindbody-login-a', 'carol-token'));
    const cache = new SimpleCache(5);
    const outbound: Outbound[] = [];
    const client = recordingClient(outbound);

    await readClasses('alice@example.com', client, cache);
    const carol = await readClasses('carol@example.com', client, cache);

    expect(outbound).toHaveLength(1);
    expect(carol.classes[0].name).toBe('classes for Bearer alice-token');
  });

  it("finds a caller's entries after the access token is refreshed", async () => {
    store.set('alice@example.com', storedToken('mindbody-login-a', 'alice-token'));
    const cache = new SimpleCache(5);
    const outbound: Outbound[] = [];
    const client = recordingClient(outbound);

    await readClasses('alice@example.com', client, cache);
    store.set('alice@example.com', storedToken('mindbody-login-a', 'alice-token-renewed'));
    await readClasses('alice@example.com', client, cache);

    expect(outbound).toHaveLength(1);
  });

  it("refuses a caller with no stored token without touching another principal's cache", async () => {
    store.set('alice@example.com', storedToken('mindbody-login-a', 'alice-token'));
    const cache = new SimpleCache(5);
    const outbound: Outbound[] = [];
    const client = recordingClient(outbound);

    await readClasses('alice@example.com', client, cache);
    const refusal = await readClasses('nobody@example.com', client, cache).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(MindbodyAuthError);
    expect((refusal as Error).message).toContain('/oauth/start');
    expect(outbound).toHaveLength(1);

    await readClasses('alice@example.com', client, cache);
    expect(outbound).toHaveLength(1);
  });
});
