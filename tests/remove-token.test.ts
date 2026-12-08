import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  EncryptedFileTokenStore,
  STORE_DIR_ENV,
  STORE_KEY_ENV,
  parseTokenStoreKey,
  type FileTokenStoreSettings,
} from '../src/api/fileTokenStore.js';
import type { StoredMindbodyToken } from '../src/api/tokenStore.js';
import { runTokenAdmin, type TokenAdminIO } from '../scripts/remove-token.ts';

const SCRIPT = resolve(__dirname, '../scripts/remove-token.ts');
const CALLER = 'alice@example.com';
const OTHER_CALLER = 'bob@example.com';
const MISSING_CALLER = 'carol@example.com';
const ALICE_EXPIRY = '2026-12-08T10:00:00.000Z';
const BOB_EXPIRY = '2026-12-09T11:30:00.000Z';

function newKey(): string {
  return randomBytes(32).toString('base64');
}

function settingsFor(directory: string, key: string): FileTokenStoreSettings {
  return { directory, key: parseTokenStoreKey(key) };
}

function storedToken(accessToken: string, expiresAt: string): StoredMindbodyToken {
  return {
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    expiresAt,
    subject: 'mindbody-user-1',
    siteId: '-99',
  };
}

function tokenFiles(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith('.token'));
}

function storeEnv(directory: string, key: string): NodeJS.ProcessEnv {
  return { [STORE_DIR_ENV]: directory, [STORE_KEY_ENV]: key };
}

interface Capture {
  io: TokenAdminIO;
  out: string[];
  err: string[];
  text: () => string;
}

function capture(): Capture {
  const out: string[] = [];
  const err: string[] = [];
  const io: TokenAdminIO = { out: (line) => out.push(line), err: (line) => err.push(line) };
  return { io, out, err, text: () => [...out, ...err].join('\n') };
}

function expectNoSecrets(text: string, secrets: string[]): void {
  for (const secret of secrets) expect(text).not.toContain(secret);
}

describe('remove-token operator script', () => {
  const directories: string[] = [];

  function tempDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), 'mindbody-remove-token-'));
    directories.push(directory);
    return directory;
  }

  afterEach(() => {
    while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
  });

  it("removes one caller's record and leaves the server treating that caller as unsigned", () => {
    const directory = tempDirectory();
    const key = newKey();
    const alice = storedToken('alice-access-token', ALICE_EXPIRY);
    const bob = storedToken('bob-access-token', BOB_EXPIRY);
    const store = new EncryptedFileTokenStore(settingsFor(directory, key));
    store.set(CALLER, alice);
    store.set(OTHER_CALLER, bob);

    const captured = capture();
    const code = runTokenAdmin([CALLER], captured.io, storeEnv(directory, key));

    expect(code).toBe(0);
    expect(captured.out.join('\n')).toContain('Removed 1');
    expect(captured.out.join('\n')).toContain(CALLER);
    expectNoSecrets(captured.text(), [alice.accessToken, alice.refreshToken, key]);

    const server = new EncryptedFileTokenStore(settingsFor(directory, key));
    expect(server.get(CALLER)).toBeUndefined();
    expect(server.get(OTHER_CALLER)).toEqual(bob);
    expect(tokenFiles(directory)).toHaveLength(1);
  });

  it('reports nothing found for a caller without a record and changes no record', () => {
    const directory = tempDirectory();
    const key = newKey();
    const alice = storedToken('alice-access-token', ALICE_EXPIRY);
    const bob = storedToken('bob-access-token', BOB_EXPIRY);
    const store = new EncryptedFileTokenStore(settingsFor(directory, key));
    store.set(CALLER, alice);
    store.set(OTHER_CALLER, bob);

    const captured = capture();
    const code = runTokenAdmin([MISSING_CALLER], captured.io, storeEnv(directory, key));

    expect(code).toBe(0);
    expect(captured.out.join('\n')).toContain('No stored token found');
    expect(captured.err).toEqual([]);

    const server = new EncryptedFileTokenStore(settingsFor(directory, key));
    expect(server.get(CALLER)).toEqual(alice);
    expect(server.get(OTHER_CALLER)).toEqual(bob);
    expect(tokenFiles(directory)).toHaveLength(2);
  });

  it('lists one line per caller with the email and expiry, and never a token', () => {
    const directory = tempDirectory();
    const key = newKey();
    const alice = storedToken('alice-access-token', ALICE_EXPIRY);
    const bob = storedToken('bob-access-token', BOB_EXPIRY);
    const store = new EncryptedFileTokenStore(settingsFor(directory, key));
    store.set(CALLER, alice);
    store.set(OTHER_CALLER, bob);

    const captured = capture();
    const code = runTokenAdmin(['--list'], captured.io, storeEnv(directory, key));

    expect(code).toBe(0);
    expect(captured.err).toEqual([]);
    expect(captured.out).toHaveLength(2);
    expect(captured.out[0]).toContain(CALLER);
    expect(captured.out[0]).toContain(ALICE_EXPIRY);
    expect(captured.out[1]).toContain(OTHER_CALLER);
    expect(captured.out[1]).toContain(BOB_EXPIRY);
    expectNoSecrets(captured.text(), [
      alice.accessToken,
      alice.refreshToken,
      bob.accessToken,
      bob.refreshToken,
      key,
    ]);
  });

  it('refuses a wrong key and removes nothing', () => {
    const directory = tempDirectory();
    const rightKey = newKey();
    const wrongKey = newKey();
    const alice = storedToken('alice-access-token', ALICE_EXPIRY);
    new EncryptedFileTokenStore(settingsFor(directory, rightKey)).set(CALLER, alice);

    const captured = capture();
    const code = runTokenAdmin([CALLER], captured.io, storeEnv(directory, wrongKey));

    expect(code).not.toBe(0);
    expect(captured.err.join('\n')).toContain('cannot be decrypted');
    expect(captured.out).toEqual([]);
    expectNoSecrets(captured.text(), [alice.accessToken, alice.refreshToken, rightKey, wrongKey]);
    expect(tokenFiles(directory)).toHaveLength(1);
    expect(new EncryptedFileTokenStore(settingsFor(directory, rightKey)).get(CALLER)).toEqual(alice);
  });

  it('lists nothing readable under a wrong key and exits non-zero without removing', () => {
    const directory = tempDirectory();
    const rightKey = newKey();
    const wrongKey = newKey();
    new EncryptedFileTokenStore(settingsFor(directory, rightKey)).set(CALLER, storedToken('alice-access-token', ALICE_EXPIRY));

    const captured = capture();
    const code = runTokenAdmin(['--list'], captured.io, storeEnv(directory, wrongKey));

    expect(code).not.toBe(0);
    expect(captured.out).toEqual([]);
    expect(captured.err.join('\n')).toContain('Unreadable record');
    expect(tokenFiles(directory)).toHaveLength(1);
  });

  it('prints usage and exits 2 without an email or the list option', () => {
    const captured = capture();
    expect(runTokenAdmin([], captured.io, storeEnv(tempDirectory(), newKey()))).toBe(2);
    expect(captured.err.join('\n')).toContain('usage:');
  });

  it('refuses missing or invalid store settings and names the setting', () => {
    const missingDirectory = capture();
    expect(runTokenAdmin([CALLER], missingDirectory.io, {})).not.toBe(0);
    expect(missingDirectory.err.join('\n')).toContain(STORE_DIR_ENV);

    const badKey = capture();
    expect(runTokenAdmin([CALLER], badKey.io, storeEnv(tempDirectory(), 'not-a-key'))).not.toBe(0);
    expect(badKey.err.join('\n')).toContain(STORE_KEY_ENV);
  });

  it('runs as a process: exit 0, one record removed, no token on stdout or stderr', async () => {
    const directory = tempDirectory();
    const key = newKey();
    const alice = storedToken('alice-access-token', ALICE_EXPIRY);
    new EncryptedFileTokenStore(settingsFor(directory, key)).set(CALLER, alice);

    const proc = Bun.spawn([process.execPath, 'run', SCRIPT, CALLER], {
      cwd: directory,
      env: { ...process.env, [STORE_DIR_ENV]: directory, [STORE_KEY_ENV]: key },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    expect(code).toBe(0);
    expect(stdout).toContain('Removed 1');
    expectNoSecrets(stdout + stderr, [alice.accessToken, alice.refreshToken, key]);
    expect(new EncryptedFileTokenStore(settingsFor(directory, key)).get(CALLER)).toBeUndefined();
  });

  it('exits non-zero from a real process when the key is wrong', async () => {
    const directory = tempDirectory();
    const rightKey = newKey();
    const wrongKey = newKey();
    const alice = storedToken('alice-access-token', ALICE_EXPIRY);
    new EncryptedFileTokenStore(settingsFor(directory, rightKey)).set(CALLER, alice);

    const proc = Bun.spawn([process.execPath, 'run', SCRIPT, CALLER], {
      cwd: directory,
      env: { ...process.env, [STORE_DIR_ENV]: directory, [STORE_KEY_ENV]: wrongKey },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    expect(code).not.toBe(0);
    expectNoSecrets(stdout + stderr, [alice.accessToken, alice.refreshToken, rightKey, wrongKey]);
    expect(tokenFiles(directory)).toHaveLength(1);
  });
});

describe('removal documentation', () => {
  it('tells the operator to revoke Cloudflare Access first, then remove the stored token', () => {
    const doc = readFileSync(resolve(__dirname, '../docs/RAILWAY.md'), 'utf8');
    const start = doc.indexOf('### Removing a person');
    expect(start).toBeGreaterThanOrEqual(0);
    const section = doc.slice(start);
    const access = section.indexOf('Cloudflare Access');
    const script = section.indexOf('remove-token.ts');
    expect(access).toBeGreaterThanOrEqual(0);
    expect(script).toBeGreaterThan(access);
  });
});
