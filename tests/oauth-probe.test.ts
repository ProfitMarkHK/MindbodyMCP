import { describe, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import {
  configNeeds,
  contactLogCreator,
  contactLogStartDate,
  isProductionSite,
  isAllowedWriteTarget,
  isTestClient,
  loadConfig,
  noteAuthor,
  makeAuthorizeUrl,
  parseArgs,
  pawprint,
  pkceChallenge,
  runProbe,
  summariseApiBody,
  summariseClaims,
  tokenSiteId,
  UsageError,
} from '../scripts/oauth-probe.ts';

const BASE_ENV = { MB_OAUTH_CLIENT_ID: 'client-123', MINDBODY_API_KEY: 'key-abc' };

describe('oauth-probe callback listener', () => {
  const webClient = { ...BASE_ENV, MB_OAUTH_CLIENT_TYPE: 'web', MB_OAUTH_CLIENT_SECRET: 'x' };

  it('refuses the web default of a fragment response, which a browser never sends to the listener', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      const cfg = { ...loadConfig(webClient), port: (taken.address() as AddressInfo).port };
      const refusal = await runProbe(cfg, { urlOnly: false }).catch((err: unknown) => err);
      expect(refusal).toBeInstanceOf(UsageError);
      expect(String(refusal)).toContain('--url');
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      taken.close();
    }
  });
});

describe('oauth-probe config', () => {
  it('reads only the given environment and defaults the sandbox site', () => {
    const cfg = loadConfig(BASE_ENV);
    expect(cfg.clientType).toBe('native');
    expect(cfg.siteId).toBe('-99');
    expect(cfg.staff).toBe(false);
  });

  it('refuses a missing client ID, API key or web secret', () => {
    expect(() => loadConfig({ MINDBODY_API_KEY: 'k' })).toThrow(UsageError);
    expect(() => loadConfig({ MB_OAUTH_CLIENT_ID: 'c' })).toThrow(UsageError);
    expect(() => loadConfig({ ...BASE_ENV, MB_OAUTH_CLIENT_TYPE: 'web' })).toThrow(/CLIENT_SECRET/);
    expect(() => loadConfig({ ...BASE_ENV, MB_OAUTH_CLIENT_TYPE: 'spa' })).toThrow(UsageError);
  });

  it('defaults a web client to the hybrid response in a fragment and its secret to the form body', () => {
    const cfg = loadConfig({ ...BASE_ENV, MB_OAUTH_CLIENT_TYPE: 'web', MB_OAUTH_CLIENT_SECRET: 's' });
    expect(cfg).toMatchObject({ responseType: 'code id_token', responseMode: 'fragment', clientAuth: 'post' });
    expect(loadConfig(BASE_ENV)).toMatchObject({ responseType: 'code', responseMode: 'query' });
    expect(loadConfig({ ...BASE_ENV, MB_OAUTH_RESPONSE_TYPE: 'code id_token', MB_OAUTH_RESPONSE_MODE: 'form_post' }).responseMode).toBe('form_post');
    expect(() => loadConfig({ ...BASE_ENV, MB_OAUTH_RESPONSE_TYPE: 'code id_token', MB_OAUTH_RESPONSE_MODE: 'query' })).toThrow(/cannot carry an id_token/);
    expect(() => loadConfig({ ...BASE_ENV, MB_OAUTH_RESPONSE_TYPE: 'token' })).toThrow(UsageError);
    expect(() => loadConfig({ ...BASE_ENV, MB_OAUTH_CLIENT_AUTH: 'jwt' })).toThrow(UsageError);
  });

  it('needs no client ID for --key-only and nothing for --discovery', () => {
    expect(configNeeds(parseArgs(['--discovery']))).toEqual({ clientId: false, apiKey: false });
    expect(configNeeds(parseArgs(['--key-only']))).toEqual({ clientId: false, apiKey: true });
    expect(configNeeds(parseArgs(['--refresh-stored']))).toEqual({ clientId: true, apiKey: true });
    expect(loadConfig({}, { clientId: false, apiKey: false }).siteId).toBe('-99');
    expect(() => loadConfig({ MB_OAUTH_CLIENT_ID: 'c' }, { clientId: false, apiKey: true })).toThrow(/MINDBODY_API_KEY/);
  });

  it('does not fall back to the retired MINDBODY_TEST_* names', () => {
    expect(() => loadConfig({ MB_OAUTH_CLIENT_ID: 'c', MINDBODY_TEST_API_KEY: 'k' })).toThrow(/MINDBODY_API_KEY/);
  });
});

describe('oauth-probe arguments', () => {
  it('accepts --url, --code <code> or nothing', () => {
    expect(parseArgs([])).toEqual({ urlOnly: false, code: undefined });
    expect(parseArgs(['--url'])).toEqual({ urlOnly: true, code: undefined });
    expect(parseArgs(['--code', 'abc'])).toEqual({ urlOnly: false, code: 'abc' });
  });

  it('refuses a bare --code, both modes, or an unknown flag', () => {
    expect(() => parseArgs(['--code'])).toThrow(UsageError);
    expect(() => parseArgs(['--code', '--url'])).toThrow(UsageError);
    expect(() => parseArgs(['--url', '--code', 'abc'])).toThrow(UsageError);
    expect(() => parseArgs(['--verbose'])).toThrow(UsageError);
  });

  it('takes --note-client only with --code or --control, and only a positive ID', () => {
    expect(parseArgs(['--code', 'abc', '--note-client', '42'])).toEqual({ urlOnly: false, code: 'abc', noteClientId: '42' });
    expect(parseArgs(['--control', '--note-client', '42'])).toEqual({ urlOnly: false, code: undefined, noteClientId: '42', control: true });
    expect(() => parseArgs(['--note-client', '42'])).toThrow(/needs --code, --stored or --control/);
    expect(() => parseArgs(['--url', '--note-client', '42'])).toThrow(UsageError);
    expect(() => parseArgs(['--control'])).toThrow(/needs --note-client/);
    expect(() => parseArgs(['--control', '--code', 'abc', '--note-client', '42'])).toThrow(UsageError);
    expect(() => parseArgs(['--code', 'abc', '--note-client', '-5'])).toThrow(UsageError);
    expect(() => parseArgs(['--code', 'abc', '--note-client', '4x'])).toThrow(/positive client ID/);
  });

  it('keeps a token only from --code, and runs --stored or --forget-token alone', () => {
    expect(parseArgs(['--code', 'abc', '--keep-token'])).toMatchObject({ code: 'abc', keepToken: true });
    expect(parseArgs(['--stored', '--note-client', '42', '--contact-log'])).toMatchObject({ stored: true, noteClientId: '42', contactLog: true });
    expect(parseArgs(['--forget-token'])).toMatchObject({ forgetToken: true });
    expect(() => parseArgs(['--keep-token'])).toThrow(/needs --code/);
    expect(() => parseArgs(['--stored', '--keep-token'])).toThrow(UsageError);
    expect(() => parseArgs(['--stored', '--code', 'abc'])).toThrow(UsageError);
    expect(() => parseArgs(['--stored', '--forget-token'])).toThrow(UsageError);
    expect(() => parseArgs(['--url', '--stored'])).toThrow(UsageError);
  });

  it('runs --discovery and --refresh-stored alone, and --key-only alone or with --stored', () => {
    expect(parseArgs(['--discovery'])).toMatchObject({ discovery: true });
    expect(parseArgs(['--refresh-stored'])).toMatchObject({ refreshStored: true });
    expect(parseArgs(['--key-only'])).toMatchObject({ keyOnly: true });
    expect(parseArgs(['--key-only', '--stored'])).toMatchObject({ keyOnly: true, stored: true });
    expect(() => parseArgs(['--discovery', '--key-only'])).toThrow(UsageError);
    expect(() => parseArgs(['--discovery', '--stored'])).toThrow(UsageError);
    expect(() => parseArgs(['--refresh-stored', '--stored'])).toThrow(UsageError);
    expect(() => parseArgs(['--refresh-stored', '--note-client', '42'])).toThrow(/needs --code, --stored or --control/);
    expect(() => parseArgs(['--key-only', '--stored', '--note-client', '42'])).toThrow(/takes no target/);
    expect(() => parseArgs(['--key-only', '--keep-token'])).toThrow(/needs --code/);
    expect(parseArgs(['--code', 'abc', '--keep-token', '--no-reuse'])).toMatchObject({ keepToken: true, noReuse: true });
    expect(() => parseArgs(['--stored', '--no-reuse'])).toThrow(/--no-reuse needs --code/);
  });

  it('takes --note-appointment only with --note-client, and only a positive ID', () => {
    expect(parseArgs(['--control', '--note-client', '42', '--note-appointment', '7'])).toMatchObject({ noteClientId: '42', noteAppointmentId: '7' });
    expect(() => parseArgs(['--code', 'abc', '--note-appointment', '7'])).toThrow(/needs --note-client/);
    expect(() => parseArgs(['--control', '--note-client', '42', '--note-appointment', '0'])).toThrow(/positive appointment ID/);
  });

  it('takes --contact-log only with --note-client, and --commit only with --contact-log', () => {
    expect(parseArgs(['--control', '--note-client', '42', '--contact-log'])).toMatchObject({ contactLog: true });
    expect(parseArgs(['--code', 'abc', '--note-client', '42', '--contact-log', '--commit'])).toMatchObject({ contactLog: true, commit: true });
    expect(() => parseArgs(['--code', 'abc', '--contact-log'])).toThrow(/needs --note-client/);
    expect(() => parseArgs(['--control', '--note-client', '42', '--commit'])).toThrow(/needs --contact-log/);
    expect(() => parseArgs(['--control', '--note-client', '42', '--contact-log', '--note-appointment', '7'])).toThrow(/no --note-appointment/);
  });
});

describe('oauth-probe note test guards', () => {
  it('treats every site but -99 as production', () => {
    expect(isProductionSite('-99')).toBe(false);
    expect(isProductionSite('123456')).toBe(true);
  });

  it('reads the site a token names from its SubscriberId claim, in any case', () => {
    expect(tokenSiteId({ SubscriberId: '-99' })).toBe('-99');
    expect(tokenSiteId({ subscriberid: 123 })).toBe('123');
    expect(tokenSiteId({ sub: 'x' })).toBeUndefined();
    expect(tokenSiteId(undefined)).toBeUndefined();
  });

  it('accepts only a client whose first or last name holds the word "test"', () => {
    expect(isTestClient({ FirstName: 'MCP', LastName: 'Test' })).toBe(true);
    expect(isTestClient({ FirstName: 'test', LastName: 'Client' })).toBe(true);
    expect(isTestClient({ FirstName: 'Testa', LastName: 'Contest' })).toBe(false);
    expect(isTestClient({ FirstName: 'Pat', LastName: 'Lee' })).toBe(false);
    expect(isTestClient({})).toBe(false);
    expect(isAllowedWriteTarget('-99', { FirstName: 'Pat', LastName: 'Lee' })).toBe(true);
    expect(isAllowedWriteTarget('12345', { FirstName: 'Pat', LastName: 'Lee' })).toBe(false);
    expect(isAllowedWriteTarget('12345', { FirstName: 'MCP', LastName: 'Test' })).toBe(true);
  });

  it('keeps the author fields of a note and drops its text', () => {
    const out = noteAuthor({ Id: 7, Note: 'private formula', StaffDisplayName: 'A B', StaffFirstName: 'A', StaffLastName: 'B', ClientId: '42' });
    expect(out).toMatchObject({ Id: 7, StaffDisplayName: 'A B', StaffFirstName: 'A', StaffLastName: 'B' });
    expect(JSON.stringify(out)).not.toContain('private formula');
  });

  it('reads contact logs back from the day before, so a site west of UTC is covered while UTC is already tomorrow', () => {
    expect(contactLogStartDate(new Date('2026-12-27T01:30:00Z'))).toBe('2026-12-26');
    expect(contactLogStartDate(new Date('2027-01-01T00:00:00Z'))).toBe('2026-12-31');
  });

  it('keeps a contact log\'s creator and drops its text and client', () => {
    const out = contactLogCreator({
      Id: 9,
      Text: 'call about balance',
      Client: { FirstName: 'Pat' },
      CreatedBy: { Id: 5, FirstName: 'A', LastName: 'B', DisplayName: 'A B', Email: 'a@example.com' },
    });
    expect(out).toMatchObject({ Id: 9, CreatedBy: { Id: 5, FirstName: 'A', LastName: 'B', DisplayName: 'A B' } });
    expect(JSON.stringify(out)).not.toMatch(/balance|Pat|example\.com/);
    expect(contactLogCreator(undefined)).toMatchObject({ CreatedBy: undefined });
  });
});

describe('oauth-probe authorize URL', () => {
  it('sends an S256 PKCE challenge and the staff/site parameters for a native client', () => {
    const cfg = loadConfig({ ...BASE_ENV, MB_OAUTH_STAFF: 'true', MB_OAUTH_SUBSCRIBER_ID: '-99' });
    const url = new URL(makeAuthorizeUrl(cfg, 'verifier', 'state', 'nonce'));
    const expected = createHash('sha256').update('verifier').digest('base64url');
    expect(url.searchParams.get('code_challenge')).toBe(expected);
    expect(pkceChallenge('verifier')).toBe(expected);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('staff')).toBe('true');
    expect(url.searchParams.get('subscriberId')).toBe('-99');
  });

  it('never puts the web client secret in the URL, and still sends a PKCE challenge', () => {
    const cfg = loadConfig({ ...BASE_ENV, MB_OAUTH_CLIENT_TYPE: 'web', MB_OAUTH_CLIENT_SECRET: 'sec-xyz' });
    const url = makeAuthorizeUrl(cfg, 'v', 's', 'n');
    expect(url).not.toContain('sec-xyz');
    const params = new URL(url).searchParams;
    expect(params.get('code_challenge')).toBe(pkceChallenge('v'));
    expect(params.get('response_type')).toBe('code id_token');
    expect(params.get('response_mode')).toBe('fragment');
  });
});

describe('oauth-probe output redaction', () => {
  it('prints only a pawprint of a token', () => {
    const token = 'abcdefghijklmnopqrstuvwxyz';
    expect(pawprint(token)).toBe('abcdefghijkl… (len 26)');
    expect(pawprint(undefined)).toBe('(absent)');
  });

  it('shows routing claims and hides profile claims', () => {
    const out = summariseClaims({
      iss: 'https://signin.mindbodyonline.com',
      UserType: 'MindbodyUniversalConsumer',
      subscriberId: '-99',
      email: 'person@example.com',
      given_name: 'Pat',
      sub: '12345',
    });
    expect(out).toContain('MindbodyUniversalConsumer');
    expect(out).toContain('"subscriberId":"-99"');
    expect(out).not.toContain('person@example.com');
    expect(out).not.toContain('Pat');
    expect(out).toContain('hidden claims: email, given_name, sub');
  });

  it('hides a subscriber claim that embeds the login name', () => {
    const out = summariseClaims({
      SubscriberId: '-99',
      'https://subscriber.mindbodyonline.com/claims/UniqueSubscriberClaim': 'MindbodyStaffLogin:-99:abc:someone@example.com',
    });
    expect(out).toContain('"SubscriberId":"-99"');
    expect(out).not.toContain('someone@example.com');
    expect(out).toContain('UniqueSubscriberClaim');
  });

  it('reduces an API answer to error code and row counts', () => {
    const body = JSON.stringify({ PaginationResponse: { TotalResults: 4466 }, Clients: [{ FirstName: 'Pat', Email: 'p@example.com' }] });
    const out = summariseApiBody(body);
    expect(out).toBe('TotalResults 4466 | Clients[1]');
    expect(summariseApiBody(JSON.stringify({ Error: { Code: 'InvalidSiteId', Message: 'bad' } }))).toBe('Error InvalidSiteId: bad');
    expect(summariseApiBody('<html>')).toBe('non-JSON body (len 6)');
  });
});
