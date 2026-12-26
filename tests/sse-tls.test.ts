import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildStubEnv } from './support/mindbody-stub.js';

setDefaultTimeout(30_000);

const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
const START_LIMIT_MS = 15_000;

let scratchDir: string;
let readable: string;
let missing: string;

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'sse-tls-'));
  readable = join(scratchDir, 'not-a-certificate.pem');
  missing = join(scratchDir, 'missing.pem');
  writeFileSync(readable, 'not a certificate');
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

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

async function startSse(args: string[], extraEnv: Record<string, string> = {}): Promise<{ outcome: number | 'listening'; stderr: string }> {
  const port = await freePort();
  const proc = Bun.spawn(
    [process.execPath, 'run', SERVER_ENTRY, '--transport', 'sse', '--host', '127.0.0.1', '--port', String(port), ...args],
    {
      cwd: scratchDir,
      env: { ...buildStubEnv({ apiUrl: 'http://127.0.0.1:1/public/v6', scratchDir }), ...extraEnv },
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'pipe',
    },
  );
  const timer = setTimeout(() => proc.kill(), START_LIMIT_MS);
  const decoder = new TextDecoder();
  let stderr = '';
  let listening = false;
  try {
    for await (const chunk of proc.stderr) {
      stderr += decoder.decode(chunk, { stream: true });
      if (!listening && stderr.includes('SSE endpoint: ')) {
        listening = true;
        proc.kill();
      }
    }
    const exitCode = await proc.exited;
    return { outcome: listening ? 'listening' : exitCode, stderr };
  } finally {
    clearTimeout(timer);
  }
}

describe('B122: an SSE server asked for TLS never serves plain HTTP', () => {
  it.each([
    ['the files do not exist', () => ['--ssl-cert', missing, '--ssl-key', missing], {}],
    ['the files hold no certificate', () => ['--ssl-cert', readable, '--ssl-key', readable], {}],
    ['only the certificate is given', () => ['--ssl-cert', readable], {}],
    ['only the key is given', () => ['--ssl-key', readable], {}],
    ['both flags are given with empty values', () => ['--ssl-cert', '', '--ssl-key', ''], {}],
    ['only MCP_SSL_CERT is set', () => [], { MCP_SSL_CERT: 'cert.pem' }],
    ['only MCP_SSL_KEY is set', () => [], { MCP_SSL_KEY: 'key.pem' }],
  ])('refuses to start when %s', async (_label, args, env) => {
    const { outcome, stderr } = await startSse(args(), env as Record<string, string>);
    expect(outcome).toBe(1);
    expect(stderr).toContain('Refusing to start the SSE transport without TLS');
    expect(stderr).not.toContain('listening on');
  });

  it.each([
    ['both variables are blank', [], { MCP_SSL_CERT: '  ', MCP_SSL_KEY: '  ' }, 'no certificate path was given'],
    ['both flags are blank', ['--ssl-cert', '  ', '--ssl-key', '  '], {}, 'no certificate path was given'],
    ['only the key is blank', ['--ssl-cert', 'cert.pem', '--ssl-key', '  '], {}, 'no private key path was given'],
  ])('refuses to start, naming the missing path, when %s', async (_label, args, env, reason) => {
    const { outcome, stderr } = await startSse(args, env as Record<string, string>);
    expect(outcome).toBe(1);
    expect(stderr).toContain(`Refusing to start the SSE transport without TLS: ${reason}`);
    expect(stderr).not.toContain('listening on');
  });

  it('serves plain HTTP, and says so, when no TLS setting is given or both variables are empty', async () => {
    for (const env of [{}, { MCP_SSL_CERT: '', MCP_SSL_KEY: '' }]) {
      const { outcome, stderr } = await startSse([], env);
      expect(outcome).toBe('listening');
      expect(stderr).toContain('SSE endpoint: http://');
    }
  });
});
