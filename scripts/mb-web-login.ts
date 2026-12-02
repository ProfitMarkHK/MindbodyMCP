#!/usr/bin/env bun
/**
 * Dev-only recovery: sign the Mindbody source staff user in through the public business launch
 * page, so `POST /usertoken/issue` answers again.
 *
 * Why this exists. The sandbox periodically refuses an API-issued staff token with
 * `403 StaffMemberNotFound` ("Staff user was not found for this site") — or, less often,
 * `403 DeniedAccess` — while `GET /site/activationcode` and `GET /site/sites` are both 200 with
 * the same API key and SiteId. Observed 2026-11-15, 2026-11-24, 2026-11-27 and 2026-12-02. On
 * 2026-11-27 and 2026-12-02 a normal web sign-in as the same source user restored issuance for
 * that same user and password, and it stayed restored after the browser closed, which points at
 * server-side staff/site link state rather than a cookie; the cause is not proven. The 2026-12-02
 * recovery is the one logged in detail in `tests/live/README.md`. Sign-in is
 * proven only for `StaffMemberNotFound`: the 2026-11-24 `DeniedAccess` cleared through credential
 * rotation, so if a `DeniedAccess` survives a sign-in, rotate the source credentials or report it
 * to Mindbody. The incident log is `tests/live/README.md`.
 *
 * Secret handling. The credentials are read from the environment that `op run` builds, typed
 * straight into the page, and never printed, logged or written anywhere. This is why the sign-in
 * is a script and not a browser tool call: a tool argument is transcript output, and the project
 * rule is that even an agent never passes a secret through a channel that logs it.
 *
 * usage:
 *   op run --env-file ~/.config/mindbody/sandbox.env -- bun run scripts/mb-web-login.ts
 *   op run --env-file ~/.config/mindbody/sandbox.env -- bun run scripts/mb-web-login.ts --headless
 *   … --site 12345                     # only for a deliberate non-sandbox site
 *
 * It reads MINDBODY_SITE_ID, MINDBODY_SOURCE_NAME and MINDBODY_SOURCE_PASSWORD (MINDBODY_API_KEY
 * is not used). It drives the installed Chrome through `playwright-core`; set CHROME_CHANNEL to
 * another Playwright channel if Chrome is not installed at the default location.
 *
 * Exit codes: 0 signed in; 1 the sign-in flow failed; 2 a usage problem or a missing variable.
 *
 * The safety guard in step 4 is deliberate: the password is typed only when the sign-in URL's
 * subscriberId equals MINDBODY_SITE_ID, which proves the launch search resolved to the site that
 * was asked for. A mistyped site ID therefore aborts before the credentials are touched. The
 * sandbox site (`-99`) needs nothing more; any other site also needs an explicit `--site <id>`,
 * so a stray production reference cannot sign the source user in live by accident.
 */
import { chromium, type Browser, type Page } from 'playwright-core';

const LAUNCH_URL = 'https://clients.mindbodyonline.com/launch';
const SIGNIN_HOST = 'signin.mindbodyonline.com';
const SIGNED_IN_PATH = /\/ASP\/login_sel_loc\.asp$/i;
const REQUIRED = ['MINDBODY_SITE_ID', 'MINDBODY_SOURCE_NAME', 'MINDBODY_SOURCE_PASSWORD'] as const;

/** The sandbox site. Any other site needs a deliberate `--site <id>` before a password is typed. */
export const SANDBOX_SITE_ID = '-99';

export const USAGE = 'usage: mb-web-login [--headless] [--timeout <milliseconds>] [--site <id>]';

export interface LoginOptions {
  env: Record<string, string | undefined>;
  headless?: boolean;
  /** How long each page wait may take. Default 90 s. */
  timeoutMs?: number;
  /** An explicit non-sandbox site ID, from `--site`. Without it only `-99` is signed in. */
  site?: string;
  /** Output sink, one line per call. Defaults to stdout. */
  out?: (line: string) => void;
}

export type ParsedArgs = { headless: boolean; timeoutMs: number; site?: string } | { error: string };

/** The site the sign-in page says it is signing into, or null when the URL is not a sign-in URL. */
export function siteFromSigninUrl(url: string): string | null {
  let outer: URL;
  try {
    outer = new URL(url);
  } catch {
    return null;
  }
  if (outer.hostname !== SIGNIN_HOST) return null;
  const returnUrl = outer.searchParams.get('ReturnUrl');
  if (!returnUrl) return null;
  try {
    return new URL(returnUrl, 'https://placeholder.invalid').searchParams.get('subscriberId');
  } catch {
    return null;
  }
}

/** True when the page is the staff location chooser that a completed sign-in lands on. */
export function isSignedInUrl(url: string): boolean {
  try {
    return new URL(url).hostname === 'clients.mindbodyonline.com' && SIGNED_IN_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/**
 * The guard: whether the password may be typed for the site the sign-in page names. The site must
 * match MINDBODY_SITE_ID (what the launch search asked for), and be either the sandbox site or a
 * site the operator named explicitly with `--site`. Fails closed on a null or mismatched site.
 */
export function maySignIn(signinSite: string | null, siteId: string, confirmedSite?: string): boolean {
  if (signinSite === null || signinSite !== siteId) return false;
  return siteId === SANDBOX_SITE_ID || confirmedSite === siteId;
}

/** Parses the command line: `--headless`, `--timeout <ms>`, `--site <id>` and `--help` only. */
export function parseArgs(argv: string[]): ParsedArgs {
  let headless = false;
  let timeoutMs = 90_000;
  let site: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--headless') {
      headless = true;
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const value = arg.includes('=') ? arg.slice('--timeout='.length) : argv[++i];
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 5_000) {
        return { error: `--timeout needs a number of milliseconds (5000 or more), got "${value ?? ''}"` };
      }
      timeoutMs = parsed;
    } else if (arg === '--site' || arg.startsWith('--site=')) {
      const value = arg.includes('=') ? arg.slice('--site='.length) : argv[++i];
      if (!value) return { error: '--site needs a site ID, for example --site 12345' };
      site = value;
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  return site === undefined ? { headless, timeoutMs } : { headless, timeoutMs, site };
}

/** Removes the TrustArc cookie banner, whose overlay intercepts clicks on the launch page. */
async function dismissCookieBanner(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      for (const id of ['trustarc-banner-overlay', 'consent_blackbar']) document.getElementById(id)?.remove();
      for (const frame of Array.from(document.querySelectorAll("iframe[id^='trustarc']"))) frame.remove();
      document.body.style.removeProperty('overflow');
    })
    .catch(() => {});
}

/** Keeps a page's own words for a failure message, with any address or given value masked. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let safe = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<redacted-address>');
  for (const secret of secrets) {
    if (secret.length > 0) safe = safe.split(secret).join('<redacted>');
  }
  return safe;
}

/** The visible text of the page, collapsed and redacted, for failure messages. */
async function pageText(page: Page, secrets: readonly string[] = []): Promise<string> {
  const text = (await page.locator('body').innerText().catch(() => ''))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  return redact(text, secrets);
}

/** Polls until `done` answers true or the deadline passes. Returns whether it answered true. */
async function until(done: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return done();
}

/**
 * Signs in and returns the exit code. Prints one line per step and never echoes a credential,
 * the source user's email or any page text that could contain them.
 */
export async function runLogin(options: LoginOptions): Promise<number> {
  const { env } = options;
  const out = options.out ?? ((line: string) => console.log(line));
  const pass = (text: string) => out(`ok    ${text}`);
  const fail = (text: string, hint?: string) => {
    out(`FAIL  ${text}`);
    if (hint) out(`      ${hint}`);
  };
  const timeoutMs = options.timeoutMs ?? 90_000;

  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    fail(
      `missing environment variables: ${missing.join(' ')}`,
      'run through 1Password: op run --env-file ~/.config/mindbody/sandbox.env -- bun run scripts/mb-web-login.ts'
    );
    return 2;
  }
  const siteId = env.MINDBODY_SITE_ID!;
  const username = env.MINDBODY_SOURCE_NAME!;
  const password = env.MINDBODY_SOURCE_PASSWORD!;
  pass(`the three variables are set (${REQUIRED.join(', ')})`);

  // The values that must never reach stdout: the source name, its percent-encoded form (how an
  // address looks inside a URL) and the password. Every URL, title and page excerpt goes through
  // `safe`, because a failure message is the easiest place for one of them to escape.
  const secrets = [username, encodeURIComponent(username), password];
  const safe = (text: string): string => redact(text, secrets);

  // An explicit --site opts in to a non-sandbox site, but only when it is the site in use.
  const confirmedSite = options.site;
  if (confirmedSite !== undefined && confirmedSite !== siteId) {
    fail(
      `--site ${confirmedSite} does not match MINDBODY_SITE_ID ${siteId}: the credentials were not entered`,
      'drop --site for the sandbox, or point the environment at the site you mean'
    );
    return 2;
  }
  if (siteId !== SANDBOX_SITE_ID && confirmedSite === undefined) {
    fail(
      `site ${siteId} is not the sandbox: pass --site ${siteId} to sign in there deliberately`,
      `the sandbox is ${SANDBOX_SITE_ID}; the live site needs the owner's approval first`
    );
    return 2;
  }

  let browser: Browser | undefined;
  try {
    browser = await chromium.launch({
      channel: env.CHROME_CHANNEL || 'chrome',
      headless: options.headless ?? false,
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);

    // 1. The launch page, searched by site ID.
    await page.goto(LAUNCH_URL, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForTimeout(4_000);
    await dismissCookieBanner(page);
    pass(`opened ${LAUNCH_URL} (title: ${JSON.stringify(safe(await page.title().catch(() => '')))})`);

    const search = page.locator('input[type="text"]').first();
    if ((await search.count()) === 0) {
      fail('the launch page has no site search box', `page text: ${await pageText(page, secrets)}`);
      return 1;
    }
    await search.fill(siteId);
    await search.press('Enter');
    await page.waitForTimeout(5_000);
    await dismissCookieBanner(page);
    pass('searched the launch page for the site ID');

    // 2. One result, selected explicitly. More than one is ambiguous, so nothing is clicked.
    const select = page.getByRole('button', { name: /^select$/i });
    // Give a slow search a bounded chance to render before counting; a wait that finds nothing
    // fails closed to the "no site to select" branch below.
    await select.first().waitFor({ timeout: Math.min(timeoutMs, 15_000) }).catch(() => {});
    const count = await select.count();
    if (count === 0) {
      fail(
        'the launch page found no site to select',
        `page text: ${await pageText(page, secrets)}. If it says "an error occurred", rerun without --headless: ` +
          'Mindbody has refused the launch search from a headless browser (observed 2026-12-02).'
      );
      return 1;
    }
    if (count > 1) {
      fail(`${count} sites matched, so none was selected`, 'search a more specific term, then run again');
      return 1;
    }
    await select.click({ timeout: timeoutMs });
    pass('selected the only matching site');

    // 3. The sign-in page.
    const reachedSignin = await until(async () => siteFromSigninUrl(page.url()) !== null, timeoutMs);
    if (!reachedSignin) {
      fail(
        `the site did not open a sign-in page (at ${safe(page.url())})`,
        `page text: ${await pageText(page, secrets)}`
      );
      return 1;
    }
    const signinSite = siteFromSigninUrl(page.url());
    pass('the selected site opened its sign-in page');

    // 4. Refuse to type the password for any other site. This is the guard, not a formality.
    if (!maySignIn(signinSite, siteId, confirmedSite)) {
      fail(
        signinSite === siteId
          ? `site ${siteId} is not the sandbox: pass --site ${siteId} only if this sign-in is deliberate ` +
              '(the live site needs the owner first)'
          : `the sign-in page is for site ${signinSite}, not MINDBODY_SITE_ID: the credentials were not entered`,
        'check MINDBODY_SITE_ID, and do not continue on the live site by accident'
      );
      return 1;
    }
    pass('the sign-in page matches MINDBODY_SITE_ID: the credentials are safe to enter');

    // 5. Sign in. The value goes into the field and nowhere else.
    await page.waitForSelector('#username', { timeout: timeoutMs });
    await page.fill('#username', username);
    await page.fill('#password', password);
    await page.click('button[type="submit"], button:has-text("Sign In")');
    pass('submitted the source user credentials');

    // 6. Wait for the staff landing page. A person may be needed for MFA; say so once.
    let announcedMfa = false;
    const signedIn = await until(async () => {
      if (isSignedInUrl(page.url())) return true;
      if (!announcedMfa) {
        const text = (await pageText(page, secrets)).toLowerCase();
        if (/verification code|two-factor|authenticator|multifactor/.test(text)) {
          announcedMfa = true;
          out('note  an extra verification step is open: complete it in the browser window, still waiting');
        }
      }
      return false;
    }, timeoutMs);

    if (!signedIn) {
      const text = await pageText(page, secrets);
      if (/something's not working|error|invalid|incorrect|doesn't match|denied/i.test(text)) {
        fail(`the sign-in did not complete (at ${safe(page.url())})`, `page text: ${text}`);
      } else {
        fail(
          `the sign-in did not reach the staff page within ${Math.round(timeoutMs / 1000)} s ` +
            `(at ${safe(page.url())})`
        );
      }
      return 1;
    }

    pass(`the source user is signed in (landed on ${new URL(page.url()).pathname})`);
    out('');
    out('Verdict: signed in. The repair is server-side and needs no open browser: close it safely.');
    out('Next: re-run scripts/mb-auth-check.sh — POST /usertoken/issue should now answer 200.');
    return 0;
  } catch (error: unknown) {
    fail(safe(error instanceof Error ? error.message : String(error)));
    return 1;
  } finally {
    await browser?.close().catch(() => {});
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(USAGE);
    process.exit(0);
  }
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    console.error(parsed.error);
    console.error(USAGE);
    process.exit(2);
  }
  process.exit(
    await runLogin({
      env: process.env,
      headless: parsed.headless,
      timeoutMs: parsed.timeoutMs,
      site: parsed.site,
    })
  );
}
