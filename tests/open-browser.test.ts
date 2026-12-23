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

describe('openInDefaultBrowser on a platform with no known opener', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it('reports false without starting a process', async () => {
    Object.defineProperty(process, 'platform', { value: 'aix' });
    expect(await openInDefaultBrowser(LINK)).toBe(false);
  });
});
