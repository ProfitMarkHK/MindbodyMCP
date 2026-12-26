import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LOCAL_CALLER } from '../src/api/authMode.js';
import {
  EncryptedFileTokenStore,
  LOCAL_KEY_FILE_NAME,
  LOCAL_STATE_DIR_NAME,
  LOCAL_TOKEN_DIR_NAME,
  resolveLocalTokenStoreSettings,
} from '../src/api/fileTokenStore.js';
import { runLocalSignIn, runLocalSignOut } from '../src/api/localSignIn.js';
import { SIGN_IN_STATE_TTL_MS } from '../src/api/oauthSignIn.js';
import { LOCAL_OAUTH_ENV, REMOTE_OAUTH_ENV } from './support/auth-setup.js';
import { buildStubEnv, MindbodyStub } from './support/mindbody-stub.js';
import { removeOnceReleased } from './support/remove-once-released.js';
import {
  CLIENT_ID,
  SITE,
  idTokenKeys,
  idpResponse,
  staffClaims,
  startIdentityProvider,
  strangerKeys,
  tokenAnswer,
  type IdTokenOptions,
  type StubIdentityProvider,
} from './support/stub-identity-provider.js';

setDefaultTimeout(30_000);

const REDIRECT_URI = 'https://127.0.0.1:8787/callback';
const CODE = 'stub-authorization-code-local';
const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
const WEB_CLIENT_AUTH = 'stub-web-secret';
const BUN_BINARY = process.execPath;

function localEnv(home: string): NodeJS.ProcessEnv {
  return {
    ...LOCAL_OAUTH_ENV,
    HOME: home,
    MINDBODY_SITE_ID: SITE,
    MINDBODY_OAUTH_CLIENT_ID: CLIENT_ID,
    MINDBODY_OAUTH_CLIENT_SECRET: WEB_CLIENT_AUTH,
    MINDBODY_OAUTH_REDIRECT_URI: REDIRECT_URI,
  };
}

interface PasteRun {
  code: number;
  output: string;
  authorize: URL | undefined;
  pastedValues: string[];
}

type Paste = (authorize: URL, idp: StubIdentityProvider) => Promise<{ address: string; values: string[] } | undefined>;

async function signInWith(
  env: NodeJS.ProcessEnv,
  idp: StubIdentityProvider,
  paste: Paste,
  now?: () => number
): Promise<PasteRun> {
  const lines: string[] = [];
  let authorize: URL | undefined;
  let pastedValues: string[] = [];
  const code = await runLocalSignIn({
    env,
    out: (line) => lines.push(line),
    readPastedAddress: async () => {
      const printed = lines.find((line) => line.startsWith(idp.url));
      authorize = printed ? new URL(printed) : undefined;
      if (!authorize) return undefined;
      const answer = await paste(authorize, idp);
      pastedValues = answer?.values ?? [];
      return answer?.address;
    },
    identityUrl: idp.url,
    idTokenKeys,
    ...(now ? { now } : {}),
  });
  return { code, output: lines.join('\n'), authorize, pastedValues };
}

function fragmentPaste(options: IdTokenOptions & { base?: string; edit?: (params: URLSearchParams) => void } = {}): Paste {
  return async (authorize, idp) => {
    const params = await idpResponse(idp, authorize, CODE, options);
    options.edit?.(params);
    const pastedOnly = [...params.entries()].filter(([name]) => name !== 'state').map(([, value]) => value);
    return { address: `${options.base ?? REDIRECT_URI}#${params}`, values: pastedOnly };
  };
}

function tokenFiles(home: string): string[] {
  const directory = join(home, LOCAL_STATE_DIR_NAME, LOCAL_TOKEN_DIR_NAME);
  return fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => name.endsWith('.token')) : [];
}

function localStore(env: NodeJS.ProcessEnv): EncryptedFileTokenStore {
  return new EncryptedFileTokenStore(resolveLocalTokenStoreSettings(env));
}

describe('local sign-in by pasting the redirected address', () => {
  let idp: StubIdentityProvider;
  let home: string;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    idp = await startIdentityProvider();
  });

  afterAll(async () => {
    await idp.stop();
  });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mindbody-local-signin-'));
    env = localEnv(home);
    idp.tokenRequests.length = 0;
    idp.respond(() => tokenAnswer(staffClaims()));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('stores one encrypted record for the local user after a valid paste, and never prints the pasted values', async () => {
    const run = await signInWith(env, idp, fragmentPaste());

    expect(run.code, run.output).toBe(0);
    expect(run.output).toContain('Mindbody sign-in complete');
    expect(run.authorize?.searchParams.get('response_type')).toBe('code id_token');
    expect(run.authorize?.searchParams.get('response_mode')).toBe('fragment');
    expect(run.authorize?.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(run.authorize?.searchParams.get('subscriberId')).toBe(SITE);
    expect(run.pastedValues.length).toBe(3);
    for (const value of run.pastedValues) expect(run.output).not.toContain(value);
    expect(idp.tokenRequests).toHaveLength(1);
    expect(idp.tokenRequests[0]).toMatchObject({ code: CODE, redirect_uri: REDIRECT_URI, client_id: CLIENT_ID });
    expect(tokenFiles(home)).toHaveLength(1);
    expect(localStore(env).get(LOCAL_CALLER)).toMatchObject({ subject: 'staff-sub-1', siteId: SITE, clientId: CLIENT_ID });
  });

  it('generates the store key once, in a file outside the store directory, when none is set', async () => {
    const keyFile = join(home, LOCAL_STATE_DIR_NAME, LOCAL_KEY_FILE_NAME);
    expect(fs.existsSync(keyFile)).toBe(false);
    expect((await signInWith(env, idp, fragmentPaste())).code).toBe(0);
    const key = fs.readFileSync(keyFile, 'utf8');
    expect(Buffer.from(key.trim(), 'base64')).toHaveLength(32);
    expect((await signInWith(env, idp, fragmentPaste())).code).toBe(0);
    expect(fs.readFileSync(keyFile, 'utf8')).toBe(key);
    expect(tokenFiles(home)).toHaveLength(1);
  });

  const refusals: Array<{ title: string; paste: Paste; expected: RegExp; exchanges: number; staff?: Record<string, unknown> }> = [
    {
      title: 'an address on another origin',
      paste: fragmentPaste({ base: 'https://localhost:8787/callback' }),
      expected: /not the registered redirect https:\/\/127\.0\.0\.1:8787\/callback/,
      exchanges: 0,
    },
    {
      title: 'an address on another path',
      paste: fragmentPaste({ base: 'https://127.0.0.1:8787/elsewhere' }),
      expected: /not the registered redirect/,
      exchanges: 0,
    },
    {
      title: 'a bare code that is not an address',
      paste: async () => ({ address: CODE, values: [CODE] }),
      expected: /not a web address/,
      exchanges: 0,
    },
    {
      title: 'an address without its fragment',
      paste: async () => ({ address: REDIRECT_URI, values: [] }),
      expected: /carries no sign-in result/,
      exchanges: 0,
    },
    {
      title: 'a missing id_token',
      paste: fragmentPaste({ edit: (params) => params.delete('id_token') }),
      expected: /missing check failed/,
      exchanges: 0,
    },
    {
      title: 'a wrong state',
      paste: fragmentPaste({ edit: (params) => params.set('state', 'not-the-state') }),
      expected: /invalid or expired\. Sign in again: run `bun run signin`/,
      exchanges: 0,
    },
    {
      title: 'a wrong nonce',
      paste: fragmentPaste({ claims: { nonce: 'another-nonce' } }),
      expected: /nonce check failed/,
      exchanges: 0,
    },
    {
      title: 'a bad c_hash',
      paste: fragmentPaste({ claims: { c_hash: 'not-the-hash' } }),
      expected: /code hash check failed/,
      exchanges: 0,
    },
    {
      title: 'an id_token signed by another key',
      paste: fragmentPaste({ key: strangerKeys.privateKey }),
      expected: /signature check failed/,
      exchanges: 0,
    },
    {
      title: 'a non-staff user type',
      paste: fragmentPaste(),
      staff: { UserType: 'Consumer' },
      expected: /user type check failed/,
      exchanges: 1,
    },
    {
      title: 'another SubscriberId',
      paste: fragmentPaste(),
      staff: { SubscriberId: '12345' },
      expected: /site check failed/,
      exchanges: 1,
    },
    {
      title: 'a provider error in the fragment',
      paste: async (authorize) => ({
        address: `${REDIRECT_URI}#error=access_denied&state=${authorize.searchParams.get('state')}`,
        values: [],
      }),
      expected: /did not complete the sign-in \(access_denied\)\. Sign in again/,
      exchanges: 0,
    },
  ];

  for (const refusal of refusals) {
    it(`stores nothing for ${refusal.title}`, async () => {
      if (refusal.staff) idp.respond(() => tokenAnswer(staffClaims(refusal.staff)));
      const run = await signInWith(env, idp, refusal.paste);

      expect(run.code).toBe(1);
      expect(run.output).toMatch(refusal.expected);
      expect(idp.tokenRequests).toHaveLength(refusal.exchanges);
      expect(tokenFiles(home)).toEqual([]);
      for (const value of run.pastedValues) expect(run.output).not.toContain(value);
    });
  }

  it('refuses an address pasted into a later sign-in, which never issued its state', async () => {
    let earlier = '';
    const first = await signInWith(env, idp, async (authorize, provider) => {
      const answer = await fragmentPaste()(authorize, provider);
      earlier = answer!.address;
      return answer;
    });
    expect(first.code).toBe(0);
    expect(localStore(env).delete(LOCAL_CALLER)).toBe(true);

    const second = await signInWith(env, idp, async () => ({ address: earlier, values: [] }));
    expect(second.code).toBe(1);
    expect(second.output).toMatch(/invalid or expired\. Sign in again/);
    expect(tokenFiles(home)).toEqual([]);
  });

  it('refuses a paste after the pending sign-in expired, asking to sign in again', async () => {
    let clock = Date.now();
    const run = await signInWith(
      env,
      idp,
      async (authorize, provider) => {
        const answer = await fragmentPaste()(authorize, provider);
        clock += SIGN_IN_STATE_TTL_MS + 1;
        return answer;
      },
      () => clock
    );
    expect(run.code).toBe(1);
    expect(run.output).toMatch(/invalid or expired\. Sign in again: run `bun run signin`/);
    expect(tokenFiles(home)).toEqual([]);
  });

  it('stores nothing when nothing is pasted', async () => {
    const run = await signInWith(env, idp, async () => undefined);
    expect(run.code).toBe(1);
    expect(run.output).toContain('Nothing was pasted');
    expect(idp.tokenRequests).toHaveLength(0);
  });

  it('refuses to run outside local + oauth, before printing a sign-in address', async () => {
    for (const setup of [{}, REMOTE_OAUTH_ENV]) {
      const run = await signInWith({ ...env, MINDBODY_DEPLOYMENT: '', MINDBODY_CREDENTIAL: '', ...setup }, idp, fragmentPaste());
      expect(run.code).toBe(2);
      expect(run.output).toContain('Local sign-in needs MINDBODY_DEPLOYMENT=local and MINDBODY_CREDENTIAL=oauth');
      expect(run.authorize).toBeUndefined();
    }
  });

  it('refuses a redirect that is not https', async () => {
    const run = await signInWith({ ...env, MINDBODY_OAUTH_REDIRECT_URI: 'http://127.0.0.1:8787/callback' }, idp, fragmentPaste());
    expect(run.code).toBe(2);
    expect(run.output).toContain('MINDBODY_OAUTH_REDIRECT_URI must be an https URL');
  });

  it('signs out by removing the local record, and says so when there is none', async () => {
    expect((await signInWith(env, idp, fragmentPaste())).code).toBe(0);
    const lines: string[] = [];
    expect(runLocalSignOut({ env, out: (line) => lines.push(line) })).toBe(0);
    expect(runLocalSignOut({ env, out: (line) => lines.push(line) })).toBe(0);
    expect(lines).toEqual(['Signed out: the stored Mindbody token was removed.', 'No Mindbody sign-in was stored.']);
    expect(localStore(env).get(LOCAL_CALLER)).toBeUndefined();
  });
});

function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolvePort(port));
    });
  });
}

function toolText(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as Array<{ type: string; text?: string }>).map((block) => block.text ?? '').join('');
}

function storeLocalToken(env: Record<string, string>, accessToken: string): void {
  localStore(env).set(LOCAL_CALLER, {
    accessToken,
    refreshToken: 'stub-refresh',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    subject: 'staff-sub-1',
    siteId: SITE,
    clientId: CLIENT_ID,
  });
}

describe('a local + oauth server', () => {
  let stub: MindbodyStub;
  let scratch: string;
  let env: Record<string, string>;

  beforeEach(async () => {
    stub = await MindbodyStub.start();
    scratch = mkdtempSync(join(tmpdir(), 'mindbody-local-oauth-'));
    env = {
      ...buildStubEnv({ apiUrl: stub.apiUrl, scratchDir: scratch }),
      ...(localEnv(scratch) as Record<string, string>),
    };
    delete env.MINDBODY_SOURCE_NAME;
    delete env.MINDBODY_SOURCE_PASSWORD;
  });

  afterEach(async () => {
    await stub.close();
    await removeOnceReleased(scratch);
  });

  async function exercise(client: Client): Promise<void> {
    const before = await client.callTool({ name: 'getLocations', arguments: {} });
    expect(before.isError).toBe(true);
    expect(toolText(before)).toContain('run `bun run signin` where this server is installed');
    expect(stub.requests).toEqual([]);

    storeLocalToken(env, 'local-staff-access');
    const after = await client.callTool({ name: 'getLocations', arguments: {} });
    expect(after.isError, toolText(after)).not.toBe(true);
    expect(stub.requests.length).toBeGreaterThan(0);
    for (const request of stub.requests) {
      expect(request.path.endsWith('/usertoken/issue')).toBe(false);
      expect(request.headers.authorization).toBe('Bearer local-staff-access');
    }
  }

  it('starts over stdio without source credentials, refuses tools before sign-in and then sends the stored token', async () => {
    const transport = new StdioClientTransport({ command: BUN_BINARY, args: ['run', SERVER_ENTRY], cwd: scratch, env, stderr: 'pipe' });
    const client = new Client({ name: 'local-oauth-stdio', version: '0.0.0' });
    await client.connect(transport);
    try {
      await exercise(client);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('starts over loopback http without source credentials or Cloudflare Access, serving the one local user', async () => {
    const port = await freePort();
    const proc = Bun.spawn(
      [BUN_BINARY, 'run', SERVER_ENTRY, '--transport', 'http', '--port', String(port)],
      { cwd: scratch, env: { ...env, MCP_ALLOW_UNAUTHENTICATED: 'true' }, stdout: 'pipe', stderr: 'pipe' }
    );
    try {
      const base = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const healthy = await fetch(`${base}/health`).then((res) => res.ok).catch(() => false);
        if (healthy) break;
        await Bun.sleep(100);
      }
      expect((await fetch(`${base}/oauth/start`)).status).toBe(404);
      const client = new Client({ name: 'local-oauth-http', version: '0.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
      try {
        await exercise(client);
      } finally {
        await client.close();
      }
    } finally {
      proc.kill();
      await proc.exited;
    }
  }, 60_000);
});
