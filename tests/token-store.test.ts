import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { AUTH_MODE_ENV } from '../src/api/authMode.js';
import { MindbodyAuthError, mindbodyAuth } from '../src/api/auth.js';
import { runWithCaller } from '../src/api/callerContext.js';
import { MindbodyApiClient } from '../src/api/client.js';
import {
  EncryptedFileTokenStore,
  STORE_DIR_ENV,
  STORE_KEY_ENV,
  parseTokenStoreKey,
  tokenStoreSettingsForAuthMode,
  type FileTokenStoreSettings,
} from '../src/api/fileTokenStore.js';
import type { StoredMindbodyToken } from '../src/api/tokenStore.js';
import { getClientAccountBalancesTool } from '../src/tools/clientAccount.js';
import { buildStubEnv } from './support/mindbody-stub.js';

const CALLER = 'alice@example.com';
const OTHER_CALLER = 'bob@example.com';
const MANAGED_ENV = [AUTH_MODE_ENV, 'MINDBODY_API_KEY', 'MINDBODY_SITE_ID', 'MINDBODY_SOURCE_NAME', 'MINDBODY_SOURCE_PASSWORD'] as const;

function snapshotEnv(): Record<string, string | undefined> {
  return Object.fromEntries(MANAGED_ENV.map((key) => [key, process.env[key]]));
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function newKey(): string {
  return randomBytes(32).toString('base64');
}

function settingsFor(directory: string, key: string = newKey()): FileTokenStoreSettings {
  return { directory, key: parseTokenStoreKey(key) };
}

function storedToken(accessToken: string): StoredMindbodyToken {
  return {
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    subject: 'mindbody-user-1',
    siteId: '-99',
  };
}

function tokenFiles(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith('.token'));
}

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
}

async function startRecorder(): Promise<{ url: string; requests: RecordedRequest[]; stop: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method ?? '', path: (req.url ?? '').split('?')[0], authorization: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ Clients: [], PaginationResponse: { TotalResults: 0 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('encrypted file token store', () => {
  const directories: string[] = [];

  function tempDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), 'mindbody-token-store-'));
    directories.push(directory);
    return directory;
  }

  afterEach(() => {
    while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
  });

  it('reads a record back from a new store instance and keeps every plaintext out of the file', () => {
    const directory = tempDirectory();
    const key = newKey();
    const token = storedToken('super-secret-access-token');

    new EncryptedFileTokenStore(settingsFor(directory, key)).set(CALLER, token);

    const reopened = new EncryptedFileTokenStore(settingsFor(directory, key));
    expect(reopened.get(CALLER)).toEqual(token);

    const files = tokenFiles(directory);
    expect(files).toHaveLength(1);
    expect(files[0]).not.toContain('alice');
    const bytes = readFileSync(join(directory, files[0]));
    for (const plaintext of [token.accessToken, token.refreshToken, CALLER]) {
      expect(bytes.includes(Buffer.from(plaintext)), plaintext).toBe(false);
    }

    expect(reopened.delete(CALLER)).toBe(true);
    expect(reopened.get(CALLER)).toBeUndefined();
    expect(reopened.delete(CALLER)).toBe(false);
  });

  it('treats a truncated or one-byte-altered record as absent and removes it', () => {
    const directory = tempDirectory();
    const store = new EncryptedFileTokenStore(settingsFor(directory));
    store.set(CALLER, storedToken('first-access'));

    const file = join(directory, tokenFiles(directory)[0]);
    const original = readFileSync(file);
    writeFileSync(file, original.subarray(0, original.length - 1));
    expect(store.get(CALLER)).toBeUndefined();
    expect(tokenFiles(directory)).toEqual([]);

    store.set(CALLER, storedToken('second-access'));
    const alteredFile = join(directory, tokenFiles(directory)[0]);
    const altered = Buffer.from(readFileSync(alteredFile));
    altered[altered.length - 1] ^= 0x01;
    writeFileSync(alteredFile, altered);
    expect(store.get(CALLER)).toBeUndefined();
    expect(tokenFiles(directory)).toEqual([]);
  });

  it('leaves the previous record readable when a write is interrupted before the rename', () => {
    const directory = tempDirectory();
    const store = new EncryptedFileTokenStore(settingsFor(directory));
    const first = storedToken('first-access');
    store.set(CALLER, first);

    const rename = spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('interrupted before rename');
    });
    try {
      expect(() => store.set(CALLER, storedToken('second-access'))).toThrow(/interrupted before rename/);
    } finally {
      rename.mockRestore();
    }

    expect(store.get(CALLER)).toEqual(first);
    expect(readdirSync(directory).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    store.set(CALLER, storedToken('second-access'));
    expect(store.get(CALLER)?.accessToken).toBe('second-access');
  });

  it('binds a record to its caller: a file moved to another caller is absent and removed', () => {
    const directory = tempDirectory();
    const store = new EncryptedFileTokenStore(settingsFor(directory));
    store.set(CALLER, storedToken('alice-access'));

    const aliceFile = join(directory, tokenFiles(directory)[0]);
    const bobFile = join(directory, createHash('sha256').update(OTHER_CALLER, 'utf8').digest('hex') + '.token');
    renameSync(aliceFile, bobFile);

    expect(store.get(OTHER_CALLER)).toBeUndefined();
    expect(tokenFiles(directory)).toEqual([]);
  });

  it('does not read the settings in shared mode', () => {
    const directory = join(tempDirectory(), 'never-created');
    const settings = tokenStoreSettingsForAuthMode('shared', {
      [STORE_DIR_ENV]: directory,
      [STORE_KEY_ENV]: 'not-a-key',
    });
    expect(settings).toBeUndefined();
    expect(existsSync(directory)).toBe(false);
  });

  it('refuses a key that is not exactly 32 bytes', () => {
    expect(() => parseTokenStoreKey(Buffer.from('short').toString('base64'))).toThrow(STORE_KEY_ENV);
    expect(() => parseTokenStoreKey(newKey())).not.toThrow();
  });
});

describe('encrypted file token store with the auth layer', () => {
  const directories: string[] = [];
  let envSnapshot: Record<string, string | undefined>;

  function tempDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), 'mindbody-token-store-auth-'));
    directories.push(directory);
    return directory;
  }

  beforeEach(() => {
    envSnapshot = snapshotEnv();
    process.env[AUTH_MODE_ENV] = 'per-user';
    process.env['MINDBODY_API_KEY'] = 'stub-api-key';
    process.env.MINDBODY_SITE_ID = '-99';
    delete process.env.MINDBODY_SOURCE_NAME;
    delete process.env.MINDBODY_SOURCE_PASSWORD;
    mindbodyAuth.resetTokenState();
  });

  afterEach(() => {
    restoreEnv(envSnapshot);
    mindbodyAuth.resetTokenState();
    while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
  });

  it('a rotated key signs the caller out: the record is removed and the sign-in message is returned', async () => {
    const directory = tempDirectory();
    new EncryptedFileTokenStore(settingsFor(directory, newKey())).set(CALLER, storedToken('old-access'));

    const rotated = new EncryptedFileTokenStore(settingsFor(directory, newKey()));
    expect(rotated.get(CALLER)).toBeUndefined();
    expect(tokenFiles(directory)).toEqual([]);

    const error = await runWithCaller({ caller: CALLER, tokens: rotated }, () =>
      mindbodyAuth.getAuthHeaders()
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(MindbodyAuthError);
    expect((error as Error).message).toContain('/oauth/start');
    expect(rotated.get(CALLER)).toBeUndefined();
  });

  it('a record written by one process is read by a new one and sent by a tool call', async () => {
    const directory = tempDirectory();
    const key = newKey();
    const token = storedToken('cross-process-access');
    const writer = resolve(__dirname, './support/token-store-writer.ts');

    const proc = Bun.spawn([process.execPath, 'run', writer], {
      cwd: directory,
      env: {
        ...process.env,
        [STORE_DIR_ENV]: directory,
        [STORE_KEY_ENV]: key,
        TOKEN_STORE_CALLER: CALLER,
        TOKEN_STORE_TOKEN: JSON.stringify(token),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect(exitCode, stderr).toBe(0);

    const store = new EncryptedFileTokenStore(settingsFor(directory, key));
    expect(store.get(CALLER)).toEqual(token);

    const recorder = await startRecorder();
    try {
      const client = new MindbodyApiClient({ apiUrl: recorder.url, readOnly: false });
      await runWithCaller({ caller: CALLER, tokens: store }, () => getClientAccountBalancesTool('1', client));
      expect(recorder.requests).toHaveLength(1);
      expect(recorder.requests[0].authorization).toBe(`Bearer ${token.accessToken}`);
    } finally {
      await recorder.stop();
    }
  });
});

describe('startup refuses missing or invalid token store settings in per-user mode', () => {
  const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
  const BUN_BINARY = process.execPath;
  let scratchDir: string;
  let blockedPath: string;
  const validKey = newKey();

  beforeAll(() => {
    scratchDir = mkdtempSync(join(tmpdir(), 'mindbody-token-store-startup-'));
    blockedPath = join(scratchDir, 'not-a-directory');
    writeFileSync(blockedPath, '');
  });

  afterAll(() => {
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  });

  const cases: Array<{
    title: string;
    env: (scratch: string, blocked: string) => Record<string, string>;
    expected: string;
  }> = [
    {
      title: 'the directory is unset',
      env: () => ({ [STORE_KEY_ENV]: validKey }),
      expected: STORE_DIR_ENV,
    },
    {
      title: 'the key is unset',
      env: (scratch) => ({ [STORE_DIR_ENV]: scratch }),
      expected: STORE_KEY_ENV,
    },
    {
      title: 'the key does not decode to 32 bytes',
      env: (scratch) => ({
        [STORE_DIR_ENV]: scratch,
        [STORE_KEY_ENV]: Buffer.from('short').toString('base64'),
      }),
      expected: STORE_KEY_ENV,
    },
    {
      title: 'the directory is not writable',
      env: (_scratch, blocked) => ({ [STORE_DIR_ENV]: blocked, [STORE_KEY_ENV]: validKey }),
      expected: STORE_DIR_ENV,
    },
  ];

  for (const testCase of cases) {
    it(`exits non-zero and names the setting when ${testCase.title}`, async () => {
      const env: Record<string, string> = {
        ...buildStubEnv({ apiUrl: 'http://127.0.0.1:1', scratchDir }),
        [AUTH_MODE_ENV]: 'per-user',
        ...testCase.env(scratchDir, blockedPath),
      };

      const proc = Bun.spawn([BUN_BINARY, 'run', SERVER_ENTRY, '--transport', 'http'], {
        cwd: scratchDir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const [exitCode, stderr, stdout] = await Promise.all([
        proc.exited,
        new Response(proc.stderr).text(),
        new Response(proc.stdout).text(),
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).toContain(testCase.expected);
      expect(stdout).toBe('');
    }, 30_000);
  }
});
