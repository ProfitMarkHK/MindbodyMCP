import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const MODULE = resolve(__dirname, '../src/packageVersion.ts');

describe('B116: the version the server reports', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'package-version-'));
    mkdirSync(join(root, 'src'));
    copyFileSync(MODULE, join(root, 'src', 'packageVersion.ts'));
    writeFileSync(join(root, 'src', 'print.ts'), "import { PACKAGE_VERSION } from './packageVersion.ts';\nconsole.log(PACKAGE_VERSION);\n");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function report(): { stdout: string; stderrLines: string[] } {
    const result = Bun.spawnSync([process.execPath, 'run', join(root, 'src', 'print.ts')], { cwd: tmpdir() });
    return { stdout: result.stdout.toString().trim(), stderrLines: result.stderr.toString().split('\n').filter(Boolean) };
  }

  it('comes from package.json, with no warning', () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '7.8.9' }));
    expect(report()).toEqual({ stdout: '7.8.9', stderrLines: [] });
  });

  it('is unknown, with one warning on stderr and none on stdout, when no manifest can be read', () => {
    expect(report()).toEqual({ stdout: 'unknown', stderrLines: [expect.stringContaining('WARNING')] });
  });
});
