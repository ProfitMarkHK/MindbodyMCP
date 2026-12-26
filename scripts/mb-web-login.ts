#!/usr/bin/env bun
import { chromium, type Browser, type Page } from 'playwright-core';

const LAUNCH_URL = 'https://clients.mindbodyonline.com/launch';
const SIGNIN_HOST = 'signin.mindbodyonline.com';
const SIGNED_IN_PATH = /\/ASP\/login_sel_loc\.asp$/i;
const REQUIRED = ['MINDBODY_SITE_ID', 'MINDBODY_SOURCE_NAME', 'MINDBODY_SOURCE_PASSWORD'] as const;
const DEFAULT_PAGE_WAIT_MS = 90_000;
const MIN_PAGE_WAIT_MS = 5_000;
const PAGE_EXCERPT_LENGTH = 300;
const SEARCH_RESULT_RENDER_WAIT_MS = 15_000;

export const SANDBOX_SITE_ID = '-99';

export const EXIT_SIGNED_IN = 0;
export const EXIT_FLOW_FAILED = 1;
export const EXIT_USAGE = 2;

export const USAGE = 'usage: mb-web-login [--headless] [--timeout <milliseconds>] [--site <id>]';

export const HELP = [
  USAGE,
  '',
  'Dev-only recovery for a 403 from POST /usertoken/issue: signs the source staff user in',
  "through Mindbody's web launch page (docs/LOCAL_DEV.md, \"Recovering a refused user token\").",
  '  op run --env-file ~/.config/mindbody/sandbox.env -- bun run scripts/mb-web-login.ts',
  '',
  'Reads MINDBODY_SITE_ID, MINDBODY_SOURCE_NAME and MINDBODY_SOURCE_PASSWORD. Drives the',
  'installed Chrome; set CHROME_CHANNEL to another Playwright channel if needed.',
  'A site other than -99 needs --site <id>. Each page wait defaults to 90000 ms.',
  '',
  'Exit codes:',
  `  ${EXIT_SIGNED_IN}  signed in`,
  `  ${EXIT_FLOW_FAILED}  the sign-in flow failed`,
  `  ${EXIT_USAGE}  usage problem or missing variable`,
].join('\n');

export interface LoginOptions {
  env: Record<string, string | undefined>;
  headless?: boolean;
  timeoutMs?: number;
  site?: string;
  out?: (line: string) => void;
}

export type ParsedArgs = { headless: boolean; timeoutMs: number; site?: string } | { error: string };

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

export function isSignedInUrl(url: string): boolean {
  try {
    return new URL(url).hostname === 'clients.mindbodyonline.com' && SIGNED_IN_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

export function maySignIn(signinSite: string | null, siteId: string, confirmedSite?: string): boolean {
  if (signinSite === null || signinSite !== siteId) return false;
  return siteId === SANDBOX_SITE_ID || confirmedSite === siteId;
}

export function parseArgs(argv: string[]): ParsedArgs {
  let headless = false;
  let timeoutMs = DEFAULT_PAGE_WAIT_MS;
  let site: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--headless') {
      headless = true;
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const value = arg.includes('=') ? arg.slice('--timeout='.length) : argv[++i];
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < MIN_PAGE_WAIT_MS) {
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

async function removeTrustArcBannerThatInterceptsClicks(page: Page): Promise<void> {
  await page
    .evaluate(() => {
      for (const id of ['trustarc-banner-overlay', 'consent_blackbar']) document.getElementById(id)?.remove();
      for (const frame of Array.from(document.querySelectorAll("iframe[id^='trustarc']"))) frame.remove();
      document.body.style.removeProperty('overflow');
    })
    .catch(() => {});
}

export function redact(text: string, secrets: readonly string[] = []): string {
  let safe = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<redacted-address>');
  for (const secret of secrets) {
    if (secret.length > 0) safe = safe.split(secret).join('<redacted>');
  }
  return safe;
}

export function redactedExcerpt(pageText: string, secrets: readonly string[] = []): string {
  const collapsed = redact(pageText, secrets).replace(/\s+/g, ' ').trim();
  return redact(collapsed, secrets).slice(0, PAGE_EXCERPT_LENGTH);
}

async function redactedPageText(page: Page, secrets: readonly string[] = []): Promise<string> {
  return redactedExcerpt(await page.locator('body').innerText().catch(() => ''), secrets);
}

async function pollUntil(done: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return done();
}

interface Report {
  line: (text: string) => void;
  pass: (text: string) => void;
  fail: (text: string, hint?: string) => void;
}

interface SignInFlow {
  page: Page;
  timeoutMs: number;
  report: Report;
  secretsNeverPrinted: readonly string[];
  safe: (text: string) => string;
}

function secretsNeverPrinted(username: string, password: string): string[] {
  return [username, encodeURIComponent(username), password];
}

function refuseSiteMismatchBeforeLaunch(siteId: string, confirmedSite: string | undefined, report: Report): boolean {
  if (confirmedSite !== undefined && confirmedSite !== siteId) {
    report.fail(
      `--site ${confirmedSite} does not match MINDBODY_SITE_ID ${siteId}: the credentials were not entered`,
      'drop --site for the sandbox, or point the environment at the site you mean'
    );
    return true;
  }
  if (siteId !== SANDBOX_SITE_ID && confirmedSite === undefined) {
    report.fail(
      `site ${siteId} is not the sandbox: pass --site ${siteId} to sign in there deliberately`,
      `the sandbox is ${SANDBOX_SITE_ID}; the live site needs the owner's approval first`
    );
    return true;
  }
  return false;
}

async function searchLaunchPageForSite(flow: SignInFlow, siteId: string): Promise<boolean> {
  const { page, timeoutMs, report, safe } = flow;
  await page.goto(LAUNCH_URL, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForTimeout(4_000);
  await removeTrustArcBannerThatInterceptsClicks(page);
  report.pass(`opened ${LAUNCH_URL} (title: ${JSON.stringify(safe(await page.title().catch(() => '')))})`);

  const search = page.locator('input[type="text"]').first();
  if ((await search.count()) === 0) {
    report.fail('the launch page has no site search box', `page text: ${await redactedPageText(page, flow.secretsNeverPrinted)}`);
    return false;
  }
  await search.fill(siteId);
  await search.press('Enter');
  await page.waitForTimeout(5_000);
  await removeTrustArcBannerThatInterceptsClicks(page);
  report.pass('searched the launch page for the site ID');
  return true;
}

async function selectTheOnlyMatchingSite(flow: SignInFlow): Promise<boolean> {
  const { page, timeoutMs, report } = flow;
  const select = page.getByRole('button', { name: /^select$/i });
  await select.first().waitFor({ timeout: Math.min(timeoutMs, SEARCH_RESULT_RENDER_WAIT_MS) }).catch(() => {});
  const count = await select.count();
  if (count === 0) {
    report.fail(
      'the launch page found no site to select',
      `page text: ${await redactedPageText(page, flow.secretsNeverPrinted)}. If it says "an error occurred", rerun without --headless: ` +
        'Mindbody has refused the launch search from a headless browser (observed 2026-12-02).'
    );
    return false;
  }
  if (count > 1) {
    report.fail(`${count} sites matched, so none was selected`, 'search a more specific term, then run again');
    return false;
  }
  await select.click({ timeout: timeoutMs });
  report.pass('selected the only matching site');
  return true;
}

async function waitForSigninPageSite(flow: SignInFlow): Promise<string | null | undefined> {
  const { page, timeoutMs, report, safe } = flow;
  const reachedSignin = await pollUntil(async () => siteFromSigninUrl(page.url()) !== null, timeoutMs);
  if (!reachedSignin) {
    report.fail(
      `the site did not open a sign-in page (at ${safe(page.url())})`,
      `page text: ${await redactedPageText(page, flow.secretsNeverPrinted)}`
    );
    return undefined;
  }
  report.pass('the selected site opened its sign-in page');
  return siteFromSigninUrl(page.url());
}

function refuseUnlessSigninPageIsForSite(
  signinSite: string | null,
  siteId: string,
  confirmedSite: string | undefined,
  report: Report
): boolean {
  if (!maySignIn(signinSite, siteId, confirmedSite)) {
    report.fail(
      signinSite === siteId
        ? `site ${siteId} is not the sandbox: pass --site ${siteId} only if this sign-in is deliberate ` +
            '(the live site needs the owner first)'
        : `the sign-in page is for site ${signinSite}, not MINDBODY_SITE_ID: the credentials were not entered`,
      'check MINDBODY_SITE_ID, and do not continue on the live site by accident'
    );
    return true;
  }
  report.pass('the sign-in page matches MINDBODY_SITE_ID: the credentials are safe to enter');
  return false;
}

async function typeCredentialsIntoSigninFields(flow: SignInFlow, username: string, password: string): Promise<void> {
  const { page, timeoutMs, report } = flow;
  await page.waitForSelector('#username', { timeout: timeoutMs });
  await page.fill('#username', username);
  await page.fill('#password', password);
  await page.click('button[type="submit"], button:has-text("Sign In")');
  report.pass('submitted the source user credentials');
}

async function waitForStaffLandingPageAnnouncingMfa(flow: SignInFlow): Promise<boolean> {
  const { page, timeoutMs, report, safe } = flow;
  let announcedMfa = false;
  const signedIn = await pollUntil(async () => {
    if (isSignedInUrl(page.url())) return true;
    if (!announcedMfa) {
      const text = (await redactedPageText(page, flow.secretsNeverPrinted)).toLowerCase();
      if (/verification code|two-factor|authenticator|multifactor/.test(text)) {
        announcedMfa = true;
        report.line('note  an extra verification step is open: complete it in the browser window, still waiting');
      }
    }
    return false;
  }, timeoutMs);

  if (!signedIn) {
    const text = await redactedPageText(page, flow.secretsNeverPrinted);
    if (/something's not working|error|invalid|incorrect|doesn't match|denied/i.test(text)) {
      report.fail(`the sign-in did not complete (at ${safe(page.url())})`, `page text: ${text}`);
    } else {
      report.fail(
        `the sign-in did not reach the staff page within ${Math.round(timeoutMs / 1000)} s ` +
          `(at ${safe(page.url())})`
      );
    }
    return false;
  }
  report.pass(`the source user is signed in (landed on ${new URL(page.url()).pathname})`);
  return true;
}

export async function runLogin(options: LoginOptions): Promise<number> {
  const { env } = options;
  const out = options.out ?? ((line: string) => console.log(line));
  const report: Report = {
    line: out,
    pass: (text) => out(`ok    ${text}`),
    fail: (text, hint) => {
      out(`FAIL  ${text}`);
      if (hint) out(`      ${hint}`);
    },
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_PAGE_WAIT_MS;

  const missing = REQUIRED.filter((name) => !env[name]);
  if (missing.length > 0) {
    report.fail(
      `missing environment variables: ${missing.join(' ')}`,
      'run through 1Password: op run --env-file ~/.config/mindbody/sandbox.env -- bun run scripts/mb-web-login.ts'
    );
    return EXIT_USAGE;
  }
  const siteId = env.MINDBODY_SITE_ID!;
  const username = env.MINDBODY_SOURCE_NAME!;
  const password = env.MINDBODY_SOURCE_PASSWORD!;
  report.pass(`the three variables are set (${REQUIRED.join(', ')})`);

  const secrets = secretsNeverPrinted(username, password);
  const safe = (text: string): string => redact(text, secrets);

  const confirmedSite = options.site;
  if (refuseSiteMismatchBeforeLaunch(siteId, confirmedSite, report)) return EXIT_USAGE;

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
    const flow: SignInFlow = { page, timeoutMs, report, secretsNeverPrinted: secrets, safe };

    if (!(await searchLaunchPageForSite(flow, siteId))) return EXIT_FLOW_FAILED;
    if (!(await selectTheOnlyMatchingSite(flow))) return EXIT_FLOW_FAILED;
    const signinSite = await waitForSigninPageSite(flow);
    if (signinSite === undefined) return EXIT_FLOW_FAILED;
    if (refuseUnlessSigninPageIsForSite(signinSite, siteId, confirmedSite, report)) return EXIT_FLOW_FAILED;
    await typeCredentialsIntoSigninFields(flow, username, password);
    if (!(await waitForStaffLandingPageAnnouncingMfa(flow))) return EXIT_FLOW_FAILED;

    out('');
    out('Verdict: signed in. The repair is server-side and needs no open browser: close it safely.');
    out('Next: re-run scripts/mb-auth-check.sh — POST /usertoken/issue should now answer 200.');
    return EXIT_SIGNED_IN;
  } catch (error: unknown) {
    report.fail(safe(error instanceof Error ? error.message : String(error)));
    return EXIT_FLOW_FAILED;
  } finally {
    await browser?.close().catch(() => {});
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(HELP);
    process.exit(EXIT_SIGNED_IN);
  }
  const parsed = parseArgs(argv);
  if ('error' in parsed) {
    console.error(parsed.error);
    console.error(USAGE);
    process.exit(EXIT_USAGE);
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
