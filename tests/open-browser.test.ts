import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openInDefaultBrowser } from '../src/utils/openBrowser.js';

const LINK = "https://signin.example.com/authorize?a=1&b=$(touch x)&c='quoted'";

const RECORD_ARGUMENTS = `import { renameSync, writeFileSync } from 'node:fs';
const [target, ...rest] = process.argv.slice(2);
writeFileSync(target + '.part', JSON.stringify(rest));
renameSync(target + '.part', target);
`;

async function waitForFile(path: string, tries: number): Promise<void> {
  for (let tried = 0; tried < tries && !existsSync(path); tried += 1) await Bun.sleep(50);
}

describe.skipIf(process.platform === 'win32')('openInDefaultBrowser', () => {
  const originalPath = process.env.PATH;
  let bin: string;

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), 'mindbody-open-'));
    process.env.PATH = bin;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    rmSync(bin, { recursive: true, force: true });
  });

  it('hands the whole link to the system opener as one argument, with no shell', async () => {
    const received = join(bin, 'received');
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$#" "$1" > '${received}.part'\n/bin/mv '${received}.part' '${received}'\n`, { mode: 0o755 });
    }
    expect(await openInDefaultBrowser(LINK)).toBe(true);
    await waitForFile(received, 100);
    expect(readFileSync(received, 'utf8')).toBe(`1\n${LINK}\n`);
  });

  it('reports false when the system has no opener', async () => {
    expect(await openInDefaultBrowser(LINK)).toBe(false);
  });
});

describe('openInDefaultBrowser with a stand-in opener', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mindbody-open-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('hands the whole link to the opener after its own arguments, on every platform', async () => {
    const received = join(dir, 'received');
    const script = join(dir, 'opener.mjs');
    writeFileSync(script, RECORD_ARGUMENTS);
    expect(await openInDefaultBrowser(LINK, [process.execPath, script, received])).toBe(true);
    await waitForFile(received, 80);
    expect(JSON.parse(readFileSync(received, 'utf8'))).toEqual([LINK]);
  });

  it('reports false when the opener is not installed', async () => {
    expect(await openInDefaultBrowser(LINK, [join(dir, 'missing-opener')])).toBe(false);
  });
});

describe.skipIf(process.platform !== 'win32')('openInDefaultBrowser through the real Windows link handler', () => {
  const scheme = `mindbody-test-${randomUUID()}`;
  const schemeKey = `HKCU\\Software\\Classes\\${scheme}`;
  let dir: string;
  let received: string;

  function reg(...args: string[]): void {
    const result = spawnSync('reg.exe', args, { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`reg ${args[0]} failed: ${result.stderr}`);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mindbody open '));
    received = join(dir, 'received');
    const script = join(dir, 'handler.mjs');
    writeFileSync(script, RECORD_ARGUMENTS);
    reg('add', schemeKey, '/v', 'URL Protocol', '/d', '', '/f');
    reg('add', `${schemeKey}\\shell\\open\\command`, '/ve', '/d', `"${process.execPath}" "${script}" "${received}" "%1"`, '/f');
  });

  afterEach(() => {
    reg('delete', schemeKey, '/f');
    rmSync(dir, { recursive: true, force: true });
  });

  const signInQuery = new URLSearchParams({
    response_type: 'code id_token',
    redirect_uri: 'https://127.0.0.1:8787/callback',
    scope: 'email profile openid offline_access',
    state: 's'.repeat(1500),
  });

  it.each([
    ['a long sign-in link', `${scheme}://signin/authorize?${signInQuery}`],
    ['shell characters', `${scheme}://signin/a?a=1&b=$(x)&c='q'&d=%PATH%&e=%20`],
  ])('delivers %s whole and as one argument', async (_name, link) => {
    expect(await openInDefaultBrowser(link)).toBe(true);
    await waitForFile(received, 400);
    expect(JSON.parse(readFileSync(received, 'utf8'))).toEqual([link]);
  }, 30_000);
});
