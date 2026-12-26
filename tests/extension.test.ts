import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { stageExtension } from '../scripts/build-extension.js';
import { COMPLETE_SIGN_IN_TOOL, LOCAL_CALLER, SIGN_OUT_TOOL, START_SIGN_IN_TOOL } from '../src/api/authMode.js';
import { EncryptedFileTokenStore, resolveLocalTokenStoreSettings } from '../src/api/fileTokenStore.js';
import { WRITE_TOOL_NAMES } from '../src/readOnly.js';
import { SIGN_IN_PROMPT } from '../src/tools/localSignIn.js';
import { MindbodyStub, STUB_FIXTURES } from './support/mindbody-stub.js';

setDefaultTimeout(30_000);

const NODE_BINARY = Bun.which('node');
const SIGN_IN_TOOLS = [COMPLETE_SIGN_IN_TOOL, SIGN_OUT_TOOL, START_SIGN_IN_TOOL];

function toolText(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as Array<{ text?: string }>).map((block) => block.text ?? '').join('');
}

describe('the Claude Desktop extension bundle under Node', () => {
  let scratch: string;
  let entry: string;
  let stub: MindbodyStub;
  let home: string;
  let openedUrl: string;

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'mindbody-extension-'));
    ({ entry } = await stageExtension(join(scratch, 'staged')));
    stub = await MindbodyStub.start();
  }, 60_000);

  afterAll(async () => {
    await stub?.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  beforeEach(() => {
    home = mkdtempSync(join(scratch, 'home-'));
    openedUrl = join(home, 'opened-url');
    const openers = join(home, 'bin');
    mkdirSync(openers);
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(openers, name), `#!/bin/sh\nprintf %s "$1" > '${openedUrl}.part' && mv '${openedUrl}.part' '${openedUrl}'\n`, { mode: 0o755 });
    }
    stub.requests.length = 0;
  });

  function env(extra: Record<string, string> = {}): Record<string, string> {
    return {
      HOME: home,
      PATH: `${join(home, 'bin')}${delimiter}${process.env.PATH ?? ''}`,
      MINDBODY_API_URL: stub.apiUrl,
      MINDBODY_API_KEY: STUB_FIXTURES.apiKey,
      MINDBODY_SITE_ID: '-99',
      MINDBODY_OAUTH_CLIENT_ID: 'stub-web-client',
      MINDBODY_OAUTH_CLIENT_SECRET: 'pw-test',
      ...extra,
    };
  }

  async function withClient(script: string, extraEnv: Record<string, string>, work: (client: Client) => Promise<void>): Promise<void> {
    expect(NODE_BINARY, 'node must be on PATH').toBeTruthy();
    const client = new Client({ name: 'extension-test', version: '0.0.0' });
    await client.connect(new StdioClientTransport({ command: NODE_BINARY!, args: [script], cwd: home, env: env(extraEnv), stderr: 'pipe' }));
    try {
      await work(client);
    } finally {
      await client.close();
    }
  }

  it('lists the sign-in tools and no write tool, even when the environment asks for writes and the shared login', async () => {
    const hostile = { MCP_READ_ONLY: 'false', MINDBODY_CREDENTIAL: 'shared', MCP_TRANSPORT: 'http' };
    await withClient(entry, hostile, async (client) => {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining([...SIGN_IN_TOOLS, 'getClients']));
      expect(names.filter((name) => WRITE_TOOL_NAMES.has(name))).toEqual([]);
    });
  }, 30_000);

  it('B116: reports the version stamped into its manifest', async () => {
    const { version } = JSON.parse(readFileSync(join(scratch, 'staged', 'manifest.json'), 'utf8')) as { version: string };
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    await withClient(entry, {}, async (client) => {
      expect(client.getServerVersion()?.version).toBe(version);
    });
  }, 30_000);

  it('offers a sign-in prompt that names the sign-in tool, and refuses any other prompt', async () => {
    await withClient(entry, {}, async (client) => {
      expect((await client.listPrompts()).prompts).toEqual([SIGN_IN_PROMPT]);
      const { messages } = await client.getPrompt({ name: SIGN_IN_PROMPT.name });
      expect(JSON.stringify(messages)).toContain(START_SIGN_IN_TOOL);
      const refusal = await client.getPrompt({ name: 'other' }).then(() => 'answered', (error: Error) => error.message);
      expect(refusal).toContain('Unknown prompt: other');
    });
  }, 30_000);

  it.skipIf(process.platform === 'win32')('opens the sign-in link it returns in the default browser', async () => {
    await withClient(entry, {}, async (client) => {
      const started = toolText(await client.callTool({ name: START_SIGN_IN_TOOL, arguments: {} }));
      expect(started).toContain('https://signin.mindbodyonline.com/connect/authorize?');
      expect(started).toContain('response_mode=fragment');
      expect(started).not.toContain('pw-test');
      for (let tries = 0; tries < 100 && !existsSync(openedUrl); tries += 1) await Bun.sleep(50);
      expect(started.split('\n')).toContain(readFileSync(openedUrl, 'utf8'));
    });
  }, 30_000);

  it('refuses data before sign-in, then sends a token stored while it runs, with no restart', async () => {
    await withClient(entry, {}, async (client) => {
      const before = await client.callTool({ name: 'getLocations', arguments: {} });
      expect(before.isError).toBe(true);
      expect(toolText(before)).toContain(START_SIGN_IN_TOOL);
      expect(stub.requests).toEqual([]);

      new EncryptedFileTokenStore(resolveLocalTokenStoreSettings(env())).set(LOCAL_CALLER, {
        accessToken: 'extension-staff-access',
        refreshToken: 'stub-refresh',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        subject: 'staff-sub-1',
        siteId: '-99',
        clientId: 'stub-web-client',
      });
      const after = await client.callTool({ name: 'getLocations', arguments: {} });
      expect(after.isError, toolText(after)).not.toBe(true);
      expect(stub.requests.at(-1)?.headers.authorization).toBe('Bearer extension-staff-access');

      expect(toolText(await client.callTool({ name: SIGN_OUT_TOOL, arguments: {} }))).toContain('Signed out');
      expect((await client.callTool({ name: 'getLocations', arguments: {} })).isError).toBe(true);
    });
  }, 30_000);

  it('starts when a host script imports it instead of running it as the main script', async () => {
    const host = join(home, 'host.mjs');
    writeFileSync(host, `await import(${JSON.stringify(pathToFileURL(entry).href)});\n`);
    await withClient(host, {}, async (client) => {
      expect((await client.listTools()).tools.length).toBeGreaterThan(SIGN_IN_TOOLS.length);
    });
  }, 30_000);

  it('asks for exactly the four settings the server needs, masking the API key and client secret', () => {
    const manifest = JSON.parse(readFileSync(join(scratch, 'staged', 'manifest.json'), 'utf8'));
    expect(Object.keys(manifest.server.mcp_config.env).sort()).toEqual([
      'MINDBODY_API_KEY',
      'MINDBODY_OAUTH_CLIENT_ID',
      'MINDBODY_OAUTH_CLIENT_SECRET',
      'MINDBODY_SITE_ID',
    ]);
    const fields = manifest.user_config as Record<string, { required?: boolean; sensitive?: boolean }>;
    expect(Object.values(fields).every((field) => field.required)).toBe(true);
    expect(Object.keys(fields).filter((name) => fields[name].sensitive).sort()).toEqual(['api_key', 'client_secret']);
    expect(manifest.version).toBe(JSON.parse(readFileSync('package.json', 'utf8')).version);
  });
});
