import { describe, expect, it } from 'bun:test';
import axios, { AxiosError, type AxiosAdapter, type AxiosRequestConfig, type AxiosResponse } from 'axios';
import type { IMindbodyClient } from '../src/api/client.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HELP, parseArgs, runProbe } from '../scripts/mb-auth-check.ts';
import { buildStubEnv, MindbodyStub, STUB_FIXTURES, type StubResponse } from './support/mindbody-stub.ts';

type Reply = { status: number; data?: unknown } | { timeout: true } | { cutOffAfter: number };

function fakeMindbody(replies: Record<string, Reply>) {
  const calls: string[] = [];
  const adapter: AxiosAdapter = async (config) => {
    const key = `${(config.method ?? 'get').toUpperCase()} ${config.url ?? ''}`;
    calls.push(key);
    const reply = replies[key] ?? { status: 404, data: { Error: { Message: `no reply for ${key}` } } };
    if ('timeout' in reply) throw new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED', config);
    if ('cutOffAfter' in reply) {
      const partial = { data: undefined, status: reply.cutOffAfter, statusText: '', headers: {}, config } as AxiosResponse;
      throw new AxiosError('aborted', 'ERR_BAD_RESPONSE', config, {}, partial);
    }
    return { data: reply.data ?? {}, status: reply.status, statusText: '', headers: {}, config, request: {} } as AxiosResponse;
  };
  const http = axios.create({ baseURL: 'https://example.invalid/public/v6', adapter, validateStatus: () => true });
  return { http, calls };
}

function fakeServerClient(rows: Array<{ Id: number }>) {
  const searches: Array<{ url: string; params: unknown }> = [];
  const client: IMindbodyClient = {
    request: async () => {
      throw new Error('not used by the probe');
    },
    post: async () => {
      throw new Error('not used by the probe');
    },
    get: async <T>(url: string, config?: AxiosRequestConfig): Promise<T> => {
      searches.push({ url, params: config?.params });
      return { Clients: rows, PaginationResponse: { TotalResults: rows.length } } as T;
    },
  };
  return { client, searches };
}

const env = {
  MINDBODY_API_KEY: 'k-test',
  MINDBODY_SITE_ID: '-99',
  MINDBODY_SOURCE_NAME: 'source-user',
  MINDBODY_SOURCE_PASSWORD: 'pw-test',
};

const allGood: Record<string, Reply> = {
  'GET /site/activationcode': { status: 200, data: { ActivationCode: 'ac-test' } },
  'POST /usertoken/issue': { status: 200, data: { AccessToken: 'tk-test' } },
  'GET /client/clientcompleteinfo': { status: 200, data: { Client: { Id: 42, FirstName: 'Ada', LastName: 'Lovelace' } } },
};

describe('mb-auth-check probe', () => {
  it('passes every step, and prints no credential, token or client name', async () => {
    const { http, calls } = fakeMindbody(allGood);
    const { client, searches } = fakeServerClient([{ Id: 42 }]);
    const lines: string[] = [];
    const code = await runProbe({ env, clientId: '42', http, client, out: (line) => lines.push(line) });

    expect(code).toBe(0);
    expect(calls).toEqual(['GET /site/activationcode', 'POST /usertoken/issue', 'GET /client/clientcompleteinfo']);
    expect(searches).toHaveLength(1);
    expect(searches[0]?.url).toBe('/client/clients');
    const searchParams = searches[0]?.params as { SearchText?: string } | undefined;
    expect(searchParams?.SearchText, 'one name part: a full name returned zero rows on the sandbox (docs/beta-smoke.md)').toBe('Ada');
    expect(searchParams?.SearchText).not.toContain(' ');
    expect(lines.filter((line) => line.startsWith('ok'))).toHaveLength(5);
    const text = lines.join('\n');
    for (const secret of ['k-test', 'pw-test', 'tk-test', 'ac-test', 'Lovelace']) {
      expect(text).not.toContain(secret);
    }
  });

  it('searches by last name when the client has no first name', async () => {
    const { http } = fakeMindbody({
      ...allGood,
      'GET /client/clientcompleteinfo': {
        status: 200,
        data: { Client: { Id: 42, FirstName: '', LastName: 'Lovelace' } },
      },
    });
    const { client, searches } = fakeServerClient([{ Id: 42 }]);
    const lines: string[] = [];
    const code = await runProbe({ env, clientId: '42', http, client, out: (line) => lines.push(line) });

    expect(code).toBe(0);
    const searchParams = searches[0]?.params as { SearchText?: string } | undefined;
    expect(searchParams?.SearchText).toBe('Lovelace');
  });

  it('blames the API key, not the source user, when step 2 is refused', async () => {
    const { http } = fakeMindbody({
      ...allGood,
      'GET /site/activationcode': { status: 401, data: { Error: { Code: 'Unauthorized', Message: 'Invalid Api-Key' } } },
      'POST /usertoken/issue': { status: 401, data: { Error: { Message: 'Invalid Api-Key' } } },
    });
    const lines: string[] = [];
    const code = await runProbe({ env, clientId: '42', http, client: fakeServerClient([]).client, out: (line) => lines.push(line) });

    expect(code).toBe(1);
    expect(lines).toContain('FAIL  GET /site/activationcode -> 401 Unauthorized: Invalid Api-Key');
    expect(lines.join('\n')).not.toContain('MINDBODY_SOURCE_NAME or MINDBODY_SOURCE_PASSWORD');
  });

  it('names the source credentials when step 3 is refused and the API key is fine', async () => {
    const { http, calls } = fakeMindbody({
      ...allGood,
      'POST /usertoken/issue': { status: 401, data: { Error: { Message: 'Invalid username or password' } } },
    });
    const lines: string[] = [];
    const code = await runProbe({ env, clientId: '42', http, client: fakeServerClient([{ Id: 42 }]).client, out: (line) => lines.push(line) });

    expect(code).toBe(1);
    expect(lines).toContain('FAIL  POST /usertoken/issue -> 401 Invalid username or password');
    expect(lines.join('\n')).toContain('MINDBODY_SOURCE_NAME or MINDBODY_SOURCE_PASSWORD');
    expect(calls).not.toContain('GET /client/clientcompleteinfo');
  });

  it('sends a 403 with a valid key and site to the web sign-in, not to a credential edit', async () => {
    const { http, calls } = fakeMindbody({
      ...allGood,
      'POST /usertoken/issue': {
        status: 403,
        data: { Error: { Code: 'StaffMemberNotFound', Message: 'Staff user was not found for this site.' } },
      },
    });
    const lines: string[] = [];
    const code = await runProbe({
      env,
      clientId: '42',
      http,
      client: fakeServerClient([{ Id: 42 }]).client,
      out: (line) => lines.push(line),
    });
    const text = lines.join('\n');

    expect(code).toBe(1);
    expect(text).toContain('FAIL  POST /usertoken/issue -> 403 StaffMemberNotFound: Staff user was not found for this site.');
    expect(text).toContain('scripts/mb-web-login.ts');
    expect(text).toContain('bun run mb:web-login');
    expect(text).not.toContain('this is MINDBODY_SOURCE_NAME or MINDBODY_SOURCE_PASSWORD');
    expect(calls).not.toContain('GET /client/clientcompleteinfo');
  });

  const siteCheckGotNoVerdict: Array<[string, Reply]> = [
    ['a timeout', { timeout: true }],
    ['a rate limit', { status: 429 }],
    ['a server error', { status: 500 }],
    ['a reply cut off part-way', { cutOffAfter: 200 }],
    ['a reply that is not JSON', { status: 200, data: '<html>' }],
  ];
  for (const [name, reply] of siteCheckGotNoVerdict) {
    for (const [scope, replies] of [
      ['only the site check', { ...allGood, 'GET /site/activationcode': reply }],
      ['every request', { 'GET /site/activationcode': reply, 'POST /usertoken/issue': reply }],
    ] satisfies Array<[string, Record<string, Reply>]>) {
      it(`blames no credential when ${scope} gets ${name}`, async () => {
        const { http } = fakeMindbody(replies);
        const lines: string[] = [];
        const code = await runProbe({ env, clientId: '42', http, client: fakeServerClient([{ Id: 42 }]).client, out: (line) => lines.push(line) });
        const text = lines.join('\n');

        expect(code).toBe(1);
        expect(text).toContain('FAIL  GET /site/activationcode');
        expect(text).toContain('Verdict: inconclusive');
        expect(text).not.toContain('check MINDBODY_API_KEY');
        expect(text).not.toContain('auth is broken');
      });
    }
  }

  for (const status of [400, 401, 403]) {
    it(`still calls auth broken when the site check answers ${status}`, async () => {
      const { http } = fakeMindbody({ ...allGood, 'GET /site/activationcode': { status } });
      const lines: string[] = [];
      expect(await runProbe({ env, http, out: (line) => lines.push(line) })).toBe(1);
      expect(lines.join('\n')).toContain('check MINDBODY_API_KEY and MINDBODY_SITE_ID');
      expect(lines.join('\n')).toContain('Verdict: auth is broken');
    });
  }

  it('calls a client search that timed out inconclusive, not broken auth', async () => {
    const { http } = fakeMindbody(allGood);
    const { client } = fakeServerClient([]);
    client.get = async () => {
      throw new Error('Network Error: timeout of 30000ms exceeded');
    };
    const lines: string[] = [];
    expect(await runProbe({ env, clientId: '42', http, client, out: (line) => lines.push(line) })).toBe(1);
    expect(lines.join('\n')).toContain('Verdict: inconclusive');
    expect(lines.join('\n')).not.toContain('auth is broken');
  });

  const noAnswerAboutTheCredentials: Array<[string, Reply, string]> = [
    ['a timeout', { timeout: true }, 'no response timeout of 30000ms exceeded'],
    ['a rate limit', { status: 429 }, '429'],
    ['a server error', { status: 500 }, '500'],
    ['a reply cut off part-way', { cutOffAfter: 200 }, 'HTTP 200 reply could not be read: aborted'],
    ['a reply that is not JSON', { status: 200, data: '{"AccessTo' }, 'HTTP 200 reply could not be read: the body is not a JSON object'],
    ['a reply with no token', { status: 200, data: {} }, '200 with no AccessToken in the answer'],
  ];
  for (const [name, reply, shown] of noAnswerAboutTheCredentials) {
    it(`does not blame the source credentials when the token request gets ${name}`, async () => {
      const { http } = fakeMindbody({ ...allGood, 'POST /usertoken/issue': reply });
      const lines: string[] = [];
      const code = await runProbe({ env, clientId: '42', http, client: fakeServerClient([{ Id: 42 }]).client, out: (line) => lines.push(line) });
      const text = lines.join('\n');

      expect(code).toBe(1);
      expect(lines).toContain(`FAIL  POST /usertoken/issue -> ${shown}`);
      expect(text).toContain('Verdict: inconclusive');
      expect(text).not.toContain('this is MINDBODY_SOURCE_NAME or MINDBODY_SOURCE_PASSWORD');
      expect(text).not.toContain('auth is broken');
    });
  }

  for (const [name, reply] of [
    ['cut off', { cutOffAfter: 200 }],
    ['refused by a server error', { status: 503 }],
  ] satisfies Array<[string, Reply]>) {
    it(`calls a client record read that is ${name} inconclusive, not a missing client or broken auth`, async () => {
      const { http } = fakeMindbody({ ...allGood, 'GET /client/clientcompleteinfo': reply });
      const { client, searches } = fakeServerClient([{ Id: 42 }]);
      const lines: string[] = [];
      const code = await runProbe({ env, clientId: '42', http, client, out: (line) => lines.push(line) });
      const text = lines.join('\n');

      expect(code).toBe(1);
      expect(searches).toHaveLength(0);
      expect(text).toContain('Verdict: inconclusive');
      expect(text).not.toContain('is not on this site');
      expect(text).not.toContain('auth is broken');
    });
  }

  it('refuses a token that is accepted but does not unlock the client data', async () => {
    const { http } = fakeMindbody(allGood);
    const { client } = fakeServerClient([]);
    const lines: string[] = [];
    const code = await runProbe({ env, clientId: '42', http, client, out: (line) => lines.push(line) });

    expect(code).toBe(1);
    expect(lines.join('\n')).toContain('token accepted, client data not visible');
  });

  it('exits 2, not 1, when the client ID is not a client on this site', async () => {
    const { http } = fakeMindbody({
      ...allGood,
      'GET /client/clientcompleteinfo': { status: 400, data: { Error: { Code: 'ClientNotFound', Message: 'Client does not exist.' } } },
    });
    const { client, searches } = fakeServerClient([{ Id: 42 }]);
    const lines: string[] = [];
    const code = await runProbe({ env, clientId: '999', http, client, out: (line) => lines.push(line) });

    expect(code).toBe(2);
    expect(searches).toHaveLength(0);
    expect(lines.join('\n')).toContain('client 999 is not on this site');
    expect(lines.join('\n')).not.toContain('auth is broken');
  });

  it('exits 2 and says the client steps were not run when no --client-id is given', async () => {
    const { http, calls } = fakeMindbody(allGood);
    const lines: string[] = [];
    const code = await runProbe({ env, http, client: fakeServerClient([]).client, out: (line) => lines.push(line) });

    expect(code).toBe(2);
    expect(calls).not.toContain('GET /client/clientcompleteinfo');
    expect(lines.join('\n')).toContain('pass --client-id');
  });

  it('asks for a client that has a name, not for --client-id again, when the given client has none', async () => {
    const { http } = fakeMindbody({
      ...allGood,
      'GET /client/clientcompleteinfo': { status: 200, data: { Client: { Id: 42, FirstName: ' ', LastName: '' } } },
    });
    const { client, searches } = fakeServerClient([{ Id: 42 }]);
    const lines: string[] = [];
    const code = await runProbe({ env, clientId: '42', http, client, out: (line) => lines.push(line) });

    expect(code).toBe(2);
    expect(searches).toHaveLength(0);
    expect(lines.at(-1)).toBe(
      'Verdict: credentials 1 to 3 work; client 42 has no name to search by, so the token read was not run. Re-run with a client that has one.'
    );
  });

  it('fails before any request when a credential variable is missing', async () => {
    const { http, calls } = fakeMindbody(allGood);
    const lines: string[] = [];
    const partial = { ...env, MINDBODY_SOURCE_PASSWORD: undefined };
    const code = await runProbe({ env: partial, clientId: '42', http, client: fakeServerClient([]).client, out: (line) => lines.push(line) });

    expect(code).toBe(1);
    expect(calls).toEqual([]);
    expect(lines.join('\n')).toContain('MINDBODY_SOURCE_PASSWORD');
  });
});

describe('mb-auth-check client search, through the real server client against a stub', () => {
  const refusedServerClientToken: StubResponse = { status: 401, body: { Error: { Code: 'Unauthorized', Message: 'Invalid username or password' } } };
  const cases: Array<[string, StubResponse, string, StubResponse?]> = [
    ['a bare 500', { status: 500, rawBody: '' }, 'Verdict: inconclusive. Mindbody gave no usable answer'],
    ['a 500 with a Mindbody error body', { status: 500, body: { Error: { Code: 'ServerError', Message: 'try later' } } }, 'Verdict: inconclusive. The client search failed with the Mindbody error above'],
    ['a bare 403', { status: 403, rawBody: '' }, 'Verdict: auth is broken'],
    ["a 401 to the server client's own token request", { status: 200, body: { Clients: [] } }, 'Verdict: auth is broken', refusedServerClientToken],
  ];
  for (const [name, reply, verdict, secondTokenReply] of cases) {
    it.concurrent(`gives the right verdict for ${name}`, async () => {
      const scratchDir = mkdtempSync(join(tmpdir(), 'mb-auth-check-'));
      const stub = await MindbodyStub.start();
      try {
        stub.setFault('GET', '/public/v6/client/clientcompleteinfo', { status: 200, body: { Client: { Id: 42, FirstName: 'Ada' } } });
        stub.setFault('GET', '/public/v6/client/clients', reply);
        if (secondTokenReply) {
          const issued: StubResponse = { status: 200, body: { AccessToken: STUB_FIXTURES.accessToken, Expires: STUB_FIXTURES.accessTokenExpiry } };
          stub.setTokenResponder((attempt) => (attempt === 1 ? issued : secondTokenReply));
        }
        const proc = Bun.spawn([process.execPath, resolve(__dirname, '../scripts/mb-auth-check.ts'), '--client-id', '42'], {
          cwd: scratchDir,
          env: buildStubEnv({ apiUrl: stub.apiUrl, scratchDir }),
          stdout: 'pipe',
          stderr: 'pipe',
          timeout: 25_000,
        });
        const output = await new Response(proc.stdout).text();
        expect(output).toContain('ok    GET /site/activationcode -> 200');
        expect(output).toContain('ok    POST /usertoken/issue -> 200');
        expect(output).toContain('FAIL  GET /client/clients');
        if (secondTokenReply) expect(output).toContain('Mindbody user token request failed (401)');
        expect(output).toContain(verdict);
        expect(await proc.exited).toBe(1);
      } finally {
        await stub.close();
        rmSync(scratchDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    }, 30_000);
  }
});

describe('mb-auth-check help', () => {
  it('states both token issues of a full run: the direct one and the one the server client makes for the search', () => {
    expect(HELP).toContain('two token issues');
    expect(HELP).not.toContain('one token issue');
  });
});

describe('mb-auth-check arguments', () => {
  it('accepts --client-id with a space or an equals sign', () => {
    expect(parseArgs(['--client-id', '42'])).toEqual({ clientId: '42' });
    expect(parseArgs(['--client-id=42'])).toEqual({ clientId: '42' });
    expect(parseArgs([])).toEqual({ clientId: undefined });
  });

  it('refuses a non-numeric client ID and unknown arguments', () => {
    expect(parseArgs(['--client-id', 'abc'])).toHaveProperty('error');
    expect(parseArgs(['--client-id'])).toHaveProperty('error');
    expect(parseArgs(['--bogus'])).toHaveProperty('error');
  });
});
