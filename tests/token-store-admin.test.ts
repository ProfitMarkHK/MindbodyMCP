import { afterEach, describe, expect, it, setDefaultTimeout, spyOn } from 'bun:test';
import fs from 'node:fs';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { AUTH_SETUP_ENV, useRemoteOAuth, useSharedLogin } from './support/auth-setup.js';
import { MindbodyAuthError, mindbodyAuth } from '../src/api/auth.js';
import { runWithCaller } from '../src/api/callerContext.js';
import {
  EncryptedFileTokenStore,
  STORE_DIR_ENV,
  STORE_KEY_ENV,
  UnreadableTokenRecordError,
  parseTokenStoreKey,
  type FileTokenStoreSettings,
} from '../src/api/fileTokenStore.js';
import type { StoredMindbodyToken } from '../src/api/tokenStore.js';
import { USAGE, parseAdminArgs, runAdmin, type AdminContext } from '../scripts/token-store-admin.js';

setDefaultTimeout(30_000);

const CALLER = 'alice@example.com';
const OTHER_CALLER = 'bob@example.com';
const SCRIPT = resolve(__dirname, '../scripts/token-store-admin.ts');

function newKey(): string {
  return randomBytes(32).toString('base64');
}

function settingsFor(directory: string, key: string): FileTokenStoreSettings {
  return { directory, key: parseTokenStoreKey(key) };
}

function storedToken(accessToken: string, overrides: Partial<StoredMindbodyToken> = {}): StoredMindbodyToken {
  return {
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    subject: 'mindbody-user-1',
    siteId: '-99',
    clientId: 'mindbody-oauth-client-1',
    ...overrides,
  };
}

function tokenFiles(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith('.token'));
}

function snapshotFiles(directory: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(directory)
      .sort()
      .map((name) => [name, readFileSync(join(directory, name)).toString('hex')])
  );
}

function admin(directory: string, key: string, lines: string[] = []): AdminContext & { lines: string[] } {
  return { env: { [STORE_DIR_ENV]: directory, [STORE_KEY_ENV]: key }, out: (line) => lines.push(line), lines };
}

describe('token store admin', () => {
  const directories: string[] = [];

  function tempDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), 'mindbody-token-admin-'));
    directories.push(directory);
    return directory;
  }

  afterEach(() => {
    while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
  });

  it("removes one caller's record, says so, and a server reading the store afterwards treats that caller as unsigned", async () => {
    const directory = tempDirectory();
    const key = newKey();
    const store = new EncryptedFileTokenStore(settingsFor(directory, key));
    store.set(CALLER, storedToken('alice-access', { subject: 'staff-a' }));
    store.set(OTHER_CALLER, storedToken('bob-access', { subject: 'staff-b' }));
    const ctx = admin(directory, key);

    expect(runAdmin([CALLER], ctx)).toBe(0);
    expect(ctx.lines).toEqual([`removed 1 record for ${CALLER}`]);
    expect(tokenFiles(directory)).toHaveLength(1);

    const serverStore = new EncryptedFileTokenStore(settingsFor(directory, key));
    expect(serverStore.get(CALLER)).toBeUndefined();
    expect(serverStore.get(OTHER_CALLER)?.accessToken).toBe('bob-access');

    const previousSetup = Object.fromEntries(AUTH_SETUP_ENV.map((name) => [name, process.env[name]]));
    const previousKey = process.env.MINDBODY_API_KEY;
    try {
      useRemoteOAuth();
      process.env['MINDBODY_API_KEY'] = 'stub-api-key';
      const error = await runWithCaller({ caller: CALLER, tokens: serverStore }, () => mindbodyAuth.getAuthHeaders()).catch(
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(MindbodyAuthError);
      expect((error as Error).message).toContain('/oauth/start');
    } finally {
      useSharedLogin();
      for (const [name, value] of Object.entries(previousSetup)) if (value !== undefined) process.env[name] = value;
      if (previousKey === undefined) delete process.env.MINDBODY_API_KEY;
      else process.env.MINDBODY_API_KEY = previousKey;
    }
  });

  it('removes only that caller from a record shared by two callers', () => {
    const directory = tempDirectory();
    const key = newKey();
    const store = new EncryptedFileTokenStore(settingsFor(directory, key));
    const shared = storedToken('shared-access', { subject: 'staff-7' });
    store.set(CALLER, shared);
    store.set(OTHER_CALLER, { ...shared });
    const ctx = admin(directory, key);

    expect(runAdmin([CALLER], ctx)).toBe(0);
    expect(ctx.lines).toEqual([`removed 1 record for ${CALLER}`]);
    expect(tokenFiles(directory)).toHaveLength(1);

    const reopened = new EncryptedFileTokenStore(settingsFor(directory, key));
    expect(reopened.get(CALLER)).toBeUndefined();
    expect(reopened.get(OTHER_CALLER)).toEqual(shared);
  });

  it('B097: does not say a record was removed when its file could not be deleted', () => {
    const directory = tempDirectory();
    const key = newKey();
    new EncryptedFileTokenStore(settingsFor(directory, key)).set(CALLER, storedToken('alice-access'));
    const context = admin(directory, key);
    const realUnlink = fs.unlinkSync;
    const locked = spyOn(fs, 'unlinkSync').mockImplementation((file) => {
      if (String(file).endsWith('.token')) throw Object.assign(new Error('EPERM: not permitted'), { code: 'EPERM' });
      realUnlink(file);
    });
    try {
      expect(() => runAdmin([CALLER], context)).toThrow('could not be deleted (EPERM)');
    } finally {
      locked.mockRestore();
    }
    expect(context.lines).toEqual([]);
    expect(tokenFiles(directory)).toHaveLength(1);
  });

  it('reports nothing found for a caller with no record and changes no file', () => {
    const directory = tempDirectory();
    const key = newKey();
    new EncryptedFileTokenStore(settingsFor(directory, key)).set(OTHER_CALLER, storedToken('bob-access'));
    const before = snapshotFiles(directory);
    const ctx = admin(directory, key);

    expect(runAdmin([CALLER], ctx)).toBe(0);
    expect(ctx.lines).toEqual([`no record found for ${CALLER}`]);
    expect(snapshotFiles(directory)).toEqual(before);
  });

  it('lists one line per caller with the expiry and never a token', () => {
    const directory = tempDirectory();
    const key = newKey();
    const store = new EncryptedFileTokenStore(settingsFor(directory, key));
    const alice = storedToken('alice-secret-access', { expiresAt: '2026-12-14T10:00:00.000Z' });
    const bob = storedToken('bob-secret-access', {
      subject: 'staff-b',
      expiresAt: '2026-12-15T10:00:00.000Z',
    });
    store.set(CALLER, alice);
    store.set(OTHER_CALLER, bob);
    const ctx = admin(directory, key);

    expect(runAdmin(['--list'], ctx)).toBe(0);
    expect(ctx.lines).toEqual([
      `${CALLER}\t2026-12-14T10:00:00.000Z`,
      `${OTHER_CALLER}\t2026-12-15T10:00:00.000Z`,
    ]);
    const printed = ctx.lines.join('\n');
    for (const secret of [alice.accessToken, alice.refreshToken, bob.accessToken, bob.refreshToken]) {
      expect(printed).not.toContain(secret);
    }
  });

  it('refuses a wrong key and removes nothing', () => {
    const directory = tempDirectory();
    const key = newKey();
    new EncryptedFileTokenStore(settingsFor(directory, key)).set(CALLER, storedToken('alice-access'));
    const before = snapshotFiles(directory);

    expect(() => runAdmin([CALLER], admin(directory, newKey()))).toThrow(UnreadableTokenRecordError);
    expect(() => runAdmin(['--list'], admin(directory, newKey()))).toThrow(UnreadableTokenRecordError);
    expect(snapshotFiles(directory)).toEqual(before);
    expect(new EncryptedFileTokenStore(settingsFor(directory, key)).get(CALLER)?.accessToken).toBe('alice-access');
  });

  it('refuses an unreadable record and removes nothing, even when another record is readable', () => {
    const directory = tempDirectory();
    const key = newKey();
    const store = new EncryptedFileTokenStore(settingsFor(directory, key));
    store.set(CALLER, storedToken('alice-access', { subject: 'staff-a' }));
    store.set(OTHER_CALLER, storedToken('bob-access', { subject: 'staff-b' }));
    const victim = join(directory, tokenFiles(directory)[0]);
    writeFileSync(victim, readFileSync(victim).subarray(0, 10));
    const before = snapshotFiles(directory);

    expect(() => runAdmin([CALLER], admin(directory, key))).toThrow(UnreadableTokenRecordError);
    expect(snapshotFiles(directory)).toEqual(before);
  });

  it('prints the usage line and exits 2 for missing, extra or option-like arguments', () => {
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    const lines: string[] = [];
    const ctx: AdminContext = { env: {}, out: (line) => lines.push(line) };
    try {
      expect(runAdmin([], ctx)).toBe(2);
      expect(runAdmin([CALLER, OTHER_CALLER], ctx)).toBe(2);
      expect(runAdmin(['--other'], ctx)).toBe(2);
      expect(runAdmin(['--list', CALLER], ctx)).toBe(2);
      expect(errors.mock.calls.map((call) => call.join(' '))).toEqual([USAGE, USAGE, USAGE, USAGE]);
    } finally {
      errors.mockRestore();
    }
    expect(lines).toEqual([]);
    expect(parseAdminArgs(['--list'])).toEqual({ list: true });
    expect(parseAdminArgs([CALLER])).toEqual({ list: false, caller: CALLER });
  });

  it('names the setting when the store directory or key is missing', () => {
    expect(() => runAdmin(['--list'], { env: {}, out: () => {} })).toThrow(STORE_DIR_ENV);
    expect(() =>
      runAdmin(['--list'], { env: { [STORE_DIR_ENV]: tempDirectory() }, out: () => {} })
    ).toThrow(STORE_KEY_ENV);
  });

  it('exits non-zero from the command line on a wrong key, printing no token', async () => {
    const directory = tempDirectory();
    const key = newKey();
    new EncryptedFileTokenStore(settingsFor(directory, key)).set(CALLER, storedToken('alice-access'));
    const before = snapshotFiles(directory);

    const proc = Bun.spawn([process.execPath, 'run', SCRIPT, CALLER], {
      cwd: resolve(__dirname, '..'),
      env: { ...process.env, [STORE_DIR_ENV]: directory, [STORE_KEY_ENV]: newKey() },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);

    expect(exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(STORE_KEY_ENV);
    expect(stderr).not.toContain('alice-access');
    expect(snapshotFiles(directory)).toEqual(before);
  }, 30_000);
});
