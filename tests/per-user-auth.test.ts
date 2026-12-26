import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from 'bun:test';
import axios from 'axios';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mindbodyAuth, MindbodyAuthError } from '../src/api/auth.js';
import { MindbodyApiClient } from '../src/api/client.js';
import {
  assertTransportAllowed,
  LOGIN_ENV,
  DEPLOYMENT_ENV,
  parseAuthSetup,
  REMOVED_AUTH_MODE_ENV,
  type AuthSetup,
  type TransportChoice,
} from '../src/api/authMode.js';
import { AUTH_SETUP_ENV, LOCAL_OAUTH_ENV, REMOTE_OAUTH_ENV, REMOTE_SERVER_ENV, useRemoteOAuth } from './support/auth-setup.js';
import { runWithCaller } from '../src/api/callerContext.js';
import { InMemoryTokenStore, type StoredMindbodyToken } from '../src/api/tokenStore.js';
import { getClientAccountBalancesTool } from '../src/tools/clientAccount.js';
import { buildStubEnv } from './support/mindbody-stub.js';

setDefaultTimeout(30_000);

const MANAGED_ENV = [
  ...AUTH_SETUP_ENV,
  'MINDBODY_API_KEY',
  'MINDBODY_SITE_ID',
  'MINDBODY_SOURCE_NAME',
  'MINDBODY_SOURCE_PASSWORD',
  'MCP_READ_ONLY',
  'MCP_ALLOW_UNAUTHENTICATED',
] as const;

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function storedToken(accessToken: string): StoredMindbodyToken {
  return {
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    subject: 'mindbody-user-1',
    siteId: '-99',
    clientId: 'mindbody-oauth-client-1',
  };
}

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
}

interface RecorderAnswer {
  status: number;
  body: unknown;
  delayMs?: number;
}

interface Recorder {
  url: string;
  requests: RecordedRequest[];
  maxInFlight: () => number;
  stop: () => Promise<void>;
}

async function startRecorder(responder?: (index: number) => RecorderAnswer): Promise<Recorder> {
  const requests: RecordedRequest[] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  const server = http.createServer(async (req, res) => {
    requests.push({
      method: req.method ?? '',
      path: (req.url ?? '').split('?')[0],
      authorization: req.headers.authorization,
    });
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    const answer: RecorderAnswer = responder?.(requests.length) ?? {
      status: 200,
      body: { Clients: [{ Id: '1', AccountBalance: 0 }], PaginationResponse: { TotalResults: 1 } },
    };
    if (answer.delayMs) await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
    inFlight -= 1;
    res.writeHead(answer.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    maxInFlight: () => peakInFlight,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const LOCAL_SHARED: AuthSetup = { deployment: 'local', credential: 'shared' };
const LOCAL_OAUTH: AuthSetup = { deployment: 'local', credential: 'oauth' };
const REMOTE_OAUTH: AuthSetup = { deployment: 'remote', credential: 'oauth' };

function transport(overrides: Partial<TransportChoice>): TransportChoice {
  return { transport: 'stdio', host: undefined, allowUnauthenticated: false, accessConfigured: false, ...overrides };
}

describe('deployment and credential settings', () => {
  it('defaults to local + shared and parses each allowed combination', () => {
    expect(parseAuthSetup({})).toEqual(LOCAL_SHARED);
    expect(parseAuthSetup({ [DEPLOYMENT_ENV]: ' ', [LOGIN_ENV]: '' })).toEqual(LOCAL_SHARED);
    expect(parseAuthSetup({ [DEPLOYMENT_ENV]: 'local', [LOGIN_ENV]: 'shared' })).toEqual(LOCAL_SHARED);
    expect(parseAuthSetup({ [LOGIN_ENV]: ' OAuth ' })).toEqual(LOCAL_OAUTH);
    expect(parseAuthSetup({ [DEPLOYMENT_ENV]: 'Remote', [LOGIN_ENV]: 'oauth' })).toEqual(REMOTE_OAUTH);
  });

  it('refuses remote + shared, naming the allowed combinations', () => {
    for (const env of [{ [DEPLOYMENT_ENV]: 'remote' }, { [DEPLOYMENT_ENV]: 'remote', [LOGIN_ENV]: 'shared' }]) {
      expect(() => parseAuthSetup(env)).toThrow(
        /MINDBODY_DEPLOYMENT=remote needs MINDBODY_CREDENTIAL=oauth.*local \+ shared, local \+ oauth, or remote \+ oauth/
      );
    }
  });

  it('refuses unknown values, naming the setting', () => {
    expect(() => parseAuthSetup({ [DEPLOYMENT_ENV]: 'cloud' })).toThrow(/MINDBODY_DEPLOYMENT must be local or remote; got "cloud"/);
    expect(() => parseAuthSetup({ [LOGIN_ENV]: 'per-user' })).toThrow(
      /MINDBODY_CREDENTIAL must be shared or oauth; got "per-user"/
    );
  });

  it('refuses the removed MINDBODY_AUTH_MODE whatever its value, naming the new settings', () => {
    for (const value of ['shared', 'per-user', 'anything']) {
      expect(() => parseAuthSetup({ [REMOVED_AUTH_MODE_ENV]: value, ...REMOTE_OAUTH_ENV })).toThrow(
        /MINDBODY_AUTH_MODE was removed.*MINDBODY_DEPLOYMENT=local\|remote.*MINDBODY_CREDENTIAL=shared\|oauth/
      );
    }
  });
});

describe('transport rules for each deployment and credential', () => {
  it('serves remote + oauth over http behind Cloudflare Access only', () => {
    expect(() => assertTransportAllowed(REMOTE_OAUTH, transport({ transport: 'http', accessConfigured: true }))).not.toThrow();
    expect(() =>
      assertTransportAllowed(REMOTE_OAUTH, transport({ transport: 'http', host: '0.0.0.0', accessConfigured: true }))
    ).not.toThrow();
    for (const kind of ['stdio', 'sse']) {
      expect(() => assertTransportAllowed(REMOTE_OAUTH, transport({ transport: kind, accessConfigured: true }))).toThrow(
        /MINDBODY_DEPLOYMENT=remote requires the http transport/
      );
    }
    expect(() =>
      assertTransportAllowed(REMOTE_OAUTH, transport({ transport: 'http', allowUnauthenticated: true, accessConfigured: true }))
    ).toThrow(/MINDBODY_DEPLOYMENT=remote cannot be combined with MCP_ALLOW_UNAUTHENTICATED/);
    expect(() => assertTransportAllowed(REMOTE_OAUTH, transport({ transport: 'http' }))).toThrow(
      /MINDBODY_DEPLOYMENT=remote requires Cloudflare Access/
    );
  });

  it('serves local + shared over stdio, sse and loopback http, as before', () => {
    expect(() => assertTransportAllowed(LOCAL_SHARED, transport({}))).not.toThrow();
    expect(() => assertTransportAllowed(LOCAL_SHARED, transport({ transport: 'sse', host: '0.0.0.0' }))).not.toThrow();
    expect(() =>
      assertTransportAllowed(LOCAL_SHARED, transport({ transport: 'http', allowUnauthenticated: true }))
    ).not.toThrow();
    expect(() =>
      assertTransportAllowed(LOCAL_SHARED, transport({ transport: 'http', host: '127.0.0.1', accessConfigured: true }))
    ).not.toThrow();
  });

  it('refuses local http on a non-loopback host, pointing to remote + oauth', () => {
    for (const setup of [LOCAL_SHARED, LOCAL_OAUTH]) {
      for (const choice of [
        transport({ transport: 'http', accessConfigured: true }),
        transport({ transport: 'http', host: '0.0.0.0', allowUnauthenticated: true }),
      ]) {
        expect(() => assertTransportAllowed(setup, choice)).toThrow(
          /MINDBODY_DEPLOYMENT=local serves http on a loopback host only.*MINDBODY_DEPLOYMENT=remote with MINDBODY_CREDENTIAL=oauth/
        );
      }
    }
  });

  it('serves local + oauth over stdio and unauthenticated loopback http, never sse', () => {
    expect(() => assertTransportAllowed(LOCAL_OAUTH, transport({}))).not.toThrow();
    expect(() => assertTransportAllowed(LOCAL_OAUTH, transport({ transport: 'http', allowUnauthenticated: true }))).not.toThrow();
    expect(() => assertTransportAllowed(LOCAL_OAUTH, transport({ transport: 'sse', host: '127.0.0.1' }))).toThrow(
      /MINDBODY_CREDENTIAL=oauth is not supported over sse/
    );
    expect(() =>
      assertTransportAllowed(LOCAL_OAUTH, transport({ transport: 'http', host: '127.0.0.1', accessConfigured: true }))
    ).toThrow(/MINDBODY_CREDENTIAL=oauth serves http with MCP_ALLOW_UNAUTHENTICATED=true only/);
  });
});

describe('per-user auth at the auth layer', () => {
  const store = new InMemoryTokenStore();
  let envSnapshot: Record<string, string | undefined>;

  beforeEach(() => {
    envSnapshot = snapshotEnv();
    useRemoteOAuth();
    process.env['MINDBODY_API_KEY'] = 'stub-api-key';
    process.env.MINDBODY_SITE_ID = '-99';
    process.env.MINDBODY_SOURCE_NAME = 'stub-source';
    process.env['MINDBODY_SOURCE_PASSWORD'] = 'stub-source-password';
    store.clear();
    mindbodyAuth.resetTokenState();
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    mindbodyAuth.resetTokenState();
  });

  it('refuses with the sign-in URL when the caller has no stored token, without issuing one', async () => {
    const post = spyOn(axios, 'post').mockImplementation(async () => {
      throw new Error('per-user mode must not call /usertoken/issue');
    });
    try {
      const error = await runWithCaller({ caller: 'alice@example.com', tokens: store }, () =>
        mindbodyAuth.getAuthHeaders()
      ).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(MindbodyAuthError);
      expect((error as Error).message).toContain('/oauth/start');
      expect(post).not.toHaveBeenCalled();
    } finally {
      post.mockRestore();
    }
  });

  it('refuses a caller with no request context rather than falling back to the source login', async () => {
    const post = spyOn(axios, 'post').mockImplementation(async () => {
      throw new Error('per-user mode must not call /usertoken/issue');
    });
    try {
      const error = await mindbodyAuth.getAuthHeaders().catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(MindbodyAuthError);
      expect((error as Error).message).toContain('/oauth/start');
      expect(post).not.toHaveBeenCalled();
    } finally {
      post.mockRestore();
    }
  });

  it('attaches the stored caller token and nothing else', async () => {
    store.set('alice@example.com', storedToken('alice-token'));

    const headers = await runWithCaller({ caller: 'alice@example.com', tokens: store }, () =>
      mindbodyAuth.getAuthHeaders()
    );

    expect(headers.Authorization).toBe('Bearer alice-token');
    expect(Object.keys(headers).sort()).toEqual(['Api-Key', 'Authorization', 'Content-Type', 'SiteId']);
  });

  it('gives two callers their own headers without leaking across the async context', async () => {
    store.set('alice@example.com', storedToken('alice-token'));
    store.set('bob@example.com', storedToken('bob-token'));

    const [alice, bob] = await Promise.all([
      runWithCaller({ caller: 'alice@example.com', tokens: store }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return mindbodyAuth.getAuthHeaders();
      }),
      runWithCaller({ caller: 'bob@example.com', tokens: store }, async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return mindbodyAuth.getAuthHeaders();
      }),
    ]);

    expect(alice.Authorization).toBe('Bearer alice-token');
    expect(bob.Authorization).toBe('Bearer bob-token');
  });
});

describe('per-user credentials on outbound tool calls', () => {
  const store = new InMemoryTokenStore();
  let envSnapshot: Record<string, string | undefined>;

  beforeEach(() => {
    envSnapshot = snapshotEnv();
    useRemoteOAuth();
    process.env['MINDBODY_API_KEY'] = 'stub-api-key';
    process.env.MINDBODY_SITE_ID = '-99';
    store.clear();
    mindbodyAuth.resetTokenState();
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    mindbodyAuth.resetTokenState();
  });

  it('sends exactly the stored token as the bearer on the outbound request', async () => {
    const recorder = await startRecorder();
    try {
      store.set('alice@example.com', storedToken('alice-token'));
      const client = new MindbodyApiClient({ apiUrl: recorder.url, readOnly: false });

      await runWithCaller({ caller: 'alice@example.com', tokens: store }, () =>
        getClientAccountBalancesTool('1', client)
      );

      expect(recorder.requests).toHaveLength(1);
      expect(recorder.requests[0].authorization).toBe('Bearer alice-token');
    } finally {
      await recorder.stop();
    }
  });

  it('keeps two concurrent callers on their own tokens', async () => {
    const recorder = await startRecorder(() => ({
      status: 200,
      body: { Clients: [{ Id: '1', AccountBalance: 0 }], PaginationResponse: { TotalResults: 1 } },
      delayMs: 100,
    }));
    try {
      store.set('alice@example.com', storedToken('alice-token'));
      store.set('bob@example.com', storedToken('bob-token'));
      const aliceClient = new MindbodyApiClient({ apiUrl: recorder.url, readOnly: false });
      const bobClient = new MindbodyApiClient({ apiUrl: recorder.url, readOnly: false });

      await Promise.all([
        runWithCaller({ caller: 'alice@example.com', tokens: store }, () =>
          getClientAccountBalancesTool('1', aliceClient)
        ),
        runWithCaller({ caller: 'bob@example.com', tokens: store }, () =>
          getClientAccountBalancesTool('2', bobClient)
        ),
      ]);

      expect(recorder.maxInFlight()).toBe(2);
      expect(recorder.requests.map((request) => request.authorization).sort()).toEqual([
        'Bearer alice-token',
        'Bearer bob-token',
      ]);
    } finally {
      await recorder.stop();
    }
  });

  it('never calls /usertoken/issue across a tool call, a 401 and a retry, even with source credentials set', async () => {
    process.env.MINDBODY_SOURCE_NAME = 'stub-source';
    process.env['MINDBODY_SOURCE_PASSWORD'] = 'stub-source-password';
    const post = spyOn(axios, 'post').mockImplementation(async () => {
      throw new Error('per-user mode must not call /usertoken/issue');
    });
    const recorder = await startRecorder((index) =>
      index === 1
        ? { status: 401, body: {} }
        : { status: 200, body: { Clients: [{ Id: '1', AccountBalance: 0 }], PaginationResponse: { TotalResults: 1 } } }
    );
    try {
      store.set('alice@example.com', storedToken('alice-token'));
      const client = new MindbodyApiClient({ apiUrl: recorder.url, readOnly: false, retryDelayMs: 1 });

      await runWithCaller({ caller: 'alice@example.com', tokens: store }, () =>
        getClientAccountBalancesTool('1', client)
      );

      expect(post).toHaveBeenCalledTimes(0);
      expect(recorder.requests).toHaveLength(2);
      expect(recorder.requests.map((request) => request.authorization)).toEqual([
        'Bearer alice-token',
        'Bearer alice-token',
      ]);
    } finally {
      post.mockRestore();
      await recorder.stop();
    }
  });
});

describe('startup refuses invalid auth mode combinations', () => {
  const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
  const BUN_BINARY = process.execPath;
  let scratchDir: string;

  beforeAll(() => {
    scratchDir = mkdtempSync(join(tmpdir(), 'mindbody-auth-mode-'));
  });

  afterAll(() => {
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  });

  const cases: Array<{ title: string; args?: string[]; env: Record<string, string>; omit?: string[]; expected: string }> = [
    {
      title: 'an unknown deployment',
      env: { [DEPLOYMENT_ENV]: 'cloud' },
      expected: 'MINDBODY_DEPLOYMENT must be local or remote',
    },
    {
      title: 'an unknown credential',
      env: { [LOGIN_ENV]: 'per-user' },
      expected: 'MINDBODY_CREDENTIAL must be shared or oauth',
    },
    {
      title: 'the removed MINDBODY_AUTH_MODE',
      env: { [REMOVED_AUTH_MODE_ENV]: 'shared' },
      expected: 'MINDBODY_AUTH_MODE was removed',
    },
    {
      title: 'remote + shared',
      args: ['--transport', 'http'],
      env: { ...REMOTE_SERVER_ENV, [LOGIN_ENV]: 'shared' },
      expected: 'MINDBODY_DEPLOYMENT=remote needs MINDBODY_CREDENTIAL=oauth',
    },
    {
      title: 'remote over stdio',
      env: { ...REMOTE_SERVER_ENV },
      expected: 'MINDBODY_DEPLOYMENT=remote requires the http transport',
    },
    {
      title: 'remote over sse',
      args: ['--transport', 'sse'],
      env: { ...REMOTE_SERVER_ENV },
      expected: 'MINDBODY_DEPLOYMENT=remote requires the http transport',
    },
    {
      title: 'remote with MCP_ALLOW_UNAUTHENTICATED',
      args: ['--transport', 'http'],
      env: { ...REMOTE_OAUTH_ENV, MCP_ALLOW_UNAUTHENTICATED: 'true' },
      expected: 'MINDBODY_DEPLOYMENT=remote cannot be combined with MCP_ALLOW_UNAUTHENTICATED',
    },
    {
      title: 'remote without Cloudflare Access, and without source credentials (they are shared only)',
      args: ['--transport', 'http'],
      env: { ...REMOTE_OAUTH_ENV },
      omit: ['MINDBODY_SOURCE_NAME', 'MINDBODY_SOURCE_PASSWORD'],
      expected: 'MINDBODY_DEPLOYMENT=remote requires Cloudflare Access',
    },
    {
      title: 'local http on a public host',
      args: ['--transport', 'http', '--host', '0.0.0.0'],
      env: { CF_ACCESS_TEAM_DOMAIN: 'stub-team.cloudflareaccess.com', CF_ACCESS_AUD: 'stub-access-aud' },
      expected: 'MINDBODY_DEPLOYMENT=local serves http on a loopback host only',
    },
    {
      title: 'local + oauth over sse',
      args: ['--transport', 'sse', '--host', '127.0.0.1'],
      env: { ...LOCAL_OAUTH_ENV },
      expected: 'MINDBODY_CREDENTIAL=oauth is not supported over sse',
    },
  ];

  for (const testCase of cases) {
    it(`exits non-zero and names the setting for ${testCase.title}`, async () => {
      const env: Record<string, string> = {
        ...buildStubEnv({ apiUrl: 'http://127.0.0.1:1', scratchDir }),
        ...testCase.env,
      };
      for (const key of testCase.omit ?? []) delete env[key];

      const proc = Bun.spawn([BUN_BINARY, 'run', SERVER_ENTRY, ...(testCase.args ?? [])], {
        cwd: scratchDir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const [exitCode, stderr, stdout] = await Promise.all([
        proc.exited,
        new Response(proc.stderr).text(),
        new Response(proc.stdout).text(),
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).not.toContain('Missing required environment variable');
      expect(stderr).toContain(testCase.expected);
      expect(stdout).toBe('');
    }, 30_000);
  }
});

describe('per-user dispatch refuses every tool before any outbound request', () => {
  const HARNESS_ENTRY = resolve(__dirname, './support/per-user-harness.ts');
  const SENTINEL = 'PER_USER_HARNESS_RESULT';
  const BUN_BINARY = process.execPath;

  it('returns the sign-in error from every advertised tool and sends nothing', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'mindbody-per-user-'));
    const outbound: string[] = [];
    const api = http.createServer((req, res) => {
      outbound.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const port = (api.address() as AddressInfo).port;
    try {
      const env: Record<string, string> = {
        ...buildStubEnv({ apiUrl: `http://127.0.0.1:${port}`, scratchDir }),
        ...REMOTE_OAUTH_ENV,
      };

      const proc = Bun.spawn([BUN_BINARY, 'run', HARNESS_ENTRY], {
        cwd: scratchDir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);

      expect(exitCode, stderr).toBe(0);
      const line = stdout.split('\n').find((entry) => entry.startsWith(`${SENTINEL} `));
      expect(line, stdout).toBeDefined();
      const report = JSON.parse(line!.slice(SENTINEL.length + 1)) as {
        toolCount: number;
        refusals: Array<{ name: string; isError: boolean; text: string }>;
        tokenIssueCalls: number;
      };

      expect(report.toolCount).toBeGreaterThan(0);
      expect(report.refusals).toHaveLength(report.toolCount);
      for (const refusal of report.refusals) {
        expect(refusal.isError, refusal.name).toBe(true);
        expect(refusal.text, refusal.name).toContain('/oauth/start');
      }
      expect(report.tokenIssueCalls).toBe(0);
      expect(outbound).toEqual([]);
    } finally {
      api.closeAllConnections();
      await new Promise<void>((resolve) => api.close(() => resolve()));
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }, 60_000);
});
