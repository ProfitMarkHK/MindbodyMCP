import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { join } from 'node:path';
import { loadConfig, runDiscovery, runKeyOnlyComparison, runProbe, type Http } from '../scripts/oauth-probe.ts';
import {
  compareShapes,
  formatComparisonRow,
  KEY_ONLY_PAGE_LIMIT,
  KEY_ONLY_PLANS,
  orderPaths,
  readServerSources,
  requestQuery,
  responseShape,
  serverGetPaths,
  summariseDiscovery,
} from '../scripts/oauth-probe-checks.ts';

const CFG = loadConfig({ MINDBODY_API_KEY: 'key-abc' }, { clientId: false, apiKey: true });
const USER_BEARER = 'user-bearer-abcdefghijklmnop';
const CLIENT_ID = '100009444';
const SOURCE_LOGIN_WORD = 'source-login-word';
const PERSON = 'Pat Example';

let output: string[] = [];
const spies: { mockRestore(): void }[] = [];

function capture() {
  output = [];
  for (const method of ['log', 'error'] as const) {
    spies.push(spyOn(console, method).mockImplementation((...parts: unknown[]) => {
      output.push(parts.map(String).join(' '));
    }));
  }
}

afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
});

interface Sent {
  url: URL;
  headers: Record<string, string>;
}

function apiStub(answer: (path: string, withToken: boolean) => { status: number; body: unknown }) {
  const sent: Sent[] = [];
  const http: Http = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const parsed = new URL(url);
    sent.push({ url: parsed, headers });
    const reply = answer(parsed.pathname.replace('/public/v6', ''), 'Authorization' in headers);
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  };
  return { http, sent };
}

describe('oauth-probe key-only path list', () => {
  it('lists the GET paths the server names in src/, and every one has a request plan', () => {
    const paths = serverGetPaths(readServerSources(join(import.meta.dir, '..', 'src')));
    expect(paths).toEqual(expect.arrayContaining(['/client/clients', '/site/sites', '/client/clientcompleteinfo', '/sale/sales']));
    expect(paths).not.toContain('/client/addclient');
    const planned = new Set(KEY_ONLY_PLANS.map((plan) => plan.path));
    expect(paths.filter((path) => !planned.has(path))).toEqual([]);
  });

  it('finds only GET paths that appear as string literals', () => {
    expect(serverGetPaths(["client.get('/site/sites')", 'post("/client/addclient")', '`/Client/Clients`'])).toEqual(['/client/clients', '/site/sites']);
  });

  it('runs planned paths in dependency order and keeps unplanned ones at the end', () => {
    const ordered = orderPaths(['/zzz/unknown', '/client/clientvisits', '/client/clients', '/appointment/staffappointments']);
    expect(ordered.map((o) => o.path)).toEqual(['/appointment/staffappointments', '/client/clients', '/client/clientvisits', '/zzz/unknown']);
    expect(ordered[3].plan).toBeUndefined();
  });

  it('sends a small Limit and Offset on paged paths only', () => {
    expect(requestQuery('/client/clients', {})).toBe(`/client/clients?Limit=${KEY_ONLY_PAGE_LIMIT}&Offset=0`);
    expect(requestQuery('/client/clientcompleteinfo', { ClientId: '7' })).toBe('/client/clientcompleteinfo?ClientId=7');
    expect(requestQuery('/site/activationcode', {})).toBe('/site/activationcode');
  });
});

describe('oauth-probe key-only comparison logic', () => {
  it('reduces an answer to status, error code, total, list counts and a body hash', () => {
    const empty = responseShape(200, JSON.stringify({ PaginationResponse: { TotalResults: 0 }, Clients: [] }));
    const full = responseShape(200, JSON.stringify({ PaginationResponse: { TotalResults: 4478 }, Clients: [{ FirstName: 'Pat' }] }));
    expect(empty).toMatchObject({ status: 200, totalResults: 0, arrays: { Clients: 0 }, filledKeys: 0 });
    expect(full).toMatchObject({ totalResults: 4478, arrays: { Clients: 1 }, filledKeys: 1 });
    expect(compareShapes(empty, full)).toEqual({ countsMatch: false, sameBody: false });
    expect(compareShapes(full, responseShape(200, JSON.stringify({ PaginationResponse: { TotalResults: 4478 }, Clients: [{ FirstName: 'Lee' }] })))).toEqual({
      countsMatch: true,
      sameBody: false,
    });
    expect(compareShapes(full, { ...full })).toEqual({ countsMatch: true, sameBody: true });
  });

  it('counts nested lists and reads the Mindbody error code', () => {
    expect(responseShape(200, JSON.stringify({ Class: { Id: 1, Visits: [{}, {}] } })).arrays).toEqual({ 'Class.Visits': 2 });
    expect(responseShape(400, JSON.stringify({ Error: { Code: 'MissingRequiredFields', Message: 'x' } }))).toMatchObject({ errorCode: 'MissingRequiredFields', filledKeys: 0 });
    expect(responseShape(500, '<html>')).toMatchObject({ status: 500, arrays: {}, filledKeys: 0 });
  });

  it('formats a row with counts only, or the reason the token half is unmeasured', () => {
    const key = responseShape(200, JSON.stringify({ PaginationResponse: { TotalResults: 0 }, Clients: [] }));
    expect(formatComparisonRow('/client/clients', key, { unmeasured: '/usertoken/issue HTTP 403, error DeniedAccess' })).toBe(
      '/client/clients | key only: HTTP 200, TotalResults 0, Clients[0], filled keys 0 | token: unmeasured (/usertoken/issue HTTP 403, error DeniedAccess)'
    );
    expect(formatComparisonRow('/client/clients', key, key)).toEndWith('counts match: yes, same body: yes');
  });
});

describe('oauth-probe --key-only run', () => {
  const rows = (path: string, withToken: boolean) => {
    if (path === '/appointment/staffappointments') {
      return { status: 200, body: { PaginationResponse: { TotalResults: 1 }, Appointments: [{ ClientId: CLIENT_ID, SessionTypeId: 31, Notes: PERSON }] } };
    }
    if (path === '/client/clients') {
      return withToken
        ? { status: 200, body: { PaginationResponse: { TotalResults: 4478 }, Clients: [{ Id: CLIENT_ID, FirstName: PERSON }] } }
        : { status: 200, body: { PaginationResponse: { TotalResults: 0 }, Clients: [] } };
    }
    if (path === '/client/clientcompleteinfo') return { status: 200, body: { Client: { Id: CLIENT_ID, FirstName: PERSON }, ClientServices: [] } };
    return { status: 200, body: { PaginationResponse: { TotalResults: 0 } } };
  };

  it('sends each path with the key alone and with the token, takes IDs from earlier answers, and prints no record content', async () => {
    capture();
    const { http, sent } = apiStub(rows);
    const paths = ['/client/clientcompleteinfo', '/client/clients', '/appointment/staffappointments', '/sale/contracts'];
    expect(await runKeyOnlyComparison(CFG, paths, { token: USER_BEARER, state: 'source-user token' }, http, new Date('2026-12-08T12:00:00Z'))).toBe(0);
    expect(sent).toHaveLength(6);
    for (const [i, request] of sent.entries()) {
      expect(request.headers['Api-Key']).toBe('key-abc');
      expect(request.headers.SiteId).toBe('-99');
      expect('Authorization' in request.headers).toBe(i % 2 === 1);
    }
    expect(sent[0].url.searchParams.get('StartDate')).toBe('2026-11-08');
    expect(sent[0].url.searchParams.get('Limit')).toBe(String(KEY_ONLY_PAGE_LIMIT));
    expect(sent[4].url.searchParams.get('ClientId')).toBe(CLIENT_ID);
    const text = output.join('\n');
    expect(text).toContain('Token: source-user token');
    expect(text).toContain('/client/clients | key only: HTTP 200, TotalResults 0, Clients[0]');
    expect(text).toContain('token: HTTP 200, TotalResults 4478, Clients[1], filled keys 1 | counts match: no');
    expect(text).toContain('/sale/contracts | skipped: no locationId from an earlier response in this run');
    expect(text).toContain('clientId from /appointment/staffappointments');
    expect(text).toContain('appointmentSessionTypeId from /appointment/staffappointments');
    for (const secret of [USER_BEARER, CLIENT_ID, PERSON]) expect(text).not.toContain(secret);
  });

  it('still runs the key-only half when the token is unmeasured, and says so on every row', async () => {
    capture();
    const { http, sent } = apiStub(rows);
    const token = { unmeasured: '/usertoken/issue HTTP 403, error StaffMemberNotFound' };
    await runKeyOnlyComparison(CFG, ['/site/sites', '/zzz/unknown'], token, http);
    expect(sent).toHaveLength(1);
    expect('Authorization' in sent[0].headers).toBe(false);
    expect(sent[0].url.searchParams.get('SiteIds')).toBe('-99');
    const text = output.join('\n');
    expect(text).toContain('Token: unmeasured (/usertoken/issue HTTP 403, error StaffMemberNotFound)');
    expect(text).toContain('/site/sites | key only: HTTP 200');
    expect(text).toContain('token: unmeasured (/usertoken/issue HTTP 403, error StaffMemberNotFound)');
    expect(text).toContain('/zzz/unknown | skipped: no request plan in KEY_ONLY_PLANS');
  });

  it('records a refused /usertoken/issue by status and error code and sends no POST but that one', async () => {
    capture();
    const cfg = loadConfig({ MINDBODY_API_KEY: 'key-abc', MINDBODY_SOURCE_NAME: 'owner', MINDBODY_SOURCE_PASSWORD: SOURCE_LOGIN_WORD }, { clientId: false, apiKey: true });
    const methods: string[] = [];
    const http: Http = async (url, init) => {
      methods.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
      if (url.endsWith('/usertoken/issue')) return new Response(JSON.stringify({ Error: { Code: 'DeniedAccess', Message: 'Staff identity authentication failed' } }), { status: 403 });
      return new Response(JSON.stringify({ PaginationResponse: { TotalResults: 0 } }), { status: 200 });
    };
    expect(await runProbe(cfg, { urlOnly: false, keyOnly: true }, undefined, http)).toBe(0);
    expect(output.join('\n')).toContain('Token: unmeasured (/usertoken/issue HTTP 403, error DeniedAccess)');
    expect(methods.filter((m) => !m.startsWith('GET '))).toEqual(['POST /public/v6/usertoken/issue']);
    expect(output.join('\n')).not.toContain(SOURCE_LOGIN_WORD);
  });

  it('refuses a production site before sending anything', async () => {
    const http: Http = async () => {
      throw new Error('no request expected');
    };
    const prod = { ...CFG, siteId: '123456' };
    await expect(runProbe(prod, { urlOnly: false, keyOnly: true }, undefined, http)).rejects.toThrow(/sandbox/);
  });
});

describe('oauth-probe --discovery', () => {
  const doc = {
    issuer: 'https://signin.mindbodyonline.com',
    token_endpoint: 'https://signin.mindbodyonline.com/connect/token',
    revocation_endpoint: 'https://signin.mindbodyonline.com/connect/revocation',
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    scopes_supported: ['openid', 'offline_access'],
  };

  it('summarises endpoints, auth methods and grants, and counts scopes instead of listing them', () => {
    const lines = summariseDiscovery(doc);
    expect(lines).toContain('revocation_endpoint: https://signin.mindbodyonline.com/connect/revocation');
    expect(lines).toContain('token_endpoint_auth_methods_supported: client_secret_basic, client_secret_post');
    expect(lines).toContain('grant_types_supported: authorization_code, refresh_token');
    expect(lines).toContain('userinfo_endpoint: (absent)');
    expect(lines).toContain('scopes_supported: 2 listed | offline_access: yes | Mindbody.Api.Public.v6: no');
  });

  it('fetches the public document and fails on a non-200 answer', async () => {
    capture();
    const ok: Http = async (url) => new Response(JSON.stringify(url.endsWith('/.well-known/openid-configuration') ? doc : {}), { status: 200 });
    expect(await runDiscovery(ok)).toBe(0);
    expect(output.join('\n')).toContain('grant_types_supported: authorization_code, refresh_token');
    const down: Http = async () => new Response('nope', { status: 503 });
    expect(await runDiscovery(down)).toBe(1);
  });
});
