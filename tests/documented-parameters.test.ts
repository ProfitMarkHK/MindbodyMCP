import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MindbodyStub, buildStubEnv } from './support/mindbody-stub.js';

setDefaultTimeout(30_000);

const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');

let scratchDir: string;
let stub: MindbodyStub;
let client: Client;
let transport: StdioClientTransport;

beforeAll(async () => {
  scratchDir = mkdtempSync(join(tmpdir(), 'mindbody-documented-parameters-'));
  stub = await MindbodyStub.start();
  transport = new StdioClientTransport({
    command: process.execPath,
    args: ['run', SERVER_ENTRY],
    cwd: scratchDir,
    env: buildStubEnv({ apiUrl: stub.apiUrl, scratchDir }),
    stderr: 'ignore',
  });
  client = new Client({ name: 'documented-parameters-test-client', version: '0.0.0' });
  await client.connect(transport);
});

afterAll(async () => {
  if (transport?.pid) process.kill(transport.pid, 'SIGTERM');
  await client?.close().catch(() => undefined);
  await stub?.close();
  if (scratchDir) rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('documented tool parameters', () => {
  it('B127: the docs list exactly the getActiveSessionTimes parameters the schema has', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((entry) => entry.name === 'getActiveSessionTimes');
    const accepted = Object.keys(tool!.inputSchema.properties ?? {}).sort();
    const parameterLines = (file: string, heading: string, line: RegExp) => {
      const text = readFileSync(resolve(__dirname, '../docs', file), 'utf-8').replaceAll('\r\n', '\n');
      const section = text.split(`\n${heading}\n`)[1].split('\n### ')[0];
      return section.split('\n').flatMap((row) => [...(line.exec(row)?.[1] ?? '').matchAll(/`(\w+)`/g)].map((match) => match[1])).sort();
    };
    expect(parameterLines('TOOLS.md', '### `getActiveSessionTimes`', /^- (.+?) \(optional\)/)).toEqual(accepted);
    expect(parameterLines('API.md', '### getActiveSessionTimes', /^\| (`\w+`) \|/)).toEqual(accepted);
  });
});
