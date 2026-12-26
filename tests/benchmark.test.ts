import { afterAll, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const BENCHMARK = resolve(import.meta.dir, 'benchmark.ts');
const SLOW_IMPORT_MS = 1_500;
const scratch = mkdtempSync(join(tmpdir(), 'mindbody-benchmark-'));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function runWithSlowDotenvAndNoCredentials(): string {
  const preload = join(scratch, 'slow-dotenv.ts');
  writeFileSync(
    preload,
    `Bun.plugin({
      name: 'slow-dotenv',
      setup(build) {
        build.module('dotenv', () => {
          Bun.sleepSync(${SLOW_IMPORT_MS});
          return { exports: { default: { config() {} } }, loader: 'object' };
        });
      },
    });`
  );
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MINDBODY_')));
  const run = spawnSync(process.execPath, ['--preload', preload, BENCHMARK], { cwd: scratch, env, encoding: 'utf8' });
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
}

describe('bun run benchmark', () => {
  it('counts a slow dependency import in the total, and makes no API call without credentials', () => {
    const output = runWithSlowDotenvAndNoCredentials();
    const total = Number(output.match(/Total[^:\n]*: ([\d.]+)ms/)?.[1]);
    expect(total).toBeGreaterThanOrEqual(SLOW_IMPORT_MS);
    expect(output).not.toContain('Testing API call');
  }, 30_000);
});
