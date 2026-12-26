import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createSseRequestHandler, resolveDnsRebindingSettings, type SseRequestHandler } from '../src/sseServer.js';
import { MindbodyStub, buildStubEnv } from './support/mindbody-stub.js';
import { WRITE_TOOL_NAMES } from '../src/readOnly.js';

setDefaultTimeout(30_000);

const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
const BUN_BINARY = process.execPath;
const NORMAL_CLOSE_OF_DESTROYED_STREAM = 'ECONNRESET';
const MISROUTED_RESPONSE_GRACE_MS = 150;
const PER_RUN_RANDOM_TOKEN = `tok-${randomBytes(16).toString('hex')}`;

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = net.createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => done(port));
    });
  });
}

function authHeaders(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

interface PostResult {
  status: number;
  body: string;
  ms: number;
}

function post(
  port: number,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
): Promise<PostResult> {
  const started = Date.now();
  return new Promise((done, fail) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: { 'Content-Type': 'application/json', ...options.headers },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { body += chunk; });
        res.on('end', () => done({ status: res.statusCode ?? 0, body, ms: Date.now() - started }));
      },
    );
    req.on('error', fail);
    req.end(JSON.stringify(options.body ?? { jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
}

type UntypedJsonRpc = Record<string, any>;

interface RawStream {
  sessionId: string;
  messages: Array<UntypedJsonRpc>;
  waitForMessage: (id: number, timeoutMs?: number) => Promise<UntypedJsonRpc>;
  close: () => Promise<void>;
}

function openRawStream(port: number, headers: Record<string, string> = {}): Promise<RawStream> {
  return new Promise((done, fail) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: '/sse', headers }, (res) => {
      if (res.statusCode !== 200) {
        fail(new Error(`GET /sse answered ${res.statusCode}`));
        res.resume();
        return;
      }
      let buffer = '';
      let resolved = false;
      const messages: RawStream['messages'] = [];
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const event = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1] ?? '';
          if (event === 'endpoint' && !resolved) {
            resolved = true;
            const sessionId = /sessionId=([0-9a-f-]+)/.exec(data)?.[1];
            if (!sessionId) {
              fail(new Error(`no sessionId in endpoint event: ${data}`));
              return;
            }
            done({
              sessionId,
              messages,
              waitForMessage: async (id, timeoutMs = 2_000) => {
                const deadline = Date.now() + timeoutMs;
                for (;;) {
                  const found = messages.find((message) => message.id === id);
                  if (found) return found;
                  if (Date.now() > deadline) throw new Error(`no message with id ${id} on stream ${sessionId}`);
                  await Bun.sleep(10);
                }
              },
              close: () =>
                new Promise((closed) => {
                  res.once('close', () => closed());
                  req.destroy();
                }),
            });
          } else if (event === 'message') {
            messages.push(JSON.parse(data));
          }
        }
      });
    });
    req.on('error', (error) => {
      if ((error as NodeJS.ErrnoException).code !== NORMAL_CLOSE_OF_DESTROYED_STREAM) fail(error);
    });
    req.end();
  });
}

function sseClient(port: number, token: string | undefined) {
  const transport = new SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse`), {
    requestInit: { headers: authHeaders(token) },
  });
  const client = new Client({ name: 'sse-routing-test', version: '1.0.0' }, { capabilities: {} });
  return { client, transport };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await Bun.sleep(10);
  }
}

interface InProcessServer {
  port: number;
  handler: SseRequestHandler;
  toolCalls: () => number;
  serversBuilt: () => Server[];
  stop: () => Promise<void>;
}

async function startInProcess(token: string | undefined): Promise<InProcessServer> {
  let toolCalls = 0;
  const serversBuilt: Server[] = [];
  const createMcpServer = () => {
    const server = new Server({ name: 'routing-stub', version: '0.0.0' }, { capabilities: { tools: {} } });
    serversBuilt.push(server);
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'echo', description: 'Echo the text back', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      toolCalls += 1;
      return { content: [{ type: 'text', text: String(request.params.arguments?.text ?? '') }] };
    });
    return server;
  };

  const httpServer = http.createServer();
  await new Promise<void>((done) => httpServer.listen(0, '127.0.0.1', done));
  const { port } = httpServer.address() as net.AddressInfo;

  const handler = createSseRequestHandler({
    createMcpServer,
    authToken: token,
    dnsRebinding: resolveDnsRebindingSettings(port, { MCP_ALLOWED_ORIGINS: 'https://app.example' }),
    corsOrigin: '*',
    serverName: 'routing-stub',
    serverVersion: '0.0.0',
    log: () => undefined,
  });
  httpServer.on('request', handler.listener);

  return {
    port,
    handler,
    toolCalls: () => toolCalls,
    serversBuilt: () => [...serversBuilt],
    stop: async () => {
      await handler.closeAll();
      httpServer.closeAllConnections();
      await new Promise<void>((done) => httpServer.close(() => done()));
    },
  };
}

for (const token of [PER_RUN_RANDOM_TOKEN, undefined]) {
  const label = token ? 'with MCP_AUTH_TOKEN' : 'without a token (loopback)';
  const auth = authHeaders(token);

  describe(`SSE routing in-process (issue #42), ${label}`, () => {
    let server: InProcessServer;

    beforeAll(async () => {
      server = await startInProcess(token);
    });

    afterAll(async () => {
      await server.stop();
    });

    it('an SDK SSE client completes initialize, tools/list and a tool call', async () => {
      const { client, transport } = sseClient(server.port, token);
      await client.connect(transport);
      try {
        expect(client.getServerVersion()?.name).toBe('routing-stub');
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toEqual(['echo']);
        const result = await client.callTool({ name: 'echo', arguments: { text: 'round trip' } });
        expect(result.content).toEqual([{ type: 'text', text: 'round trip' }]);
      } finally {
        await client.close();
      }
    });

    it('POST /sse?sessionId=<live id> answers 202 and the response arrives on that stream', async () => {
      const stream = await openRawStream(server.port, auth);
      try {
        const res = await post(server.port, `/sse?sessionId=${stream.sessionId}`, {
          headers: auth,
          body: { jsonrpc: '2.0', id: 7, method: 'tools/list' },
        });
        expect(res.status).toBe(202);
        const message = await stream.waitForMessage(7);
        expect(message.result.tools.map((tool: { name: string }) => tool.name)).toEqual(['echo']);
      } finally {
        await stream.close();
      }
    });

    it('with two clients connected, a message for A is answered only on A', async () => {
      const a = await openRawStream(server.port, auth);
      const b = await openRawStream(server.port, auth);
      try {
        expect(a.sessionId).not.toBe(b.sessionId);
        const res = await post(server.port, `/sse?sessionId=${a.sessionId}`, {
          headers: auth,
          body: { jsonrpc: '2.0', id: 11, method: 'tools/list' },
        });
        expect(res.status).toBe(202);
        await a.waitForMessage(11);
        await Bun.sleep(MISROUTED_RESPONSE_GRACE_MS);
        expect(b.messages).toEqual([]);
      } finally {
        await a.close();
        await b.close();
      }
    });

    it('GHSA-345p-7cg4-v4c7: each session gets its own Server instance', async () => {
      const before = server.serversBuilt().length;
      const a = await openRawStream(server.port, auth);
      const b = await openRawStream(server.port, auth);
      try {
        const built = server.serversBuilt().slice(before);
        expect(built).toHaveLength(2);
        expect(built[0]).not.toBe(built[1]);
      } finally {
        await a.close();
        await b.close();
      }
    });

    it.each(['//', '//?sessionId=x', '//:bad/sse'])('B119: a request for %s answers 404 and the server keeps serving', async (path) => {
      const res = await post(server.port, path, { headers: auth });
      expect(res.status).toBe(404);
      const stream = await openRawStream(server.port, auth);
      await stream.close();
    }, 5_000);

    it('POST /sse with no sessionId answers 400 within 1s', async () => {
      const res = await post(server.port, '/sse', { headers: auth });
      expect(res.status).toBe(400);
      expect(res.ms).toBeLessThan(1_000);
    });

    it('POST /sse?sessionId=<unknown> answers 404', async () => {
      const res = await post(server.port, `/sse?sessionId=${randomUUID()}`, { headers: auth });
      expect(res.status).toBe(404);
    });

    it('a closed session answers 404 and is gone from the session map', async () => {
      const stream = await openRawStream(server.port, auth);
      expect(server.handler.sessions.has(stream.sessionId)).toBe(true);
      await stream.close();
      await waitUntil(() => !server.handler.sessions.has(stream.sessionId));
      const res = await post(server.port, `/sse?sessionId=${stream.sessionId}`, { headers: auth });
      expect(res.status).toBe(404);
    });

    it.each([
      ['Host', 'evil.example'],
      ['Origin', 'https://evil.example'],
    ])('a POST failing the DNS-rebinding %s check answers 403 and is not dispatched', async (header, value) => {
      const stream = await openRawStream(server.port, auth);
      try {
        const before = server.toolCalls();
        const res = await post(server.port, `/sse?sessionId=${stream.sessionId}`, {
          headers: { ...auth, [header]: value },
          body: { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' } } },
        });
        expect(res.status).toBe(403);
        await Bun.sleep(150);
        expect(server.toolCalls()).toBe(before);
        expect(stream.messages).toEqual([]);
      } finally {
        await stream.close();
      }
    });

    if (token) {
      it('a POST for a live session without the token answers 401 and is not dispatched', async () => {
        const stream = await openRawStream(server.port, auth);
        try {
          const before = server.toolCalls();
          const res = await post(server.port, `/sse?sessionId=${stream.sessionId}`, {
            body: { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'echo', arguments: { text: 'x' } } },
          });
          expect(res.status).toBe(401);
          await Bun.sleep(150);
          expect(server.toolCalls()).toBe(before);
          expect(stream.messages).toEqual([]);
        } finally {
          await stream.close();
        }
      });

      it('an SDK client without the token cannot connect', async () => {
        const { client, transport } = sseClient(server.port, undefined);
        await expect(client.connect(transport)).rejects.toThrow(/401/);
        expect(server.handler.sessions.size).toBe(0);
      });
    }
  });
}

interface RealServer {
  port: number;
  stderr: () => string;
}

async function withRealSseServer(
  env: Record<string, string>,
  cwd: string,
  run: (server: RealServer) => Promise<void>,
): Promise<void> {
  const port = await freePort();
  const proc = Bun.spawn(
    [BUN_BINARY, 'run', SERVER_ENTRY, '--transport', 'sse', '--host', '127.0.0.1', '--port', String(port)],
    { cwd, env, stdout: 'ignore', stderr: 'pipe' },
  );
  let stderr = '';
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) stderr += decoder.decode(chunk, { stream: true });
  })();
  try {
    const deadline = Date.now() + 10_000;
    while (!stderr.includes('listening on')) {
      if (Date.now() > deadline || proc.exitCode !== null) throw new Error(`server did not start; stderr:\n${stderr}`);
      await Bun.sleep(25);
    }
    await run({ port, stderr: () => stderr });
  } finally {
    proc.kill();
    await proc.exited;
  }
}

async function callGetSites(port: number) {
  const { client, transport } = sseClient(port, undefined);
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: 'getSites', arguments: {} });
    return JSON.parse((result.content as Array<{ type: string; text: string }>)[0].text);
  } finally {
    await client.close();
  }
}

describe('SSE round trip (issue #42) against the real server and the Mindbody stub', () => {
  let stub: MindbodyStub;
  let scratchDir: string;
  let env: Record<string, string>;
  let stdioToolNames: string[];

  beforeAll(async () => {
    scratchDir = mkdtempSync(join(tmpdir(), 'sse-routing-'));
    stub = await MindbodyStub.start();
    env = buildStubEnv({ apiUrl: stub.apiUrl, scratchDir });

    const stdio = new StdioClientTransport({ command: BUN_BINARY, args: ['run', SERVER_ENTRY], env, cwd: scratchDir, stderr: 'ignore' });
    const client = new Client({ name: 'sse-routing-stdio', version: '1.0.0' }, { capabilities: {} });
    await client.connect(stdio);
    try {
      stdioToolNames = (await client.listTools()).tools.map((tool) => tool.name);
    } finally {
      await client.close();
    }
  }, 20_000);

  afterAll(async () => {
    await stub?.close();
    rmSync(scratchDir, { recursive: true, force: true });
  });

  for (const token of [PER_RUN_RANDOM_TOKEN, undefined]) {
    it(`${token ? 'with' : 'without'} MCP_AUTH_TOKEN: initialize, tools/list matching STDIO, and getLocations`, async () => {
      await withRealSseServer(token ? { ...env, MCP_AUTH_TOKEN: token } : env, scratchDir, async ({ port, stderr }) => {
        if (token) {
          const anonymous = sseClient(port, undefined);
          await expect(anonymous.client.connect(anonymous.transport)).rejects.toThrow(/401/);
        }

        const { client, transport } = sseClient(port, token);
        await client.connect(transport);
        try {
          expect(client.getServerVersion()?.name).toBe('mindbody-mcp');
          const sseToolNames = (await client.listTools()).tools.map((tool) => tool.name);
          expect(sseToolNames.length).toBeGreaterThan(0);
          expect(sseToolNames).toEqual(stdioToolNames);

          const result = await client.callTool({ name: 'getLocations', arguments: {} });
          expect(result.isError).toBeFalsy();
          const text = (result.content as Array<{ type: string; text: string }>)[0].text;
          expect(JSON.parse(text).locations[0].name).toBe('E2E Main Studio');
        } finally {
          await client.close();
        }
        expect(stderr()).not.toContain(PER_RUN_RANDOM_TOKEN);
      });
    }, 30_000);
  }

  it('read-only mode keeps SSE message POSTs working: reads answer, write tools are absent and refused', async () => {
    await withRealSseServer({ ...env, MCP_READ_ONLY: 'true' }, scratchDir, async ({ port }) => {
      const { client, transport } = sseClient(port, undefined);
      await client.connect(transport);
      try {
        const names = (await client.listTools()).tools.map((tool) => tool.name);
        expect(names).toEqual(stdioToolNames.filter((name) => !WRITE_TOOL_NAMES.has(name)));
        const read = await client.callTool({ name: 'getLocations', arguments: {} });
        expect(read.isError).toBeFalsy();
        const refused = await client.callTool({ name: 'addClient', arguments: { firstName: 'A', lastName: 'B' } });
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused.content)).toContain('MCP_READ_ONLY');
      } finally {
        await client.close();
      }
    });
  }, 30_000);

  it('three concurrent SDK clients each receive a non-empty tool list', async () => {
    await withRealSseServer(env, scratchDir, async ({ port }) => {
      const connections = Array.from({ length: 3 }, () => sseClient(port, undefined));
      try {
        await Promise.all(connections.map(({ client, transport }) => client.connect(transport)));
        const lists = await Promise.all(connections.map(({ client }) => client.listTools()));
        expect(lists).toHaveLength(3);
        for (const { tools } of lists) {
          expect(tools.length).toBeGreaterThan(0);
          expect(tools.map((tool) => tool.name)).toEqual(stdioToolNames);
        }
      } finally {
        await Promise.all(connections.map(({ client }) => client.close()));
      }
    });
  }, 30_000);

  it('getSites over SSE returns the configured site', async () => {
    await withRealSseServer(env, scratchDir, async ({ port }) => {
      const payload = await callGetSites(port);
      expect(payload.error).toBeUndefined();
      expect(payload.site).toMatchObject({ id: -99, name: 'E2E Stub Studio' });
    });
  }, 30_000);

  it('getSites over SSE returns an error and no site when Mindbody lists no sites', async () => {
    const configuredSites = stub.sites;
    stub.sites = [];
    try {
      await withRealSseServer(env, scratchDir, async ({ port }) => {
        const payload = await callGetSites(port);
        expect(payload.site).toBeUndefined();
        expect(payload.error).toMatch(/returned no site/);
      });
    } finally {
      stub.sites = configuredSites;
    }
  }, 30_000);
});
