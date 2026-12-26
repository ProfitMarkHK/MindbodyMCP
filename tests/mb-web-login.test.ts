import { describe, expect, it } from 'bun:test';
import {
  isSignedInUrl,
  maySignIn,
  parseArgs,
  redact,
  redactedExcerpt,
  runLogin,
  siteFromSigninUrl,
} from '../scripts/mb-web-login.js';

const SIGNIN_URL_WITH_ENCODED_AUTHORIZE_CALLBACK =
  'https://signin.mindbodyonline.com/signin?ReturnUrl=%2Fconnect%2Fauthorize%2Fcallback%3Fclient_id%3DMindbody.Web.Clients' +
  '%26response_type%3Dcode%2520id_token%26redirect_uri%3Dhttps%253A%252F%252Fclients.mindbodyonline.com%252FIdentityLogin' +
  '%252FLogin%26subscriberId%3D-99%26staff%3DTrue%26response_mode%3Dform_post%26regionId%3D0';

describe('siteFromSigninUrl', () => {
  it('reads the subscriberId out of the encoded ReturnUrl', () => {
    expect(siteFromSigninUrl(SIGNIN_URL_WITH_ENCODED_AUTHORIZE_CALLBACK)).toBe('-99');
  });

  it('reads a numeric production-style site ID unchanged', () => {
    const url = SIGNIN_URL_WITH_ENCODED_AUTHORIZE_CALLBACK.replace('%3D-99', '%3D12345');
    expect(siteFromSigninUrl(url)).toBe('12345');
  });

  it('answers null for a URL that is not the Mindbody sign-in host', () => {
    expect(siteFromSigninUrl('https://clients.mindbodyonline.com/launch')).toBeNull();
    expect(siteFromSigninUrl('https://signin.mindbodyonline.com.evil.test/signin?ReturnUrl=x')).toBeNull();
  });

  it('answers null when there is no ReturnUrl or no subscriberId in it', () => {
    expect(siteFromSigninUrl('https://signin.mindbodyonline.com/signin')).toBeNull();
    expect(siteFromSigninUrl('https://signin.mindbodyonline.com/signin?ReturnUrl=%2Fconnect%2Fauthorize')).toBeNull();
  });

  it('answers null for an unparseable URL instead of throwing', () => {
    expect(siteFromSigninUrl('not a url')).toBeNull();
  });
});

describe('isSignedInUrl', () => {
  it('accepts the staff location chooser a completed sign-in lands on', () => {
    expect(isSignedInUrl('https://clients.mindbodyonline.com/ASP/login_sel_loc.asp')).toBe(true);
    expect(isSignedInUrl('https://clients.mindbodyonline.com/ASP/login_sel_loc.asp?foo=1')).toBe(true);
  });

  it('refuses the sign-in page itself, a look-alike path and another host', () => {
    expect(isSignedInUrl(SIGNIN_URL_WITH_ENCODED_AUTHORIZE_CALLBACK)).toBe(false);
    expect(isSignedInUrl('https://clients.mindbodyonline.com/ASP/login_sel_loc.aspX')).toBe(false);
    expect(isSignedInUrl('https://clients.mindbodyonline.com.evil.test/ASP/login_sel_loc.asp')).toBe(false);
    expect(isSignedInUrl('nonsense')).toBe(false);
  });
});

describe('redact', () => {
  it('masks every address in the text, so a failure message can quote a page safely', () => {
    expect(redact('Code sent to someone@example.com and other.person+x@sub.example.co.uk')).toBe(
      'Code sent to <redacted-address> and <redacted-address>'
    );
  });

  it('masks a percent-encoded address when given it, so a sign-in URL can be quoted', () => {
    const url = 'https://signin.example/x?login_hint=someone%40example.com&state=1';
    expect(redact(url, ['someone@example.com', encodeURIComponent('someone@example.com')])).toBe(
      'https://signin.example/x?login_hint=<redacted>&state=1'
    );
  });

  it('masks an exact value it is given, for a username that is not an address', () => {
    expect(redact('user svc-sandbox signed in', ['svc-sandbox'])).toBe('user <redacted> signed in');
    expect(redact('nothing to hide', ['', 'svc-sandbox'])).toBe('nothing to hide');
  });
});

describe('redactedExcerpt', () => {
  it('masks a username that straddles the length limit instead of printing its first part', () => {
    const page = `${'x'.repeat(283)} source.user@example.com could not sign in`;
    const excerpt = redactedExcerpt(page, ['source.user@example.com']);
    expect(excerpt).not.toContain('source');
    expect(excerpt).toHaveLength(300);
  });

  it('masks a given value that holds repeated spaces, and collapses the rest of the page', () => {
    expect(redactedExcerpt('  Wrong\n\nvalue: pw  test\tagain ', ['pw  test'])).toBe('Wrong value: <redacted> again');
  });
});

describe('maySignIn (a wrong yes types the sandbox password into whichever business opened)', () => {
  it('allows the sandbox site once the sign-in page names it', () => {
    expect(maySignIn('-99', '-99')).toBe(true);
  });

  it('refuses any other site unless --site names the same one', () => {
    expect(maySignIn('12345', '12345')).toBe(false);
    expect(maySignIn('12345', '12345', '12345')).toBe(true);
    expect(maySignIn('12345', '12345', '12346')).toBe(false);
  });

  it('refuses a page site that differs from MINDBODY_SITE_ID, or that could not be read', () => {
    expect(maySignIn('12345', '-99', '12345')).toBe(false);
    expect(maySignIn(null, '-99')).toBe(false);
    expect(maySignIn(null, '12345', '12345')).toBe(false);
  });
});

describe('runLogin (both cases stop before a browser is launched)', () => {
  it('exits 2 before launching a browser when a variable is missing', async () => {
    const lines: string[] = [];
    const code = await runLogin({ env: {}, out: (line) => lines.push(line) });

    expect(code).toBe(2);
    expect(lines.join('\n')).toContain('missing environment variables: MINDBODY_SITE_ID');
  });

  it('exits 2 before launching a browser when --site disagrees with MINDBODY_SITE_ID', async () => {
    const lines: string[] = [];
    const code = await runLogin({
      env: { MINDBODY_SITE_ID: '-99', MINDBODY_SOURCE_NAME: 'svc-sandbox', MINDBODY_SOURCE_PASSWORD: 'unset' },
      site: '12345',
      out: (line) => lines.push(line),
    });

    expect(code).toBe(2);
    expect(lines.join('\n')).toContain('does not match MINDBODY_SITE_ID');
  });

  it('exits 2 before launching a browser on a non-sandbox site without --site', async () => {
    const lines: string[] = [];
    const code = await runLogin({
      env: { MINDBODY_SITE_ID: '12345', MINDBODY_SOURCE_NAME: 'svc-sandbox', MINDBODY_SOURCE_PASSWORD: 'unset' },
      out: (line) => lines.push(line),
    });

    expect(code).toBe(2);
    expect(lines.join('\n')).toContain('site 12345 is not the sandbox');
  });
});

describe('parseArgs', () => {
  it('defaults to a headed browser and a 90 s wait', () => {
    expect(parseArgs([])).toEqual({ headless: false, timeoutMs: 90_000 });
  });

  it('accepts --headless and both --timeout forms', () => {
    expect(parseArgs(['--headless'])).toEqual({ headless: true, timeoutMs: 90_000 });
    expect(parseArgs(['--timeout', '120000'])).toEqual({ headless: false, timeoutMs: 120_000 });
    expect(parseArgs(['--timeout=60000', '--headless'])).toEqual({ headless: true, timeoutMs: 60_000 });
  });

  it('accepts --site in both forms and refuses one without a value', () => {
    expect(parseArgs(['--site', '12345'])).toEqual({ headless: false, timeoutMs: 90_000, site: '12345' });
    expect(parseArgs(['--site=12345', '--headless'])).toEqual({ headless: true, timeoutMs: 90_000, site: '12345' });
    expect(parseArgs(['--site'])).toHaveProperty('error');
    expect(parseArgs(['--site='])).toHaveProperty('error');
  });

  it('refuses a timeout that is short, missing or not a number, and an unknown flag', () => {
    expect(parseArgs(['--timeout', '1000'])).toHaveProperty('error');
    expect(parseArgs(['--timeout'])).toHaveProperty('error');
    expect(parseArgs(['--timeout=abc'])).toHaveProperty('error');
    expect(parseArgs(['--incognito'])).toHaveProperty('error');
  });
});
