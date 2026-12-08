import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { cacheScopeForAuthMode, createHttpServer, perUserCacheScopeFor } from '../src/httpServer.js';
import { currentCacheScope, runWithCacheScope, SimpleCache, SOURCE_USER_PRINCIPAL } from '../src/cache/index.js';
import { InMemoryTokenStore, type StoredMindbodyToken } from '../src/api/tokenStore.js';
import { MindbodyApiClient } from '../src/api/client.js';
import { assertCallerCredential } from '../src/api/auth.js';
import { addClientToClassTool, getClassesTool } from '../src/tools/classManagement.js';
import { getClientNames, getLocationNames } from '../src/utils/referenceData.js';

const START = '2026-01-05';
const END = '2026-01-11';

const MANAGED_ENV = [
  'MINDBODY_AUTH_MODE',
  'MINDBODY_API_KEY',
  'MINDBODY_SITE_ID',
  'MINDBODY_SOURCE_NAME',
  'MINDBODY_SOURCE_PASSWORD',
] as const;

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function storedToken(accessToken: string, subject: string): StoredMindbodyToken {
  return {
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    subject,
    siteId: '-99',
  };
}

interface SpyRequest {
  method: string;
  path: string;
  authorization: string | undefined;
}

interface Spy {
  url: string;
  requests: SpyRequest[];
  count: (path: string) => number;
  stop: () => Promise<void>;
}

async function startSpy(): Promise<Spy> {
  const requests: SpyRequest[] = [];
  const server = http.createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    const authorization = req.headers.authorization;
    requests.push({ method: req.method ?? '', path, authorization });
    const token = (authorization ?? '').replace(/^Bearer /, '');
    let body: unknown;
    if (path === '/class/classes') {
      body = {
        Classes: [
          {
            Id: 501,
            ClassDescription: { Name: `classes-for-${token}`, Description: '' },
            Staff: { Name: 'Jane Doe' },
            StartDateTime: '2026-01-05T09:00:00',
            EndDateTime: '2026-01-05T10:00:00',
            Location: { Id: 1, Name: 'Main Studio' },
            MaxCapacity: 20,
            TotalBooked: 5,
            IsWaitlistAvailable: false,
            IsCanceled: false,
            Substitute: false,
          },
        ],
        PaginationResponse: { TotalResults: 1 },
      };
    } else if (path === '/client/clients') {
      body = {
        Clients: [{ Id: 'c1', FirstName: token, LastName: 'Client', CreationDate: '2025-01-01T00:00:00', Status: 'Active' }],
        PaginationResponse: { TotalResults: 1 },
      };
    } else if (path === '/site/locations') {
      body = { Locations: [{ Id: 1, Name: 'Main Studio' }], PaginationResponse: { TotalResults: 1 } };
    } else if (path === '/class/addclienttoclass') {
      body = { Visit: { Id: 9001 } };
    }
    if (body === undefined) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ Error: { Message: `unexpected ${path}`, Code: 'NotFound' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    count: (path) => requests.filter((request) => request.path === path).length,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

interface ToolDeps {
  client: MindbodyApiClient;
  cache: SimpleCache;
  scopes: string[];
}

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

function cacheToolServer(deps: ToolDeps): Server {
  const server = new Server({ name: 'cache-stub', version: '0.0.0' }, { capabilities: { tools: {} } });
  const names = ['clients', 'classes', 'locations', 'book'];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: names.map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    try {
      await assertCallerCredential();
      deps.scopes.push(currentCacheScope().principal);
      switch (request.params.name) {
        case 'clients':
          return text(Object.fromEntries(await getClientNames(['c1'], { client: deps.client, cache: deps.cache })));
        case 'classes':
          return text(await getClassesTool(START, END, undefined, undefined, undefined, deps.client, deps.cache));
        case 'locations':
          return text(Object.fromEntries(await getLocationNames({ client: deps.client, cache: deps.cache })));
        case 'book':
          return text(await addClientToClassTool('c1', 501, false, false, undefined, deps.client, deps.cache));
        default:
          throw new Error(`unknown tool ${request.params.name}`);
      }
    } catch (error) {
      return {
        content: [{ type: 'text' as const, text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
        isError: true,
      };
    }
  });
  return server;
}

interface Harness {
  spy: Spy;
  store: InMemoryTokenStore;
  scopes: string[];
  connect: (caller: string) => Promise<Client>;
  close: () => Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const spy = await startSpy();
  const store = new InMemoryTokenStore();
  const scopes: string[] = [];
  const cache = new SimpleCache(5);
  const client = new MindbodyApiClient({ apiUrl: spy.url, readOnly: false });
  const httpServer = createHttpServer({
    createServer: () => cacheToolServer({ client, cache, scopes }),
    port: 0,
    host: '127.0.0.1',
    verifyAccessJwt: async (jwt) => jwt,
    cacheScopeFor: cacheScopeForAuthMode(store),
    tokenStore: store,
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  return {
    spy,
    store,
    scopes,
    connect: async (caller) => {
      const mcp = new Client({ name: 't', version: '0' });
      await mcp.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
          requestInit: { headers: { 'Cf-Access-Jwt-Assertion': caller } },
        })
      );
      return mcp;
    },
    close: async () => {
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await spy.stop();
    },
  };
}

async function call(mcp: Client, name: string): Promise<unknown> {
  const result = await mcp.callTool({ name, arguments: {} });
  const answer = (result.content as Array<{ text: string }>)[0].text;
  if (result.isError) throw new Error(answer);
  return JSON.parse(answer);
}

async function callRaw(mcp: Client, name: string): Promise<{ isError: boolean; text: string }> {
  const result = await mcp.callTool({ name, arguments: {} });
  return {
    isError: result.isError === true,
    text: (result.content as Array<{ text: string }>)[0].text,
  };
}

describe('per-user cache scope over HTTP', () => {
  let envSnapshot: Record<string, string | undefined>;
  let harness: Harness;

  beforeEach(async () => {
    envSnapshot = snapshotEnv();
    process.env.MINDBODY_AUTH_MODE = 'per-user';
    process.env['MINDBODY_API_KEY'] = 'stub-api-key';
    process.env.MINDBODY_SITE_ID = '-99';
    delete process.env.MINDBODY_SOURCE_NAME;
    delete process.env.MINDBODY_SOURCE_PASSWORD;
    harness = await startHarness();
  });

  afterEach(async () => {
    await harness.close();
    restoreEnv(envSnapshot);
  });

  it('keys a client read by the Mindbody login: B gets the stub answer to B token, not A', async () => {
    harness.store.set('alice@example.com', storedToken('alice-token', 'staff-alice'));
    harness.store.set('bob@example.com', storedToken('bob-token', 'staff-bob'));
    const alice = await harness.connect('alice@example.com');
    const bob = await harness.connect('bob@example.com');

    const aliceRead = await call(alice, 'clients');
    const bobRead = await call(bob, 'clients');
    await alice.close();
    await bob.close();

    expect(harness.spy.requests.map((request) => request.authorization)).toEqual([
      'Bearer alice-token',
      'Bearer bob-token',
    ]);
    expect(JSON.stringify(aliceRead)).toContain('alice-token');
    expect(JSON.stringify(bobRead)).toContain('bob-token');
    expect(JSON.stringify(bobRead)).not.toContain('alice-token');
    expect(harness.scopes).toEqual(['staff-alice', 'staff-bob']);
  });

  it('serves a repeated read within the TTL from the same principal cache', async () => {
    harness.store.set('alice@example.com', storedToken('alice-token', 'staff-alice'));
    const alice = await harness.connect('alice@example.com');

    await call(alice, 'classes');
    await call(alice, 'classes');
    await alice.close();

    expect(harness.spy.count('/class/classes')).toBe(1);
    expect(harness.scopes).toEqual(['staff-alice', 'staff-alice']);
  });

  it('shares site configuration across principals: A and B read locations once', async () => {
    harness.store.set('alice@example.com', storedToken('alice-token', 'staff-alice'));
    harness.store.set('bob@example.com', storedToken('bob-token', 'staff-bob'));
    const alice = await harness.connect('alice@example.com');
    const bob = await harness.connect('bob@example.com');

    await call(alice, 'locations');
    await call(bob, 'locations');
    await alice.close();
    await bob.close();

    expect(harness.spy.count('/site/locations')).toBe(1);
    expect(harness.scopes).toEqual(['staff-alice', 'staff-bob']);
  });

  it('clears another principal cached class list when one caller writes', async () => {
    harness.store.set('alice@example.com', storedToken('alice-token', 'staff-alice'));
    harness.store.set('bob@example.com', storedToken('bob-token', 'staff-bob'));
    const alice = await harness.connect('alice@example.com');
    const bob = await harness.connect('bob@example.com');

    await call(alice, 'classes');
    await call(bob, 'classes');
    expect(harness.spy.count('/class/classes')).toBe(2);

    expect(await call(alice, 'book')).toMatchObject({ success: true });
    await call(bob, 'classes');
    await alice.close();
    await bob.close();

    expect(harness.spy.count('/class/classes')).toBe(3);
  });

  it('shares entries between two callers signed in with the same staff login', async () => {
    harness.store.set('alice@example.com', storedToken('alice-token', 'staff-shared'));
    harness.store.set('bob@example.com', storedToken('bob-token', 'staff-shared'));
    const alice = await harness.connect('alice@example.com');
    const bob = await harness.connect('bob@example.com');

    await call(alice, 'classes');
    await call(bob, 'classes');
    await alice.close();
    await bob.close();

    expect(harness.spy.count('/class/classes')).toBe(1);
    expect(harness.scopes).toEqual(['staff-shared', 'staff-shared']);
  });

  it('keeps a caller entries when the access token is replaced by a refresh', async () => {
    harness.store.set('alice@example.com', storedToken('alice-token', 'staff-alice'));
    const alice = await harness.connect('alice@example.com');

    await call(alice, 'classes');
    harness.store.set('alice@example.com', storedToken('refreshed-token', 'staff-alice'));
    await call(alice, 'classes');
    await alice.close();

    expect(harness.spy.count('/class/classes')).toBe(1);
    expect(harness.scopes).toEqual(['staff-alice', 'staff-alice']);
  });

  it('keeps a caller with no stored token out of the cache and names the sign-in route', async () => {
    const mallory = await harness.connect('mallory@example.com');

    const result = await callRaw(mallory, 'classes');
    await mallory.close();

    expect(result.isError).toBe(true);
    expect(result.text).toContain('/oauth/start');
    expect(harness.spy.requests).toEqual([]);
    expect(harness.scopes).toEqual([]);
  });
});

describe('perUserCacheScopeFor', () => {
  let envSnapshot: Record<string, string | undefined>;

  beforeEach(() => {
    envSnapshot = snapshotEnv();
    process.env.MINDBODY_SITE_ID = '-99';
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
  });

  it('maps a caller to the subject of their stored token', () => {
    const store = new InMemoryTokenStore();
    store.set('alice@example.com', storedToken('alice-token', 'staff-alice'));

    expect(perUserCacheScopeFor(store)('alice@example.com')).toEqual({ siteId: '-99', principal: 'staff-alice' });
  });

  it('gives an unsigned caller a principal of their own, never the shared login', () => {
    const store = new InMemoryTokenStore();

    const scope = perUserCacheScopeFor(store)('nobody@example.com');

    expect(scope.principal).not.toBe(SOURCE_USER_PRINCIPAL);
    expect(scope.principal).toContain('nobody@example.com');
    expect(() => runWithCacheScope(scope, () => 1)).not.toThrow();
  });

  it('treats a token with an empty subject as no identity', () => {
    const store = new InMemoryTokenStore();
    store.set('alice@example.com', storedToken('alice-token', '   '));

    const scope = perUserCacheScopeFor(store)('alice@example.com');

    expect(scope.principal).not.toBe(SOURCE_USER_PRINCIPAL);
    expect(scope.principal).toContain('alice@example.com');
  });

  it('leaves shared mode on its default scope', () => {
    delete process.env.MINDBODY_AUTH_MODE;

    expect(cacheScopeForAuthMode(new InMemoryTokenStore())).toBeUndefined();
  });

  it('maps callers through the token store in per-user mode', () => {
    process.env.MINDBODY_AUTH_MODE = 'per-user';
    const store = new InMemoryTokenStore();
    store.set('alice@example.com', storedToken('alice-token', 'staff-alice'));

    expect(cacheScopeForAuthMode(store)!('alice@example.com')).toEqual({ siteId: '-99', principal: 'staff-alice' });
  });

  it('refuses per-user mode without the caller token store', () => {
    process.env.MINDBODY_AUTH_MODE = 'per-user';

    expect(() => cacheScopeForAuthMode(undefined)).toThrow(/per-user needs the caller token store/);
  });
});
