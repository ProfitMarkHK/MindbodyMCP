import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createAccessJwtVerifier, createHttpServer, gracefulClose, mcpToolLabel, trackConnections, type HttpServerOptions } from '../src/httpServer.js';
import { currentCacheScope, sharedLoginScope, SOURCE_USER_PRINCIPAL } from '../src/cache/scope.js';
import { SimpleCache, runWithCacheScope } from '../src/cache/index.js';
import { cacheScopeForAuthSetup } from '../src/cache/callerScope.js';
import { InMemoryTokenStore, type StoredMindbodyToken } from '../src/api/tokenStore.js';
import { currentCaller } from '../src/api/callerContext.js';

const TEAM = 'studio.cloudflareaccess.com';
const AUD = 'aud-tag-123';

function createStubServer(): Server {
  const server = new Server({ name: 'stub', version: '0.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return server;
}

async function listen(opts: Partial<HttpServerOptions>) {
  const server = createHttpServer({ createServer: createStubServer, port: 0, host: '127.0.0.1', ...opts });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { server, base, stop: () => { server.closeAllConnections(); server.close(); } };
}

const jsonRpc = (method: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method });
const mcpHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

describe('Cloudflare Access JWT', () => {
  let verify: ReturnType<typeof createAccessJwtVerifier>;
  let perUserVerify: ReturnType<typeof createAccessJwtVerifier>;
  let privateKey: CryptoKey;
  let publicKey: CryptoKey;
  let rs384Key: CryptoKey;
  let sign: (claims?: Record<string, unknown>, o?: { aud?: string; iss?: string; key?: CryptoKey; exp?: string | null; alg?: string }) => Promise<string>;
  let svc: Awaited<ReturnType<typeof listen>>;

  beforeAll(async () => {
    ({ publicKey, privateKey } = await generateKeyPair('RS256'));
    const jwk = { ...(await exportJWK(publicKey)), alg: 'RS256', kid: 'k256' };
    const trustedRs384Pair = await generateKeyPair('RS384');
    rs384Key = trustedRs384Pair.privateKey;
    const jwk384 = { ...(await exportJWK(trustedRs384Pair.publicKey)), alg: 'RS384', kid: 'k384' };
    verify = createAccessJwtVerifier({ teamDomain: TEAM, aud: AUD, keys: createLocalJWKSet({ keys: [jwk, jwk384] }) });
    perUserVerify = createAccessJwtVerifier({
      teamDomain: TEAM,
      aud: AUD,
      keys: createLocalJWKSet({ keys: [jwk, jwk384] }),
      perUser: true,
    });
    sign = (claims = { email: 'sam@studio.example' }, o = {}) => {
      const jwt = new SignJWT(claims)
        .setProtectedHeader({ alg: o.alg ?? 'RS256', kid: o.alg === 'RS384' ? 'k384' : 'k256' })
        .setIssuer(o.iss ?? `https://${TEAM}`)
        .setAudience(o.aud ?? AUD);
      if (o.exp !== null) jwt.setExpirationTime(o.exp ?? '5m');
      return jwt.sign(o.key ?? privateKey);
    };
    svc = await listen({ verifyAccessJwt: verify });
  });
  afterAll(() => svc.stop());

  it('returns the email for a valid token', async () => {
    expect(await verify(await sign())).toBe('sam@studio.example');
  });

  it('identifies a service token (empty sub, no email) by common_name, not as unauthenticated', async () => {
    expect(await verify(await sign({ common_name: 'ci-bot.access', sub: '' }))).toBe('ci-bot.access');
    expect(await verify(await sign({ sub: '' }))).toBe('cloudflare-access');
  });

  it('refuses a service token in per-user mode as a headless caller', async () => {
    const refusal = await perUserVerify(await sign({ common_name: 'ci-bot.access', sub: '' }));
    expect(refusal).toMatchObject({ refuse: expect.stringContaining('headless callers are not supported') });
    expect(await perUserVerify(await sign({ email: 'sam@studio.example' }))).toBe('sam@studio.example');
  });

  it('answers a headless caller with 403 and the headless-caller message in per-user mode', async () => {
    const perUserSvc = await listen({ verifyAccessJwt: perUserVerify });
    try {
      const res = await fetch(`${perUserSvc.base}/mcp`, {
        method: 'POST',
        headers: { ...mcpHeaders, 'Cf-Access-Jwt-Assertion': await sign({ common_name: 'ci-bot.access', sub: '' }) },
        body: jsonRpc('tools/list'),
      });
      expect(res.status).toBe(403);
      expect(await res.text()).toContain('headless callers are not supported');
    } finally {
      perUserSvc.stop();
    }
  });

  it('rejects wrong aud, issuer, signer, expired, missing exp, wrong alg and garbage', async () => {
    expect(await verify(await sign(undefined, { aud: 'other' }))).toBeUndefined();
    expect(await verify(await sign(undefined, { iss: 'https://evil.example' }))).toBeUndefined();
    expect(await verify(await sign(undefined, { key: (await generateKeyPair('RS256')).privateKey }))).toBeUndefined();
    expect(await verify(await sign(undefined, { exp: '-1m' }))).toBeUndefined();
    expect(await verify(await sign(undefined, { exp: null }))).toBeUndefined();
    expect(await verify(await sign(undefined, { alg: 'RS384', key: rs384Key }))).toBeUndefined();
    expect(await verify('garbage')).toBeUndefined();
    expect(await verify(undefined)).toBeUndefined();
  });

  it('logs why a token was rejected, never the token itself', async () => {
    const token = await sign(undefined, { aud: 'other' });
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await verify(token)).toBeUndefined();
      const lines = logged.mock.calls.map((args) => args.join(' '));
      expect(lines.some((line) => line.includes('Access JWT rejected'))).toBe(true);
      expect(lines.some((line) => line.includes(token))).toBe(false);
    } finally {
      logged.mockRestore();
    }
  });

  it('gates /mcp on the Cf-Access-Jwt-Assertion header; a bearer token is not a credential', async () => {
    expect((await fetch(`${svc.base}/mcp`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${svc.base}/mcp`, { method: 'POST', headers: { 'Cf-Access-Jwt-Assertion': 'garbage' } })).status).toBe(401);
    const bearer = await fetch(`${svc.base}/mcp`, {
      method: 'POST',
      headers: { ...mcpHeaders, Authorization: `Bearer ${await sign()}` },
      body: jsonRpc('tools/list'),
    });
    expect(bearer.status).toBe(401);
  });

  it('unauthenticated GET and DELETE are 401; authenticated ones are 405 with Allow: POST', async () => {
    expect((await fetch(`${svc.base}/mcp`)).status).toBe(401);
    const headers = { 'Cf-Access-Jwt-Assertion': await sign() };
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch(`${svc.base}/mcp`, { method, headers });
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    }
    expect((await fetch(`${svc.base}/sse`, { headers })).status).toBe(404);
  });

  it('serves /health without auth', async () => {
    expect((await fetch(`${svc.base}/health`)).status).toBe(200);
  });

  it('completes initialize, tools/list and tools/call for two concurrent clients', async () => {
    const connect = async (email: string) => {
      const client = new Client({ name: 't', version: '0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${svc.base}/mcp`), {
          requestInit: { headers: { 'Cf-Access-Jwt-Assertion': await sign({ email }) } },
        })
      );
      return client;
    };
    const [a, b] = await Promise.all([connect('a@studio.example'), connect('b@studio.example')]);
    const [listA, callB] = await Promise.all([a.listTools(), b.callTool({ name: 'ping', arguments: {} })]);
    expect(listA.tools[0].name).toBe('ping');
    expect((callB.content as Array<{ text: string }>)[0].text).toBe('pong');
    await Promise.all([a.close(), b.close()]);
  });

  it('rejects an oversized body with 413 and a malformed one without crashing', async () => {
    const headers = { ...mcpHeaders, 'Cf-Access-Jwt-Assertion': await sign() };
    const big = await fetch(`${svc.base}/mcp`, { method: 'POST', headers, body: 'x'.repeat(5 * 1024 * 1024) });
    expect(big.status).toBe(413);
    const bad = await fetch(`${svc.base}/mcp`, { method: 'POST', headers, body: '{not json' });
    expect(bad.status).toBeLessThan(500);
    expect((await fetch(`${svc.base}/health`)).status).toBe(200);
  });
});

describe('startup guards', () => {
  const noJwt = async () => 'x';

  it('refuses to be built with no auth, or with auth and the unauthenticated flag', () => {
    expect(() => createHttpServer({ createServer: createStubServer, port: 0, host: '127.0.0.1' })).toThrow(/no auth/);
    expect(() =>
      createHttpServer({ createServer: createStubServer, port: 0, host: '127.0.0.1', verifyAccessJwt: noJwt, allowUnauthenticated: true })
    ).toThrow(/cannot be combined/);
  });

  it('refuses unauthenticated mode on a non-loopback bind', () => {
    for (const host of ['0.0.0.0', '192.168.1.5', '::']) {
      expect(() => createHttpServer({ createServer: createStubServer, port: 0, host, allowUnauthenticated: true })).toThrow(/loopback/);
    }
    expect(() => createHttpServer({ createServer: createStubServer, port: 0, host: 'localhost', allowUnauthenticated: true })).not.toThrow();
  });
});

describe('unauthenticated (local) mode', () => {
  let svc: Awaited<ReturnType<typeof listen>>;
  beforeAll(async () => { svc = await listen({ allowUnauthenticated: true }); });
  afterAll(() => svc.stop());

  const rawPost = (host: string) =>
    new Promise<number>((resolve, reject) => {
      const url = new URL(`${svc.base}/mcp`);
      const req = http.request(
        { host: url.hostname, port: url.port, path: '/mcp', method: 'POST', headers: { ...mcpHeaders, Host: host } },
        (res) => { res.resume(); resolve(res.statusCode ?? 0); }
      );
      req.on('error', reject);
      req.end(jsonRpc('tools/list'));
    });

  it('serves a loopback Host and rejects any other Host (DNS rebinding)', async () => {
    expect(await rawPost(`localhost:${new URL(svc.base).port}`)).toBe(200);
    expect(await rawPost('127.0.0.1')).toBe(200);
    expect(await rawPost('attacker.example')).toBe(403);
    expect(await rawPost('attacker.example:3000')).toBe(403);
  });

  it('still answers /health for any Host', async () => {
    expect((await fetch(`${svc.base}/health`, { headers: { Host: 'attacker.example' } })).status).toBe(200);
  });
});

describe('MCP_ALLOWED_HOSTS', () => {
  it('rejects /mcp for other Hosts with 403 before auth, but not /health', async () => {
    const svc = await listen({ verifyAccessJwt: async () => undefined, allowedHosts: ['mcp.example.com'] });
    try {
      const status = (path: string, host: string) =>
        new Promise<number>((resolve, reject) => {
          const url = new URL(svc.base);
          const req = http.request({ host: url.hostname, port: url.port, path, method: path === '/mcp' ? 'POST' : 'GET', headers: { Host: host } }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          req.on('error', reject);
          req.end();
        });
      expect(await status('/mcp', 'foo.up.railway.app')).toBe(403);
      expect(await status('/mcp', 'mcp.example.com')).toBe(401);
      expect(await status('/health', 'foo.up.railway.app')).toBe(200);
    } finally {
      svc.stop();
    }
  });
});

describe('request failures', () => {
  it('returns a generic 500 and keeps serving when the server factory throws', async () => {
    const svc = await listen({
      allowUnauthenticated: true,
      createServer: () => { throw new Error('secret internal detail'); },
    });
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await fetch(`${svc.base}/mcp`, { method: 'POST', headers: mcpHeaders, body: jsonRpc('tools/list') });
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain('secret internal detail');
      expect((await fetch(`${svc.base}/health`)).status).toBe(200);
      const lines = logged.mock.calls.map((args) => String(args[0]));
      expect(lines.some((line) => line.endsWith('POST /mcp client=anonymous tool=unknown'))).toBe(true);
      expect(lines).toContain('[mcp] request failed client=anonymous tool=unknown:');
    } finally {
      logged.mockRestore();
      svc.stop();
    }
  });
});

describe('tool label on [mcp] log lines', () => {
  let svc: Awaited<ReturnType<typeof listen>>;
  beforeAll(async () => { svc = await listen({ allowUnauthenticated: true }); });
  afterAll(() => svc.stop());

  const postLines = async (init: RequestInit): Promise<{ status: number; lines: string[] }> => {
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await fetch(`${svc.base}/mcp`, { method: 'POST', ...init });
      await res.text();
      const lines = logged.mock.calls.map((args) => String(args[0])).filter((line) => line.startsWith('[mcp]'));
      return { status: res.status, lines };
    } finally {
      logged.mockRestore();
    }
  };
  const call = (body: unknown) => ({ headers: mcpHeaders, body: JSON.stringify(body) });

  it('names the called tool for tools/call and the method otherwise', async () => {
    const tool = await postLines(call({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'getSales', arguments: {} } }));
    expect(tool.lines).toEqual([expect.stringMatching(/^\[mcp\] \S+ POST \/mcp client=anonymous tool=getSales$/)]);
    const list = await postLines(call({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    expect(list.lines).toEqual([expect.stringMatching(/ POST \/mcp client=anonymous tool=tools\/list$/)]);
    const ping = await postLines(call({ jsonrpc: '2.0', id: 3, method: 'ping' }));
    expect(ping.lines).toEqual([expect.stringMatching(/ tool=ping$/)]);
    const note = await postLines(call({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(note.status).toBe(202);
    expect(note.lines).toEqual([expect.stringMatching(/ tool=notifications\/initialized$/)]);
  });

  it('names every message of a batch, in order', async () => {
    const batch = await postLines(call([
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'getClients', arguments: {} } },
    ]));
    expect(batch.lines).toEqual([expect.stringMatching(/ tool=tools\/list,getClients$/)]);
  });

  it('logs tool=unknown, once, when no message is read', async () => {
    const malformed = await postLines({ headers: mcpHeaders, body: '{not json' });
    const wrongType = await postLines({ headers: { ...mcpHeaders, 'Content-Type': 'text/plain' }, body: jsonRpc('tools/list') });
    const wrongAccept = await postLines({ headers: { ...mcpHeaders, Accept: 'application/json' }, body: jsonRpc('tools/list') });
    expect([malformed.status, wrongType.status, wrongAccept.status]).toEqual([400, 415, 406]);
    for (const { lines } of [malformed, wrongType, wrongAccept]) {
      expect(lines).toEqual([expect.stringMatching(/ POST \/mcp client=anonymous tool=unknown$/)]);
    }
  });

  it('labels a message with no method, or a tools/call with no usable name, as unknown', () => {
    expect(mcpToolLabel({ jsonrpc: '2.0', id: 1, result: {} })).toBe('unknown');
    expect(mcpToolLabel({ jsonrpc: '2.0', id: 1, method: 'tools/call' })).toBe('unknown');
    expect(mcpToolLabel({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: '' } })).toBe('unknown');
    expect(mcpToolLabel({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 42 } })).toBe('unknown');
  });

  it('never writes a client-chosen name that could break or forge a log line', async () => {
    const forged = 'x\n[mcp] 2026-01-01T00:00:00.000Z POST /mcp client=admin tool=getSales';
    expect(mcpToolLabel({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: forged } })).toBe('invalid');
    expect(mcpToolLabel({ jsonrpc: '2.0', id: 1, method: 'a b' })).toBe('invalid');
    expect(mcpToolLabel({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x'.repeat(65) } })).toBe('invalid');
    const sent = await postLines(call({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: forged, arguments: {} } }));
    expect(sent.lines).toEqual([expect.stringMatching(/ POST \/mcp client=anonymous tool=invalid$/)]);
  });
});

describe('gracefulClose', () => {
  it('lets an in-flight request finish, then closes', async () => {
    let release!: () => void;
    let markInFlight!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inFlight = new Promise<void>((r) => (markInFlight = r));
    const server = http.createServer(async (_req, res) => {
      markInFlight();
      await gate;
      res.end('done');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const inflight = fetch(`http://127.0.0.1:${port}/`, { keepalive: false });
    await inFlight;
    const closed = gracefulClose(server, 5000);
    release();
    expect(await (await inflight).text()).toBe('done');
    await closed;
    expect(server.listening).toBe(false);
  });

  it('cuts a request that outlives the grace period', async () => {
    let markInFlight!: () => void;
    const inFlight = new Promise<void>((r) => (markInFlight = r));
    const server = trackConnections(http.createServer(function neverAnswers() {
      markInFlight();
    }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const inflight = fetch(`http://127.0.0.1:${port}/`).then(() => 'answered', () => 'cut');
    await inFlight;
    await gracefulClose(server, 200);
    expect(await inflight).toBe('cut');
  });
});

describe('cache scope per request', () => {
  function scopeEchoServer(): Server {
    const server = new Server({ name: 'scope', version: '0.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'scope', description: 'scope', inputSchema: { type: 'object', properties: {} } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { content: [{ type: 'text', text: JSON.stringify(currentCacheScope()) }] };
    });
    return server;
  }

  async function scopeSeenByTool(opts: Partial<HttpServerOptions>) {
    const svc = await listen({ allowUnauthenticated: true, createServer: scopeEchoServer, ...opts });
    try {
      const client = new Client({ name: 't', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${svc.base}/mcp`)));
      const result = await client.callTool({ name: 'scope', arguments: {} });
      await client.close();
      return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    } finally {
      svc.stop();
    }
  }

  it('runs every caller as the shared studio login by default', async () => {
    expect((await scopeSeenByTool({})).principal).toBe(SOURCE_USER_PRINCIPAL);
  });

  it('carries the scope chosen for the caller into the tool handler', async () => {
    const seen = await scopeSeenByTool({ cacheScopeFor: (caller) => ({ siteId: '42', principal: `per-user:${caller}` }) });
    expect(seen).toEqual({ siteId: '42', principal: 'per-user:anonymous' });
  });
});

describe('cache scope from the caller token', () => {
  const CALLER = 'alice@example.com';
  const storedToken: StoredMindbodyToken = {
    accessToken: 'alice-token',
    refreshToken: 'alice-refresh',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    subject: 'mindbody-login-a',
    siteId: '-99',
    clientId: 'mindbody-oauth-client-1',
  };

  function cacheEchoServer(cache: SimpleCache): Server {
    const server = new Server({ name: 'cache', version: '0.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'cache', description: 'cache', inputSchema: { type: 'object', properties: {} } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async () => {
      const before = cache.get('k');
      cache.set('k', 'written');
      return {
        content: [
          { type: 'text', text: JSON.stringify({ scope: currentCacheScope(), before, after: cache.get('k') }) },
        ],
      };
    });
    return server;
  }

  async function cacheSeenByTool(tokens: InMemoryTokenStore, cache: SimpleCache) {
    const svc = await listen({
      verifyAccessJwt: async () => CALLER,
      cacheScopeFor: cacheScopeForAuthSetup({ deployment: 'remote', credential: 'oauth' }, tokens),
      createServer: () => cacheEchoServer(cache),
    });
    try {
      const client = new Client({ name: 't', version: '0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${svc.base}/mcp`)));
      const result = await client.callTool({ name: 'cache', arguments: {} });
      await client.close();
      return JSON.parse((result.content as Array<{ text: string }>)[0].text) as {
        scope: { siteId: string; principal: string };
        before: unknown;
        after: unknown;
      };
    } finally {
      svc.stop();
    }
  }

  it("keys a request's cache by the caller's stored token subject", async () => {
    const tokens = new InMemoryTokenStore();
    tokens.set(CALLER, storedToken);
    const cache = new SimpleCache(5);
    runWithCacheScope({ siteId: '-99', principal: 'mindbody-login-a' }, () => cache.set('k', 'alice view'));

    const seen = await cacheSeenByTool(tokens, cache);

    expect(seen.scope).toEqual({ siteId: '-99', principal: 'mindbody-login-a' });
    expect(seen.before).toBe('alice view');
  });

  it('bypasses the cache when the caller has no stored token', async () => {
    const tokens = new InMemoryTokenStore();
    const cache = new SimpleCache(5);
    runWithCacheScope(sharedLoginScope(), () => cache.set('k', 'shared view'));

    const seen = await cacheSeenByTool(tokens, cache);

    expect(seen.before).toBeNull();
    expect(seen.after).toBeNull();
    expect(runWithCacheScope(sharedLoginScope(), () => cache.get('k'))).toBe('shared view');
  });
});

describe('caller context per request', () => {
  function callerEchoServer(): Server {
    const server = new Server({ name: 'caller', version: '0.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'caller', description: 'caller', inputSchema: { type: 'object', properties: {} } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: 'text', text: currentCaller()?.caller ?? 'none' }],
    }));
    return server;
  }

  async function callerSeenByTool(opts: Partial<HttpServerOptions>): Promise<string> {
    const svc = await listen({ createServer: callerEchoServer, ...opts });
    try {
      const client = new Client({ name: 't', version: '0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${svc.base}/mcp`), {
          requestInit: { headers: { 'Cf-Access-Jwt-Assertion': 'verified-by-stub' } },
        })
      );
      const result = await client.callTool({ name: 'caller', arguments: {} });
      await client.close();
      return (result.content as Array<{ text: string }>)[0].text;
    } finally {
      svc.stop();
    }
  }

  it('carries the verified caller into the tool handler', async () => {
    expect(await callerSeenByTool({ verifyAccessJwt: async () => 'sam@studio.example' })).toBe('sam@studio.example');
  });

  it('names an unauthenticated caller as anonymous', async () => {
    expect(await callerSeenByTool({ allowUnauthenticated: true })).toBe('anonymous');
  });
});
