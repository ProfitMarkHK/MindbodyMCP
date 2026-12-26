import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildStubEnv } from './support/mindbody-stub.js';

setDefaultTimeout(30_000);

const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
const START_LIMIT_MS = 15_000;
const SERVING_LINE = /listening on 127\.0\.0\.1:(\d+)|started \(STDIO\)/;

let scratchDir: string;

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'start-options-'));
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

async function freePorts(count: number): Promise<number[]> {
  const probes = Array.from({ length: count }, () => net.createServer());
  await Promise.all(probes.map((probe) => new Promise<void>((done, fail) => {
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', done);
  })));
  const ports = probes.map((probe) => (probe.address() as net.AddressInfo).port);
  await Promise.all(probes.map((probe) => new Promise((done) => probe.close(done))));
  return ports;
}

interface Start {
  outcome: number | 'serving';
  stderr: string;
  port?: number;
}

async function start(args: string[], extraEnv: Record<string, string> = {}): Promise<Start> {
  const proc = Bun.spawn([process.execPath, 'run', SERVER_ENTRY, ...args], {
    cwd: scratchDir,
    env: {
      ...buildStubEnv({ apiUrl: 'http://127.0.0.1:1/public/v6', scratchDir }),
      MCP_HOST: '127.0.0.1',
      MCP_ALLOW_UNAUTHENTICATED: 'true',
      ...extraEnv,
    },
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill(), START_LIMIT_MS);
  const decoder = new TextDecoder();
  let stderr = '';
  let serving: RegExpExecArray | null = null;
  try {
    for await (const chunk of proc.stderr) {
      stderr += decoder.decode(chunk, { stream: true });
      if (serving) continue;
      serving = SERVING_LINE.exec(stderr);
      if (serving) proc.kill();
    }
    const exitCode = await proc.exited;
    if (!serving) return { outcome: exitCode, stderr };
    return { outcome: 'serving', stderr, ...(serving[1] ? { port: Number(serving[1]) } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

describe('B115: a port the server cannot use refuses to start instead of becoming 3000', () => {
  it.concurrent.each([
    ['--port is not a number', ['--transport', 'sse', '--port', 'abc'], {}, '--port'],
    ['--port has trailing text', ['--transport', 'http', '--port', '8080x'], {}, '--port'],
    ['--port is zero', ['--transport', 'http', '--port', '0'], {}, '--port'],
    ['--port is above 65535', ['--transport', 'sse', '--port', '65536'], {}, '--port'],
    ['--port has no value', ['--transport', 'sse', '--port'], {}, '--port'],
    ['MCP_PORT is not a number', ['--transport', 'sse'], { MCP_PORT: 'abc' }, 'MCP_PORT'],
    ['PORT is not a number', ['--transport', 'http'], { PORT: 'abc', MCP_PORT: '4000' }, 'PORT'],
  ])('when %s', async (_label, args, env, source) => {
    const { outcome, stderr } = await start(args, env as Record<string, string>);
    expect(outcome).toBe(1);
    expect(stderr).toContain(`from ${source}; expected a whole number from 1 to 65535`);
  });

  it('listens on the port it was given, a flag before a variable and PORT before MCP_PORT for http only', async () => {
    const [first, second, third] = await freePorts(3);
    const both = { PORT: String(first), MCP_PORT: String(second) };
    const [http, sse, flag] = await Promise.all([
      start(['--transport', 'http'], both),
      start(['--transport', 'sse'], both),
      start(['--transport', 'sse', '--port', String(third)], { MCP_PORT: 'abc' }),
    ]);
    expect(http.port).toBe(first);
    expect(sse.port).toBe(second);
    expect(flag.port).toBe(third);
  });

  it('ignores a bad port variable for stdio, which opens no port', async () => {
    const { outcome, port } = await start(['--transport', 'stdio'], { MCP_PORT: 'abc' });
    expect(outcome).toBe('serving');
    expect(port).toBeUndefined();
  });
});

describe('an option written as --flag=value is refused, never ignored', () => {
  it.concurrent.each([
    ['--ssl-cert', ['--transport', 'sse', '--ssl-cert=cert.pem', '--ssl-key=key.pem']],
    ['--ssl-key', ['--transport', 'sse', '--ssl-key=key.pem']],
    ['--transport', ['--transport=sse']],
    ['--port', ['--transport', 'sse', '--port=8080']],
    ['--host', ['--transport', 'sse', '--host=127.0.0.1']],
    ['-p', ['--transport', 'sse', '-p=8080']],
    ['--read-only', ['--transport', 'sse', '--read-only=true']],
    ['--no-such-option', ['--no-such-option=placeholder-value']],
  ])('%s=', async (flag, args) => {
    const [port] = await freePorts(1);
    const { outcome, stderr } = await start(args, { MCP_PORT: String(port) });
    expect(outcome).toBe(1);
    expect(stderr).toContain(`Refusing to start: ${flag}= is not supported`);
    expect(stderr).not.toContain('placeholder-value');
  });

  it('accepts an equals sign inside a value that follows its flag', async () => {
    const { outcome, stderr } = await start(['--transport', 'sse', '--ssl-cert', 'a=b.pem', '--ssl-key', 'c=d.pem']);
    expect(outcome).toBe(1);
    expect(stderr).toContain('a=b.pem');
    expect(stderr).not.toContain('is not supported');
  });
});
