import { afterAll, beforeAll, describe, expect, it, mock, setDefaultTimeout } from 'bun:test';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  hasValidBearerToken,
  isLoopbackBindHost,
  resolveSseAuthToken,
  withBearerAuth,
} from '../src/sseAuth.js';
import { buildStubEnv } from './support/mindbody-stub.js';

setDefaultTimeout(30_000);

const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
const BUN_BINARY = process.execPath;
const PER_RUN_RANDOM_TOKEN = `tok-${randomBytes(16).toString('hex')}`;
const WRONG_SAME_LENGTH = `tok-${'0'.repeat(PER_RUN_RANDOM_TOKEN.length - 4)}`;
const WRONG_OTHER_LENGTH = 'short';
const STDERR_PUMP_DRAIN_MS = 50;

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function request(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string; streamMs?: number },
): Promise<HttpResult> {
  return new Promise((done, fail) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers },
      (res) => {
        let body = '';
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          res.destroy();
          done({ status: res.statusCode ?? 0, headers: res.headers, body });
        };
        const timer = setTimeout(finish, options.streamMs ?? 2_000);
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          if (/event: endpoint\ndata: [^\n]+\n/.test(body)) finish();
        });
        res.on('end', finish);
        res.on('error', finish);
      },
    );
    req.on('error', fail);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = net.createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => done(port));
    });
  });
}

function portIsClosed(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); done(false); });
    socket.once('error', () => done(true));
  });
}

interface SpawnedServer {
  proc: ReturnType<typeof Bun.spawn>;
  stdout: () => string;
  stderr: () => string;
  waitFor: (pattern: string, timeoutMs?: number) => Promise<void>;
  stop: () => Promise<void>;
}

let scratchDir: string;

function spawnServer(args: string[], extraEnv: Record<string, string>): SpawnedServer {
  const env = { ...buildStubEnv({ apiUrl: 'http://127.0.0.1:1/public/v6', scratchDir }), ...extraEnv };
  const proc = Bun.spawn([BUN_BINARY, 'run', SERVER_ENTRY, ...args], {
    cwd: scratchDir,
    env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let out = '';
  let err = '';
  const pump = async (stream: ReadableStream<Uint8Array>, sink: (text: string) => void) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) sink(decoder.decode(chunk, { stream: true }));
  };
  void pump(proc.stdout as ReadableStream<Uint8Array>, (t) => { out += t; });
  void pump(proc.stderr as ReadableStream<Uint8Array>, (t) => { err += t; });

  return {
    proc,
    stdout: () => out,
    stderr: () => err,
    waitFor: async (pattern, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!err.includes(pattern)) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for "${pattern}"; stderr:\n${err}`);
        if (proc.exitCode !== null) throw new Error(`server exited (${proc.exitCode}) before "${pattern}"; stderr:\n${err}`);
        await Bun.sleep(25);
      }
    },
    stop: async () => {
      if (proc.exitCode === null) proc.kill();
      await proc.exited;
    },
  };
}

function sessionIdFrom(body: string): string | undefined {
  return /data: \/sse\?sessionId=([0-9a-f-]+)/.exec(body)?.[1];
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'sse-auth-'));
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('hasValidBearerToken (issue #40)', () => {
  it('accepts the exact token with the Bearer scheme, case-insensitively', () => {
    expect(hasValidBearerToken(`Bearer ${PER_RUN_RANDOM_TOKEN}`, PER_RUN_RANDOM_TOKEN)).toBe(true);
    expect(hasValidBearerToken(`bearer ${PER_RUN_RANDOM_TOKEN}`, PER_RUN_RANDOM_TOKEN)).toBe(true);
  });

  it('rejects a missing header, another scheme and a bare token', () => {
    expect(hasValidBearerToken(undefined, PER_RUN_RANDOM_TOKEN)).toBe(false);
    expect(hasValidBearerToken('', PER_RUN_RANDOM_TOKEN)).toBe(false);
    expect(hasValidBearerToken(`Basic ${PER_RUN_RANDOM_TOKEN}`, PER_RUN_RANDOM_TOKEN)).toBe(false);
    expect(hasValidBearerToken(PER_RUN_RANDOM_TOKEN, PER_RUN_RANDOM_TOKEN)).toBe(false);
    expect(hasValidBearerToken('Bearer ', PER_RUN_RANDOM_TOKEN)).toBe(false);
  });

  it('parses a long whitespace-padded header in linear time (the regex it replaced backtracked quadratically)', () => {
    const padding = '\t'.repeat(200_000);
    const started = performance.now();
    expect(hasValidBearerToken(`bearer${padding}x`, PER_RUN_RANDOM_TOKEN)).toBe(false);
    expect(hasValidBearerToken(`bearer${padding}`, PER_RUN_RANDOM_TOKEN)).toBe(false);
    expect(hasValidBearerToken(`Bearer${padding}${PER_RUN_RANDOM_TOKEN}${padding}`, PER_RUN_RANDOM_TOKEN)).toBe(true);
    expect(hasValidBearerToken(`Bearer ${' '.repeat(200_000)}${PER_RUN_RANDOM_TOKEN}`, PER_RUN_RANDOM_TOKEN)).toBe(true);
    expect(performance.now() - started).toBeLessThan(250);
  });

  it('rejects a scheme that only starts with Bearer', () => {
    expect(hasValidBearerToken(`Bearerx ${PER_RUN_RANDOM_TOKEN}`, PER_RUN_RANDOM_TOKEN)).toBe(false);
    expect(hasValidBearerToken(`Bearer${PER_RUN_RANDOM_TOKEN}`, PER_RUN_RANDOM_TOKEN)).toBe(false);
  });

  it('rejects a wrong token of the same length and of another length without throwing', () => {
    expect(WRONG_SAME_LENGTH.length).toBe(PER_RUN_RANDOM_TOKEN.length);
    expect(() => hasValidBearerToken(`Bearer ${WRONG_SAME_LENGTH}`, PER_RUN_RANDOM_TOKEN)).not.toThrow();
    expect(hasValidBearerToken(`Bearer ${WRONG_SAME_LENGTH}`, PER_RUN_RANDOM_TOKEN)).toBe(false);
    expect(() => hasValidBearerToken(`Bearer ${WRONG_OTHER_LENGTH}`, PER_RUN_RANDOM_TOKEN)).not.toThrow();
    expect(hasValidBearerToken(`Bearer ${WRONG_OTHER_LENGTH}`, PER_RUN_RANDOM_TOKEN)).toBe(false);
    expect(hasValidBearerToken(`Bearer ${'é'.repeat(PER_RUN_RANDOM_TOKEN.length)}`, PER_RUN_RANDOM_TOKEN), 'same character count, different byte length: the length check must use bytes').toBe(false);
  });
});

describe('resolveSseAuthToken', () => {
  it.each(['0.0.0.0', '::', '192.168.1.10', 'mcp.example.com'])('refuses %s without a token, naming MCP_AUTH_TOKEN', (host) => {
    for (const raw of [undefined, '', '   ']) {
      expect(() => resolveSseAuthToken(host, raw, () => {})).toThrow(/MCP_AUTH_TOKEN/);
    }
  });

  it('returns the trimmed token off loopback, with no warning', () => {
    const warn = mock(() => {});
    expect(resolveSseAuthToken('0.0.0.0', `  ${PER_RUN_RANDOM_TOKEN}\n`, warn)).toBe(PER_RUN_RANDOM_TOKEN);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['127.0.0.1', '::1', 'localhost'])('allows %s without a token and warns once', (host) => {
    expect(isLoopbackBindHost(host)).toBe(true);
    const warn = mock((_message: string) => {});
    expect(resolveSseAuthToken(host, undefined, warn)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('MCP_AUTH_TOKEN');
  });
});

describe('withBearerAuth (spy on the wrapped listener)', () => {
  let server: http.Server;
  let port: number;
  const next = mock((req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(299);
    res.end(`reached ${req.method} ${req.url}`);
  });

  beforeAll(async () => {
    server = http.createServer(withBearerAuth(PER_RUN_RANDOM_TOKEN, next));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  it('refuses POST /sse?sessionId=… with no or a wrong token before the listener runs', async () => {
    next.mockClear();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    for (const headers of [
      {},
      { Authorization: `Bearer ${WRONG_SAME_LENGTH}` },
      { Authorization: `Bearer ${WRONG_OTHER_LENGTH}` },
      { Authorization: `Basic ${PER_RUN_RANDOM_TOKEN}` },
    ]) {
      const res = await request(port, {
        method: 'POST',
        path: '/sse?sessionId=00000000-0000-0000-0000-000000000000',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
      });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body).not.toContain(PER_RUN_RANDOM_TOKEN);
    }
    expect(next).not.toHaveBeenCalled();
  });

  it('passes the correct token, OPTIONS and GET /health through to the listener', async () => {
    next.mockClear();
    expect((await request(port, { path: '/sse', headers: { Authorization: `Bearer ${PER_RUN_RANDOM_TOKEN}` } })).status).toBe(299);
    expect((await request(port, { method: 'OPTIONS', path: '/sse' })).status).toBe(299);
    expect((await request(port, { path: '/health' })).status).toBe(299);
    expect(next).toHaveBeenCalledTimes(3);
  });

  it('guards /info and /health under another method or a query string', async () => {
    next.mockClear();
    expect((await request(port, { path: '/info' })).status).toBe(401);
    expect((await request(port, { method: 'POST', path: '/health' })).status).toBe(401);
    expect((await request(port, { path: '/health?x=1' })).status).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('returns the listener unchanged when no token is configured', () => {
    expect(withBearerAuth(undefined, next)).toBe(next);
  });
});

describe('SSE server off loopback without a token', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', '   '],
  ])('exits non-zero before listening when MCP_AUTH_TOKEN is %s', async (_label, token) => {
    const port = await freePort();
    const env: Record<string, string> = {};
    if (token !== undefined) env.MCP_AUTH_TOKEN = token;
    const server = spawnServer(['--transport', 'sse', '--host', '0.0.0.0', '--port', String(port)], env);
    const exitCode = await server.proc.exited;
    await Bun.sleep(STDERR_PUMP_DRAIN_MS);

    expect(exitCode).not.toBe(0);
    expect(server.stderr()).toContain('MCP_AUTH_TOKEN');
    expect(server.stderr()).not.toContain('listening on');
    expect(await portIsClosed(port)).toBe(true);
  }, 20_000);
});

describe('SSE server with MCP_AUTH_TOKEN set', () => {
  let server: SpawnedServer;
  let port: number;
  const bodies: string[] = [];
  const auth = { Authorization: `Bearer ${PER_RUN_RANDOM_TOKEN}` };
  const call = async (options: Parameters<typeof request>[1]) => {
    const res = await request(port, options);
    bodies.push(res.body);
    return res;
  };

  beforeAll(async () => {
    port = await freePort();
    server = spawnServer(['--transport', 'sse', '--host', '127.0.0.1', '--port', String(port)], { MCP_AUTH_TOKEN: PER_RUN_RANDOM_TOKEN });
    await server.waitFor('listening on');
  }, 20_000);

  afterAll(async () => {
    await server.stop();
  });

  it('GET /sse without a token, with another scheme or with a wrong token gets 401 and no session', async () => {
    for (const headers of [
      {},
      { Authorization: `Basic ${PER_RUN_RANDOM_TOKEN}` },
      { Authorization: `Bearer ${WRONG_SAME_LENGTH}` },
      { Authorization: `Bearer ${WRONG_OTHER_LENGTH}` },
    ]) {
      const res = await call({ path: '/sse', headers });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.body).not.toContain('event: endpoint');
      expect(res.body).not.toContain('sessionId');
    }
  });

  it('GET /sse with the correct token gets 200 and an endpoint event', async () => {
    const res = await call({ path: '/sse', headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.body).toContain('event: endpoint');
    expect(sessionIdFrom(res.body)).toBeDefined();
  });

  it('POST /sse?sessionId=<real id> without or with a wrong token gets 401, not 404', async () => {
    const stream = await call({ path: '/sse', headers: auth });
    const sessionId = sessionIdFrom(stream.body);
    expect(sessionId).toBeDefined();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    for (const headers of [{}, { Authorization: `Bearer ${WRONG_SAME_LENGTH}` }, { Authorization: `Bearer ${WRONG_OTHER_LENGTH}` }]) {
      const res = await call({
        method: 'POST',
        path: `/sse?sessionId=${sessionId}`,
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
      });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
    }
  });

  it('GET /health is open; OPTIONS /sse is 204 with no stream', async () => {
    const health = await call({ path: '/health' });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body).status).toBe('healthy');

    const preflight = await call({ method: 'OPTIONS', path: '/sse' });
    expect(preflight.status).toBe(204);
    expect(preflight.body).toBe('');
    expect(preflight.headers['content-type']).toBeUndefined();
  });

  it('sends CORS headers but never Access-Control-Allow-Credentials (bearer auth, no cookies)', async () => {
    const preflight = await call({ method: 'OPTIONS', path: '/sse', headers: { Origin: 'https://client.example' } });
    expect(preflight.headers['access-control-allow-origin']).toBe('*');
    expect(preflight.headers['access-control-allow-headers']).toContain('Authorization');

    const stream = await call({ path: '/sse', headers: auth });
    expect(stream.status).toBe(200);
    expect(stream.headers['access-control-allow-origin']).toBe('*');

    const sessionId = sessionIdFrom(stream.body);
    expect(sessionId).toBeDefined();
    const message = await call({
      method: 'POST',
      path: `/sse?sessionId=${sessionId}`,
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(message.headers['access-control-allow-origin']).toBe('*');

    for (const res of [preflight, stream, message]) {
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    }
  });

  it('B120: sends the configured Access-Control-Allow-Origin, and only that, on refusals too', async () => {
    const configured = 'https://app.example';
    const corsPort = await freePort();
    const corsServer = spawnServer(['--transport', 'sse', '--host', '127.0.0.1', '--port', String(corsPort)], {
      MCP_AUTH_TOKEN: PER_RUN_RANDOM_TOKEN,
      MCP_CORS_ORIGIN: configured,
    });
    try {
      await corsServer.waitFor('listening on');
      const Origin = 'https://other.example';
      const refusals = [
        { status: 401, path: '/sse', headers: { Origin } },
        { status: 401, path: '/nowhere', headers: { Origin } },
        { status: 403, path: '/sse', headers: { ...auth, Origin, Host: 'evil.example' } },
        { status: 404, path: '/nowhere', headers: { ...auth, Origin } },
        { status: 404, path: '//', headers: { ...auth, Origin } },
      ];
      for (const { status, path, headers } of refusals) {
        const res = await request(corsPort, { path, headers });
        expect(res.status, path).toBe(status);
        expect(res.headers['access-control-allow-origin'], `${status} ${path}`).toBe(configured);
        expect(res.headers['access-control-allow-credentials']).toBeUndefined();
      }
    } finally {
      await corsServer.stop();
    }
  });

  it('/info needs the token and reports the SSE transport', async () => {
    expect((await call({ path: '/info' })).status).toBe(401);
    const info = await call({ path: '/info', headers: auth });
    expect(info.status).toBe(200);
    expect(JSON.parse(info.body).transport.type).toBe('sse');
  });

  it('a request failing the DNS-rebinding Host check with no token gets 401, not 403', async () => {
    const unauthenticated = await call({ path: '/sse', headers: { Host: 'evil.example' } });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.body).not.toContain('Host');
    const authenticated = await call({ path: '/sse', headers: { ...auth, Host: 'evil.example' } });
    expect(authenticated.status, 'control: the same Host with the token is what the guard rejects').toBe(403);
  });

  it('never prints or returns the token', async () => {
    await Bun.sleep(50);
    expect(server.stdout()).not.toContain(PER_RUN_RANDOM_TOKEN);
    expect(server.stderr()).not.toContain(PER_RUN_RANDOM_TOKEN);
    for (const body of bodies) expect(body).not.toContain(PER_RUN_RANDOM_TOKEN);
    expect(bodies.length).toBeGreaterThan(10);
  });
});

describe('SSE server on loopback without a token', () => {
  it('starts, accepts GET /sse without credentials and warns exactly once', async () => {
    const port = await freePort();
    const server = spawnServer(['--transport', 'sse', '--host', '127.0.0.1', '--port', String(port)], {});
    try {
      await server.waitFor('listening on');
      const res = await request(port, { path: '/sse' });
      expect(res.status).toBe(200);
      expect(res.body).toContain('event: endpoint');
      const warnings = server.stderr().split('\n').filter((line) => line.includes('MCP_AUTH_TOKEN'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('WARNING');
    } finally {
      await server.stop();
    }
  }, 20_000);
});

describe('STDIO transport', () => {
  it('needs no token and prints no auth warning', async () => {
    const server = spawnServer([], {});
    try {
      await server.waitFor('started (STDIO)');
      expect(server.stderr()).not.toContain('MCP_AUTH_TOKEN');
      expect(server.stderr()).not.toContain('WARNING');
    } finally {
      await server.stop();
    }
  }, 20_000);
});
