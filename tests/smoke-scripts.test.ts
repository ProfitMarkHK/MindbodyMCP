import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildStubEnv, MindbodyStub, STUB_CLASSES } from './support/mindbody-stub.js';

setDefaultTimeout(60_000);

const SCRIPT_LIMIT_MS = 20_000;
const TOOL_SMOKE_SCRIPT = resolve(__dirname, 'test-tool.ts');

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

async function runScript(script: string): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn([process.execPath, script], { cwd: scratchDir, env, stdout: 'pipe', stderr: 'pipe', timeout: SCRIPT_LIMIT_MS });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, output: Bun.stripANSI(stdout + stderr) };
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
