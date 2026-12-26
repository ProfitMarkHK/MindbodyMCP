import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type { CommandResult, CommandSpec } from '../scripts/op-sat.ts';
import {
  claimStaffIdMatch,
  clientAuthentication,
  keepTokens,
  loadConfig,
  refreshExpiry,
  runProbe,
  runRefreshChecks,
  tokenLifetimeSeconds,
  type Http,
} from '../scripts/oauth-probe.ts';
import { emailFacts, formatClaimComparison, formatEmailFacts, parseUniqueSubscriberClaim, statedLifetimes } from '../scripts/oauth-probe-checks.ts';
import type { TokenStoreContext } from '../scripts/oauth-token-store.ts';

const jwt = (claims: Record<string, unknown>) => `hdr.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

const LOGIN = 'staff.person@example.com';
const CALLER_SUB = 'caller-sub-9f3c1a';
const STAFF_CLAIMS = {
  UserType: 'MindbodyAccountStaff',
  SubscriberId: '-99',
  sub: CALLER_SUB,
  email: LOGIN,
  email_verified: true,
  'https://subscriber.mindbodyonline.com/claims/UniqueSubscriberClaim': `MindbodyStaffLogin:-99:100000018:${LOGIN}`,
};
const ACCESS_0 = jwt({ ...STAFF_CLAIMS, n: 0 });
const ACCESS_1 = jwt({ ...STAFF_CLAIMS, n: 1 });
const ACCESS_2 = jwt({ ...STAFF_CLAIMS, n: 2 });
const REFRESH_0 = 'refresh-zero-0000000000000000';
const REFRESH_1 = 'refresh-one-11111111111111111';
const REFRESH_2 = 'refresh-two-22222222222222222';
const CLIENT_SHARED_VALUE = 'web-client-shared-value-xyz';
const NEVER_PRINTED = [ACCESS_0, ACCESS_1, ACCESS_2, REFRESH_0, REFRESH_1, REFRESH_2, CLIENT_SHARED_VALUE, LOGIN, CALLER_SUB];

const WEB_CFG = loadConfig({
  MB_OAUTH_CLIENT_ID: 'client-123',
  MB_OAUTH_CLIENT_TYPE: 'web',
  MB_OAUTH_CLIENT_SECRET: CLIENT_SHARED_VALUE,
  MINDBODY_API_KEY: 'key-abc',
  MB_OAUTH_SCOPE: 'openid email profile Mindbody.Api.Public.v6 offline_access',
});

interface Call {
  url: string;
  init?: RequestInit;
}

function stubHttp(handler: (url: string, form: URLSearchParams) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const http: Http = async (url, init) => {
    calls.push({ url, init });
    const reply = handler(url, new URLSearchParams(typeof init?.body === 'string' ? init.body : ''));
    return new Response(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body), { status: reply.status });
  };
  return { http, calls };
}

const API_OK = { status: 200, body: { PaginationResponse: { TotalResults: 3 }, Clients: [{ FirstName: 'Pat' }] } };

function tokenServer(grants: Record<string, { status: number; body: unknown }>) {
  return stubHttp((url, form) => {
    if (url.includes('/connect/token')) return grants[form.get('refresh_token') ?? ''] ?? { status: 400, body: { error: 'invalid_grant' } };
    return API_OK;
  });
}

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

function expectRedacted() {
  const text = output.join('\n');
  for (const secret of NEVER_PRINTED) expect(text).not.toContain(secret);
}

describe('oauth-probe web client authentication', () => {
  it('sends the secret in the form for client_secret_post and as Basic for client_secret_basic', () => {
    expect(clientAuthentication(WEB_CFG)).toEqual({ params: { client_id: 'client-123', client_secret: CLIENT_SHARED_VALUE }, headers: {} });
    const basic = clientAuthentication({ ...WEB_CFG, clientAuth: 'basic' });
    expect(basic.params).toEqual({});
    expect(Buffer.from(basic.headers.Authorization.replace('Basic ', ''), 'base64').toString()).toBe(`client-123:${CLIENT_SHARED_VALUE}`);
    expect(clientAuthentication({ ...WEB_CFG, clientType: 'native' })).toEqual({ params: { client_id: 'client-123' }, headers: {} });
  });
});

describe('oauth-probe refresh checks', () => {
  it('detects rotation, a refused second use, and a newer token that survives it', async () => {
    capture();
    const { http, calls } = tokenServer({
      [REFRESH_0]: { status: 200, body: { access_token: ACCESS_1, refresh_token: REFRESH_1, expires_in: 3600 } },
      [REFRESH_1]: { status: 200, body: { access_token: ACCESS_2, refresh_token: REFRESH_2, expires_in: 3600 } },
    });
    let uses = 0;
    const once: Http = (url, init) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      if (url.includes('/connect/token') && form.get('refresh_token') === REFRESH_0 && uses++ > 0) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
      }
      return http(url, init);
    };
    const outcome = await runRefreshChecks(WEB_CFG, ACCESS_0, REFRESH_0, once);
    expect(outcome).toMatchObject({ code: 0, accessToken: ACCESS_2, refreshToken: REFRESH_2 });
    const text = output.join('\n');
    expect(text).toContain('Q2 refresh grant: HTTP 200');
    expect(text).toContain('rotated: yes');
    expect(text).toContain('Q4 refreshed access token vs original: UserType same: yes');
    expect(text).toContain('SubscriberId same: yes');
    expect(text).toContain('Q3 second use of the original refresh token: HTTP 400 refused (invalid_grant)');
    expect(text).toContain('Q3 the newer refresh token after that refused reuse: HTTP 200 accepted');
    const grants = calls.filter((c) => c.url.includes('/connect/token')).map((c) => new URLSearchParams(String(c.init?.body)));
    expect(grants.every((form) => form.get('grant_type') === 'refresh_token' && form.get('client_secret') === CLIENT_SHARED_VALUE)).toBe(true);
    expectRedacted();
  });

  it('reports a newer token revoked by the reuse and keeps no refresh token', async () => {
    capture();
    const { http } = tokenServer({ [REFRESH_0]: { status: 200, body: { access_token: ACCESS_1, refresh_token: REFRESH_1, expires_in: 3600 } } });
    let uses = 0;
    const revoking: Http = (url, init) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const token = form.get('refresh_token');
      if (url.includes('/connect/token') && (token === REFRESH_1 || (token === REFRESH_0 && uses++ > 0))) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }));
      }
      return http(url, init);
    };
    const outcome = await runRefreshChecks(WEB_CFG, ACCESS_0, REFRESH_0, revoking);
    expect(outcome.refreshToken).toBeUndefined();
    expect(output.join('\n')).toContain('the reuse revoked the newer token too');
    expectRedacted();
  });

  function refusingReuseThen(newerToken: { status: number; body: unknown }, reuse = { status: 400, body: { error: 'invalid_grant' } as unknown }) {
    let uses = 0;
    return stubHttp((url, form) => {
      if (!url.includes('/connect/token')) return API_OK;
      if (form.get('refresh_token') === REFRESH_1) return newerToken;
      return uses++ === 0 ? { status: 200, body: { access_token: ACCESS_1, refresh_token: REFRESH_1, expires_in: 3600 } } : reuse;
    });
  }

  for (const status of [429, 503]) {
    it(`keeps the newer token when its check gets HTTP ${status}, and does not call it revoked`, async () => {
      capture();
      const { http } = refusingReuseThen({ status, body: 'try later' });
      const outcome = await runRefreshChecks(WEB_CFG, ACCESS_0, REFRESH_0, http);
      expect(outcome).toMatchObject({ code: 0, accessToken: ACCESS_1, refreshToken: REFRESH_1 });
      const text = output.join('\n');
      expect(text).toContain(`HTTP ${status} no verdict`);
      expect(text).not.toContain('revoked');
      expectRedacted();
    });
  }

  it('draws no conclusion about the newer token when the reuse itself got a server error', async () => {
    capture();
    const { http, calls } = refusingReuseThen({ status: 400, body: { error: 'invalid_grant' } }, { status: 503, body: 'try later' });
    const outcome = await runRefreshChecks(WEB_CFG, ACCESS_0, REFRESH_0, http);
    expect(outcome).toMatchObject({ code: 0, accessToken: ACCESS_1, refreshToken: REFRESH_1 });
    expect(calls.filter((c) => c.url.includes('/connect/token'))).toHaveLength(2);
    expect(output.join('\n')).toContain('Q3 second use of the original refresh token: HTTP 503 no verdict');
    expect(output.join('\n')).not.toContain('revoked');
    expectRedacted();
  });

  it('accepts a reusable refresh token without rotation', async () => {
    capture();
    const { http } = tokenServer({ [REFRESH_0]: { status: 200, body: { access_token: ACCESS_1, expires_in: 3600 } } });
    const outcome = await runRefreshChecks(WEB_CFG, ACCESS_0, REFRESH_0, http);
    expect(outcome).toMatchObject({ code: 0, refreshToken: REFRESH_0 });
    const text = output.join('\n');
    expect(text).toContain('refresh_token in response: no | rotated: no');
    expect(text).toContain('Q3 second use of the original refresh token: HTTP 200 accepted');
    expectRedacted();
  });

  it('skips the second use with --no-reuse, so the rotated token stays usable', async () => {
    capture();
    const { http, calls } = tokenServer({ [REFRESH_0]: { status: 200, body: { access_token: ACCESS_1, refresh_token: REFRESH_1, expires_in: 3600 } } });
    const outcome = await runRefreshChecks(WEB_CFG, ACCESS_0, REFRESH_0, http, false);
    expect(outcome).toMatchObject({ code: 0, accessToken: ACCESS_1, refreshToken: REFRESH_1 });
    expect(calls.filter((c) => c.url.includes('/connect/token'))).toHaveLength(1);
    expect(output.join('\n')).toContain('Q3 skipped (--no-reuse)');
    expectRedacted();
  });

  it('fails when the first refresh is refused', async () => {
    capture();
    const { http } = tokenServer({});
    expect((await runRefreshChecks(WEB_CFG, ACCESS_0, REFRESH_0, http)).code).toBe(1);
    expect(output.join('\n')).toContain('Q2 refresh grant refused: HTTP 400');
    expectRedacted();
  });

  it('flags a refreshed token whose routing claims changed', () => {
    const line = formatClaimComparison('x', { UserType: 'MindbodyAccountStaff', SubscriberId: '-99' }, { UserType: 'MindbodyUniversalConsumer' });
    expect(line).toContain('UserType same: no');
    expect(line).toContain('SubscriberId same: no (-99 -> (absent))');
  });

  it('compares sub across a refresh as same or different, never printing its value', () => {
    const other = 'caller-sub-other-7b2e';
    const same = formatClaimComparison('x', { sub: CALLER_SUB }, { sub: CALLER_SUB });
    expect(same).toContain('sub same: yes');
    const different = formatClaimComparison('x', { sub: CALLER_SUB }, { sub: other });
    expect(different).toContain('sub same: no');
    for (const line of [same, different]) {
      expect(line).not.toContain(CALLER_SUB);
      expect(line).not.toContain(other);
    }
    expect(formatClaimComparison('x', {}, { sub: CALLER_SUB })).toContain('sub same: unmeasured');
  });

  it('states every lifetime the token response gives and turns a refresh lifetime into an expiry', () => {
    expect(statedLifetimes({ expires_in: 3600, refresh_token_expires_in: 86400, access_token: 'x' })).toBe('expires_in=3600, refresh_token_expires_in=86400');
    expect(statedLifetimes({ access_token: 'x' })).toBe('(none stated)');
    expect(refreshExpiry({ refresh_token_expires_in: 60 }, new Date('2026-12-08T00:00:00Z'))).toBe('2026-12-08T00:01:00.000Z');
    expect(refreshExpiry({}, new Date())).toBeUndefined();
  });
});

describe('oauth-probe claim booleans', () => {
  it('reads site, staff ID and login name from UniqueSubscriberClaim', () => {
    expect(parseUniqueSubscriberClaim(STAFF_CLAIMS)).toEqual({ site: '-99', staffId: '100000018', loginName: LOGIN });
    expect(parseUniqueSubscriberClaim({ UniqueSubscriberClaim: ['other', 'MindbodyStaffLogin:-99:7:a:b'] })).toEqual({ site: '-99', staffId: '7', loginName: 'a:b' });
    expect(parseUniqueSubscriberClaim({ sub: 'x' })).toBeUndefined();
  });

  it('prints email facts as yes/no only', () => {
    const facts = emailFacts(STAFF_CLAIMS, parseUniqueSubscriberClaim(STAFF_CLAIMS));
    expect(facts).toEqual({
      emailPresent: true,
      emailVerifiedPresent: true,
      emailVerifiedTrue: true,
      loginNamePresent: true,
      emailEqualsLoginName: true,
      emailEqualsLoginNameIgnoringCase: true,
    });
    const line = formatEmailFacts('access token', facts);
    expect(line).toContain('email equals login name: yes (ignoring case: yes)');
    expect(line).not.toContain(LOGIN);
  });

  it('tells a case-only difference and a missing claim apart', () => {
    const upper = emailFacts({ ...STAFF_CLAIMS, email: LOGIN.toUpperCase() }, parseUniqueSubscriberClaim(STAFF_CLAIMS));
    expect(upper).toMatchObject({ emailEqualsLoginName: false, emailEqualsLoginNameIgnoringCase: true });
    expect(emailFacts({}, undefined)).toEqual({ emailPresent: false, emailVerifiedPresent: false, emailVerifiedTrue: false, loginNamePresent: false });
    expect(formatEmailFacts('userinfo', emailFacts({}, undefined))).not.toContain('equals');
  });

  it('compares the claim staff ID with CreatedBy.Id as a boolean', () => {
    expect(claimStaffIdMatch('100000018', { CreatedBy: { Id: 100000018, FirstName: 'A' } }, 'read-back')).toBe('Q7 UniqueSubscriberClaim staff ID equals CreatedBy.Id (read-back): yes');
    expect(claimStaffIdMatch('100000018', { CreatedBy: { Id: 2 } }, 'read-back')).toEndWith(': no');
    expect(claimStaffIdMatch('100000018', { CreatedBy: null }, 'add response')).toEndWith('no CreatedBy.Id to compare');
  });
});

function fakeStore(stored: string) {
  const calls: CommandSpec[] = [];
  const store: TokenStoreContext = {
    platform: 'linux',
    localAppData: '',
    runner: {
      run(spec: CommandSpec): CommandResult {
        calls.push(spec);
        const isRefreshRead = spec.args[0] === 'lookup' && spec.args.includes('mindbody-oauth-refresh-token');
        return { exitCode: 0, stdout: isRefreshRead ? stored : '', stderr: '' };
      },
    },
  };
  return { store, calls };
}

describe('tokenLifetimeSeconds', () => {
  it('reads a stated lifetime and refuses a missing, zero or non-numeric one', () => {
    expect(tokenLifetimeSeconds({ expires_in: 3600 })).toBe(3600);
    expect(tokenLifetimeSeconds({ expires_in: '3600' })).toBe(3600);
    for (const expires_in of [undefined, null, 0, -1, 'soon']) expect(tokenLifetimeSeconds({ expires_in })).toBeUndefined();
  });
});

describe('oauth-probe --keep-token', () => {
  const kept = (calls: CommandSpec[], service: string) => calls.find((c) => c.args[0] === 'store' && c.args.includes(service))?.input;
  const outcome = (accessExpiresIn: number | undefined) => ({ code: 0, accessToken: ACCESS_1, accessExpiresIn, refreshToken: REFRESH_1, refreshBody: {} });

  it('keeps both tokens with the code exchange lifetime when the refresh stated none', async () => {
    capture();
    const { http } = tokenServer({ [REFRESH_0]: { status: 200, body: { access_token: ACCESS_1, refresh_token: REFRESH_1 } } });
    const refreshed = await runRefreshChecks(WEB_CFG, ACCESS_0, REFRESH_0, http, false);
    const { store, calls } = fakeStore('');
    await keepTokens(WEB_CFG, refreshed, STAFF_CLAIMS, 3600, store);
    expect(kept(calls, 'mindbody-oauth-token')).toContain(ACCESS_1);
    expect(kept(calls, 'mindbody-oauth-refresh-token')).toContain(REFRESH_1);
    expectRedacted();
  });

  it('keeps the refresh token alone when no response stated a lifetime for the access token', async () => {
    capture();
    const { store, calls } = fakeStore('');
    await keepTokens(WEB_CFG, outcome(undefined), STAFF_CLAIMS, undefined, store);
    expect(kept(calls, 'mindbody-oauth-token')).toBeUndefined();
    expect(kept(calls, 'mindbody-oauth-refresh-token')).toContain(REFRESH_1);
    expect(output.join('\n')).toContain('Access token not kept: no response stated its lifetime.');
    expectRedacted();
  });
});

describe('oauth-probe --refresh-stored', () => {
  const kept = {
    refreshToken: REFRESH_0,
    siteId: '-99',
    clientId: 'client-123',
    issuedAt: '2026-12-07T08:00:00.000Z',
    signedInAt: '2026-12-07T08:00:00.000Z',
    userType: 'MindbodyAccountStaff',
    subscriberId: '-99',
  };

  it('refreshes with the kept token, keeps the rotated one through stdin, and prints no secret', async () => {
    capture();
    const { store, calls } = fakeStore(JSON.stringify(kept));
    const { http } = tokenServer({ [REFRESH_0]: { status: 200, body: { access_token: ACCESS_1, refresh_token: REFRESH_1, expires_in: 3600 } } });
    expect(await runProbe(WEB_CFG, { urlOnly: false, refreshStored: true }, store, http)).toBe(0);
    const text = output.join('\n');
    expect(text).toMatch(/Q5 refresh token [\d.]+ h old: HTTP 200 accepted/);
    expect(text).toContain('rotated: yes');
    expect(text).toContain('Q4 refreshed access token vs sign-in: UserType same: yes');
    const installs = calls.filter((c) => c.args[0] === 'store');
    const refreshInstall = installs.find((c) => c.args.includes('mindbody-oauth-refresh-token'));
    expect(JSON.parse(refreshInstall!.input!)).toMatchObject({ refreshToken: REFRESH_1, signedInAt: kept.signedInAt, clientId: 'client-123' });
    expect(installs.find((c) => c.args.includes('mindbody-oauth-token'))?.input).toContain(ACCESS_1);
    for (const call of calls) for (const secret of NEVER_PRINTED) expect(call.args.join(' ')).not.toContain(secret);
    expectRedacted();
  });

  it('records a refused kept token with its error code and keeps nothing', async () => {
    capture();
    const { store, calls } = fakeStore(JSON.stringify(kept));
    const { http } = tokenServer({});
    expect(await runProbe(WEB_CFG, { urlOnly: false, refreshStored: true }, store, http)).toBe(1);
    expect(output.join('\n')).toMatch(/Q5 refresh token [\d.]+ h old: HTTP 400 refused \(invalid_grant\)/);
    expect(calls.filter((c) => c.args[0] === 'store')).toHaveLength(0);
    expectRedacted();
  });

  it('refuses a kept token issued to another client', async () => {
    capture();
    const { store } = fakeStore(JSON.stringify({ ...kept, clientId: 'other' }));
    const { http, calls } = tokenServer({});
    expect(await runProbe(WEB_CFG, { urlOnly: false, refreshStored: true }, store, http)).toBe(1);
    expect(output.join('\n')).toContain('issued to another OAuth client');
    expect(calls).toHaveLength(0);
  });
});
