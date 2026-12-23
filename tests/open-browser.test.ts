import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openInDefaultBrowser } from '../src/utils/openBrowser.js';

const LINK = "https://signin.example.com/authorize?a=1&b=$(touch x)&c='quoted'";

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
    for (let tries = 0; tries < 100 && !existsSync(received); tries += 1) await Bun.sleep(50);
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
    writeFileSync(
      script,
      `import { renameSync, writeFileSync } from 'node:fs';
const [target, ...rest] = process.argv.slice(2);
writeFileSync(target + '.part', JSON.stringify(rest));
renameSync(target + '.part', target);
`
    );
    expect(await openInDefaultBrowser(LINK, [process.execPath, script, received])).toBe(true);
    for (let tries = 0; tries < 80 && !existsSync(received); tries += 1) await Bun.sleep(50);
    expect(JSON.parse(readFileSync(received, 'utf8'))).toEqual([LINK]);
  });

  it('reports false when the opener is not installed', async () => {
    expect(await openInDefaultBrowser(LINK, [join(dir, 'missing-opener')])).toBe(false);
  });
});
