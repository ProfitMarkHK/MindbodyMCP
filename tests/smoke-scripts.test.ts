import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { requireToolsForEveryClient } from './support/smoke-checks.js';
import { buildStubEnv, MindbodyStub, STUB_CLASSES, STUB_FIXTURES } from './support/mindbody-stub.js';

setDefaultTimeout(60_000);

const SCRIPT_LIMIT_MS = 20_000;
const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
const TOOL_SMOKE_SCRIPT = resolve(__dirname, 'test-tool.ts');
const SSE_SMOKE_SCRIPT = resolve(__dirname, 'test-sse-client.ts');

let stub: MindbodyStub;
let scratchDir: string;
let env: Record<string, string>;

beforeEach(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), 'smoke-scripts-'));
  stub = await MindbodyStub.start();
  env = buildStubEnv({ apiUrl: stub.apiUrl, scratchDir });
});

afterEach(async () => {
  await stub.close();
  rmSync(scratchDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function runScript(script: string, extraEnv: Record<string, string> = {}): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn([process.execPath, script], { cwd: scratchDir, env: { ...env, ...extraEnv }, stdout: 'pipe', stderr: 'pipe', timeout: SCRIPT_LIMIT_MS });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, output: Bun.stripANSI(stdout + stderr) };
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });
}

async function withSseServer<T>(run: (sseUrl: string) => Promise<T>): Promise<T> {
  const port = await freePort();
  const proc = Bun.spawn(
    [process.execPath, 'run', SERVER_ENTRY, '--transport', 'sse', '--host', '127.0.0.1', '--port', String(port)],
    { cwd: scratchDir, env, stdout: 'ignore', stderr: 'ignore' }
  );
  try {
    const health = `http://127.0.0.1:${port}/health`;
    const deadline = Date.now() + 20_000;
    while (!(await fetch(health).then((reply) => reply.ok, () => false))) {
      if (Date.now() > deadline || proc.exitCode !== null) throw new Error('the SSE server did not start');
      await Bun.sleep(25);
    }
    return await run(`http://127.0.0.1:${port}/sse`);
  } finally {
    proc.kill();
    await proc.exited;
  }
}

describe('test:tool', () => {
  it('exits 1 when the tool call fails', async () => {
    const { code, output } = await runScript(TOOL_SMOKE_SCRIPT);
    expect(output).toContain('Test failed: Teacher "Alexia Bauer" not found');
    expect(code).toBe(1);
  });

  it('marks a class taught by a substitute, and only that class', async () => {
    const teacher = { Id: 7, Name: 'Alexia Bauer', FirstName: 'Alexia', LastName: 'Bauer' };
    const classes = [true, false].map((Substitute, i) => ({ ...STUB_CLASSES[i], Staff: teacher, Substitute }));
    const onePage = (key: string, rows: unknown[]) => ({
      status: 200,
      body: { [key]: rows, PaginationResponse: { RequestedLimit: 200, RequestedOffset: 0, PageSize: rows.length, TotalResults: rows.length } },
    });
    stub.setFault('GET', '/public/v6/staff/staff', onePage('StaffMembers', [teacher]));
    stub.setFault('GET', '/public/v6/class/classes', onePage('Classes', classes));
    const { code, output } = await runScript(TOOL_SMOKE_SCRIPT);
    expect(output).toContain('Total Classes: 2');
    expect(output.match(/SUBSTITUTE/g)).toHaveLength(1);
    expect(code).toBe(0);
  });
});

describe('test:sse concurrent connections check', () => {
  it('fails when any client received no tools, and names that client', () => {
    expect(() => requireToolsForEveryClient([40, 40, 40])).not.toThrow();
    expect(() => requireToolsForEveryClient([40, 0, 0])).toThrow('No tools found for client 1, 2');
  });
});

describe('test:sse against a healthy server', () => {
  it('passes every check, including the getSites tool call', async () => {
    const { code, output } = await withSseServer((sseUrl) => runScript(SSE_SMOKE_SCRIPT, { SSE_URL: sseUrl }));
    expect(output).toContain('✓ PASS Call Tool (getSites)');
    expect(output).toContain(`Site ID: ${STUB_FIXTURES.site.Id}, Name: ${STUB_FIXTURES.site.Name}`);
    expect(output).toContain('Failed: 0');
    expect(code).toBe(0);
  });

  it('fails the tool check when getSites answers with an error instead of a site', async () => {
    stub.sites = [];
    const { code, output } = await withSseServer((sseUrl) => runScript(SSE_SMOKE_SCRIPT, { SSE_URL: sseUrl }));
    expect(output).toContain('✗ FAIL Call Tool (getSites)');
    expect(output).toContain('Failed: 1');
    expect(code).toBe(1);
  });
});
