import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from 'bun:test';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { AUTH_SETUP_ENV, REMOTE_OAUTH_ENV, REMOTE_SERVER_ENV, useRemoteOAuth } from './support/auth-setup.js';
import { MindbodyAuthError, mindbodyAuth } from '../src/api/auth.js';
import { runWithCaller } from '../src/api/callerContext.js';
import {
  EncryptedFileTokenStore,
  OAUTH_CLIENT_ID_ENV,
  STORE_DIR_ENV,
  STORE_KEY_ENV,
  parseTokenStoreKey,
  tokenRecordKey,
  tokenStoreSettingsForAuthSetup,
  type FileTokenStoreSettings,
} from '../src/api/fileTokenStore.js';
import type { StoredMindbodyToken } from '../src/api/tokenStore.js';
import { buildStubEnv } from './support/mindbody-stub.js';

setDefaultTimeout(30_000);

const CALLER = 'alice@example.com';
const OTHER_CALLER = 'bob@example.com';
const THIRD_CALLER = 'carol@example.com';
const MANAGED_ENV = [
  ...AUTH_SETUP_ENV,
  'MINDBODY_API_KEY',
  'MINDBODY_SITE_ID',
  'MINDBODY_SOURCE_NAME',
  'MINDBODY_SOURCE_PASSWORD',
] as const;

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

function settingsFor(
  directory: string,
  key: string = newKey(),
  extra: Pick<FileTokenStoreSettings, 'siteId' | 'clientId'> = {}
): FileTokenStoreSettings {
  return { directory, key: parseTokenStoreKey(key), ...extra };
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
    res.end(JSON.stringify({ Clients: [{ Id: '1', AccountBalance: 0 }], PaginationResponse: { TotalResults: 1 } }));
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
    for (const plaintext of [token.accessToken, token.refreshToken, CALLER, token.subject, token.clientId]) {
      expect(bytes.includes(Buffer.from(plaintext)), plaintext).toBe(false);
    }

    expect(reopened.delete(CALLER)).toBe(true);
    expect(reopened.get(CALLER)).toBeUndefined();
    expect(reopened.delete(CALLER)).toBe(false);
  });

  it('writes a fresh nonce, so the same record encrypts differently every time', () => {
    const directory = tempDirectory();
    const store = new EncryptedFileTokenStore(settingsFor(directory));
    const token = storedToken('same-access');

    store.set(CALLER, token);
    const first = readFileSync(join(directory, tokenFiles(directory)[0]));
    store.set(CALLER, token);
    const second = readFileSync(join(directory, tokenFiles(directory)[0]));

    expect(second.equals(first)).toBe(false);
    expect(store.get(CALLER)).toEqual(token);
  });

  it('keeps one file per (site, sub): a shared staff login shares a record, another site gets its own', () => {
    const directory = tempDirectory();
    const store = new EncryptedFileTokenStore(settingsFor(directory));
    const shared = storedToken('shared-access', { subject: 'staff-7', siteId: '-99' });

    store.set(CALLER, shared);
    store.set(OTHER_CALLER, { ...shared });
    expect(tokenFiles(directory)).toHaveLength(1);
    expect(store.get(CALLER)).toEqual(shared);
    expect(store.get(OTHER_CALLER)).toEqual(shared);

    store.set(THIRD_CALLER, storedToken('other-site-access', { subject: 'staff-7', siteId: '1' }));
    expect(tokenFiles(directory)).toHaveLength(2);
    expect(store.get(THIRD_CALLER)?.siteId).toBe('1');
  });

  it('replaces the old record when a caller signs in again with another staff login', () => {
    const directory = tempDirectory();
    const store = new EncryptedFileTokenStore(settingsFor(directory));

    store.set(CALLER, storedToken('first-access', { subject: 'staff-a' }));
    store.set(CALLER, storedToken('second-access', { subject: 'staff-b' }));

    expect(tokenFiles(directory)).toHaveLength(1);
    expect(store.get(CALLER)?.accessToken).toBe('second-access');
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

  it('removes a record moved to another (site, sub) name instead of serving it', () => {
    const directory = tempDirectory();
    const store = new EncryptedFileTokenStore(settingsFor(directory));
    store.set(CALLER, storedToken('alice-access', { subject: 'staff-a' }));

    const file = join(directory, tokenFiles(directory)[0]);
    const moved = join(
      directory,
      createHash('sha256').update(tokenRecordKey('-99', 'staff-b'), 'utf8').digest('hex') + '.token'
    );
    renameSync(file, moved);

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

  it('keeps the other callers of a shared record when one is deleted', () => {
    const directory = tempDirectory();
    const store = new EncryptedFileTokenStore(settingsFor(directory));
    const token = storedToken('shared-access');
    store.set(CALLER, token);
    store.set(OTHER_CALLER, token);

    expect(store.delete(CALLER)).toBe(true);
    expect(store.get(CALLER)).toBeUndefined();
    expect(store.get(OTHER_CALLER)).toEqual(token);

    expect(store.delete(OTHER_CALLER)).toBe(true);
    expect(tokenFiles(directory)).toEqual([]);
  });

  it('drops one unreadable record without hiding another caller\'s record', () => {
    const directory = tempDirectory();
    const key = newKey();
    const store = new EncryptedFileTokenStore(settingsFor(directory, key));
    store.set(CALLER, storedToken('alice-access', { subject: 'staff-a' }));
    store.set(OTHER_CALLER, storedToken('bob-access', { subject: 'staff-b' }));

    const victim = join(directory, tokenFiles(directory)[0]);
    writeFileSync(victim, readFileSync(victim).subarray(0, 10));

    const reopened = new EncryptedFileTokenStore(settingsFor(directory, key));
    expect(reopened.get(CALLER) ?? reopened.get(OTHER_CALLER)).toBeDefined();
    expect(reopened.get(CALLER) ?? reopened.get(OTHER_CALLER)).toBeDefined();
    expect(tokenFiles(directory)).toHaveLength(1);
  });

  describe('B096: a record file that cannot be read is kept', () => {
    const failReadsOf = (isVictim: (file: string) => boolean, code = 'EIO') => {
      const realRead = fs.readFileSync;
      return spyOn(fs, 'readFileSync').mockImplementation(((file: string, ...rest: unknown[]) => {
        if (isVictim(String(file))) throw Object.assign(new Error(`${code}: read failed`), { code });
        return (realRead as (...args: unknown[]) => unknown)(file, ...rest);
      }) as typeof fs.readFileSync);
    };
    const isRecord = (file: string) => file.endsWith('.token');
    let logged: ReturnType<typeof spyOn>;

    beforeEach(() => {
      logged = spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      logged.mockRestore();
    });

    it('serves no token while the read fails, says why once, and serves both callers again afterwards', () => {
      const directory = tempDirectory();
      const store = new EncryptedFileTokenStore(settingsFor(directory));
      const token = storedToken('shared-access');
      store.set(CALLER, token);
      store.set(OTHER_CALLER, token);

      const failing = failReadsOf(isRecord, 'EMFILE');
      try {
        expect(store.get(CALLER)).toBeUndefined();
        expect(store.get(CALLER)).toBeUndefined();
      } finally {
        failing.mockRestore();
      }

      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0][0])).toContain('EMFILE');
      expect(String(logged.mock.calls[0][0])).not.toContain('shared-access');
      expect(store.get(CALLER)).toEqual(token);
      expect(store.get(OTHER_CALLER)).toEqual(token);
    });

    it('keeps every record when a new process cannot read them while scanning', () => {
      const directory = tempDirectory();
      const key = newKey();
      const store = new EncryptedFileTokenStore(settingsFor(directory, key));
      store.set(CALLER, storedToken('alice-access', { subject: 'staff-a' }));
      store.set(OTHER_CALLER, storedToken('bob-access', { subject: 'staff-b' }));

      const reopened = new EncryptedFileTokenStore(settingsFor(directory, key));
      const failing = failReadsOf(isRecord);
      try {
        expect(reopened.get(CALLER)).toBeUndefined();
      } finally {
        failing.mockRestore();
      }

      expect(tokenFiles(directory)).toHaveLength(2);
      expect(reopened.get(CALLER)?.accessToken).toBe('alice-access');
      expect(reopened.get(OTHER_CALLER)?.accessToken).toBe('bob-access');
    });

    it('serves a readable record while another caller\'s cannot be read', () => {
      const directory = tempDirectory();
      const key = newKey();
      const store = new EncryptedFileTokenStore(settingsFor(directory, key));
      store.set(CALLER, storedToken('alice-access', { subject: 'staff-a' }));
      const aliceFile = tokenFiles(directory)[0];
      store.set(OTHER_CALLER, storedToken('bob-access', { subject: 'staff-b' }));

      const failing = failReadsOf((file) => file.endsWith(aliceFile));
      try {
        expect(new EncryptedFileTokenStore(settingsFor(directory, key)).get(OTHER_CALLER)?.accessToken).toBe('bob-access');
      } finally {
        failing.mockRestore();
      }
      expect(tokenFiles(directory)).toHaveLength(2);
    });

    it('refuses to sign out or to store a sign-in over a record it cannot read, and changes nothing', () => {
      const directory = tempDirectory();
      const key = newKey();
      const token = storedToken('shared-access');
      const store = new EncryptedFileTokenStore(settingsFor(directory, key));
      store.set(CALLER, token);
      store.set(OTHER_CALLER, token);

      for (const subject of [store, new EncryptedFileTokenStore(settingsFor(directory, key))]) {
        const failing = failReadsOf(isRecord);
        try {
          expect(() => subject.delete(CALLER)).toThrow('could not be read (EIO)');
          expect(() => subject.set(CALLER, storedToken('newer-access'))).toThrow('could not be read (EIO)');
        } finally {
          failing.mockRestore();
        }
      }
      expect(store.get(CALLER)).toEqual(token);
      expect(store.get(OTHER_CALLER)).toEqual(token);
    });

    it('after a restart, blocks only callers with no readable record, and removing the named file unblocks them', () => {
      const directory = tempDirectory();
      const key = newKey();
      const writer = new EncryptedFileTokenStore(settingsFor(directory, key));
      writer.set(CALLER, storedToken('alice-access', { subject: 'staff-a' }));
      const aliceFile = tokenFiles(directory)[0];
      writer.set(OTHER_CALLER, storedToken('bob-access', { subject: 'staff-b' }));

      const restarted = new EncryptedFileTokenStore(settingsFor(directory, key));
      const newcomer = storedToken('carol-access', { subject: 'staff-c' });
      const failing = failReadsOf((file) => file.endsWith(aliceFile));
      try {
        expect(restarted.get(OTHER_CALLER)?.accessToken).toBe('bob-access');
        restarted.set(OTHER_CALLER, storedToken('bob-again', { subject: 'staff-b' }));
        expect(restarted.delete(OTHER_CALLER)).toBe(true);

        expect(restarted.get(THIRD_CALLER)).toBeUndefined();
        expect(() => restarted.set(THIRD_CALLER, newcomer)).toThrow(aliceFile);
        expect(() => restarted.delete(THIRD_CALLER)).toThrow(aliceFile);
        expect(tokenFiles(directory)).toEqual([aliceFile]);

        rmSync(join(directory, aliceFile));
        restarted.set(THIRD_CALLER, newcomer);
        expect(restarted.get(THIRD_CALLER)).toEqual(newcomer);
      } finally {
        failing.mockRestore();
      }
    });

    it('never leaves a caller with two records: a new staff login waits until the old record can be read', () => {
      const directory = tempDirectory();
      const key = newKey();
      new EncryptedFileTokenStore(settingsFor(directory, key)).set(CALLER, storedToken('old-access', { subject: 'staff-old' }));
      const oldFile = tokenFiles(directory)[0];
      const newer = storedToken('new-access', { subject: 'staff-new' });

      const restarted = new EncryptedFileTokenStore(settingsFor(directory, key));
      const failing = failReadsOf((file) => file.endsWith(oldFile));
      try {
        expect(() => restarted.set(CALLER, newer)).toThrow('could not be read (EIO)');
      } finally {
        failing.mockRestore();
      }
      expect(tokenFiles(directory)).toEqual([oldFile]);

      restarted.set(CALLER, newer);
      expect(tokenFiles(directory)).toHaveLength(1);
      expect(new EncryptedFileTokenStore(settingsFor(directory, key)).get(CALLER)).toEqual(newer);
    });

    it('logs one line for each failed sign-out or sign-in, and one for each time a record becomes unreadable', () => {
      const directory = tempDirectory();
      const store = new EncryptedFileTokenStore(settingsFor(directory));
      store.set(CALLER, storedToken('alice-access'));
      const file = tokenFiles(directory)[0];
      const linesDuring = (work: () => void): string[] => {
        logged.mockClear();
        const failing = failReadsOf(isRecord);
        try {
          work();
        } finally {
          failing.mockRestore();
        }
        return logged.mock.calls.map(([line]) => String(line));
      };
      const line = expect.stringMatching(new RegExp(`^\\[auth\\] .*${file}.*\\(EIO\\)`));

      expect(linesDuring(() => expect(() => store.delete(CALLER)).toThrow())).toEqual([line]);
      expect(linesDuring(() => expect(() => store.set(CALLER, storedToken('newer-access'))).toThrow())).toEqual([line]);
      expect(linesDuring(() => { store.get(CALLER); store.get(CALLER); })).toEqual([line]);
      expect(store.get(CALLER)?.accessToken).toBe('alice-access');
      expect(linesDuring(() => { store.get(CALLER); })).toEqual([line]);
    });

    it.each([
      ['this server', false],
      ['another process', true],
    ])('logs again when a record removed by the operator and recreated by %s becomes unreadable', (_label, byAnotherProcess) => {
      const directory = tempDirectory();
      const settings = settingsFor(directory);
      const store = new EncryptedFileTokenStore(settings);
      const token = storedToken('alice-access');
      store.set(CALLER, token);
      const [file] = tokenFiles(directory);
      const readWhileFailing = (): void => {
        const failing = failReadsOf(isRecord);
        try {
          expect(store.get(CALLER)).toBeUndefined();
        } finally {
          failing.mockRestore();
        }
      };

      readWhileFailing();
      expect(logged).toHaveBeenCalledTimes(1);
      rmSync(join(directory, file));
      expect(store.get(CALLER)).toBeUndefined();
      (byAnotherProcess ? new EncryptedFileTokenStore(settings) : store).set(CALLER, token);
      expect(tokenFiles(directory)).toEqual([file]);

      readWhileFailing();
      expect(logged).toHaveBeenCalledTimes(2);
    });

    it('does not answer "nothing stored" to a sign-out when the store directory cannot be listed', () => {
      const directory = tempDirectory();
      const key = newKey();
      new EncryptedFileTokenStore(settingsFor(directory, key)).set(CALLER, storedToken('alice-access'));
      const reopened = new EncryptedFileTokenStore(settingsFor(directory, key));
      const failing = spyOn(fs, 'readdirSync').mockImplementation((() => {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }) as unknown as typeof fs.readdirSync);
      try {
        expect(() => reopened.delete(CALLER)).toThrow('could not be read (EMFILE)');
      } finally {
        failing.mockRestore();
      }
      expect(reopened.delete(CALLER)).toBe(true);
    });
  });

  it('B097: a sign-out whose file cannot be deleted fails, and works once the file is released', () => {
    const directory = tempDirectory();
    const store = new EncryptedFileTokenStore(settingsFor(directory));
    store.set(CALLER, storedToken('alice-access'));

    const locked = spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    });
    try {
      expect(() => store.delete(CALLER)).toThrow('could not be deleted (EBUSY)');
    } finally {
      locked.mockRestore();
    }

    expect(tokenFiles(directory)).toHaveLength(1);
    expect(store.delete(CALLER)).toBe(true);
    expect(tokenFiles(directory)).toEqual([]);
    expect(store.get(CALLER)).toBeUndefined();
  });

  it('ignores a record for another site without removing it', () => {
    const directory = tempDirectory();
    const key = newKey();
    new EncryptedFileTokenStore(settingsFor(directory, key)).set(
      CALLER,
      storedToken('other-site-access', { siteId: '1' })
    );

    const sandbox = new EncryptedFileTokenStore(settingsFor(directory, key, { siteId: '-99' }));
    expect(sandbox.get(CALLER)).toBeUndefined();
    expect(tokenFiles(directory)).toHaveLength(1);
  });

  it('does not read the settings in shared mode', () => {
    const parent = mkdtempSync(join(tmpdir(), 'mindbody-token-store-'));
    directories.push(parent);
    const directory = join(parent, 'never-created');
    const settings = tokenStoreSettingsForAuthSetup({ deployment: 'local', credential: 'shared' }, {
      [STORE_DIR_ENV]: directory,
      [STORE_KEY_ENV]: 'not-a-key',
    });
    expect(settings).toBeUndefined();
    expect(fs.existsSync(directory)).toBe(false);
  });

  it('refuses a key that is not exactly 32 bytes', () => {
    expect(() => parseTokenStoreKey(Buffer.from('short').toString('base64'))).toThrow(STORE_KEY_ENV);
    expect(() => parseTokenStoreKey(newKey())).not.toThrow();
  });

  it('names the directory setting when it cannot create or write the directory', () => {
    const directory = tempDirectory();
    const blocked = join(directory, 'not-a-directory');
    writeFileSync(blocked, '');

    expect(() =>
      tokenStoreSettingsForAuthSetup({ deployment: 'remote', credential: 'oauth' }, {
        [STORE_DIR_ENV]: blocked,
        [STORE_KEY_ENV]: newKey(),
      })
    ).toThrow(new RegExp(`${STORE_DIR_ENV} is not writable`));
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
    useRemoteOAuth();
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

    const error = await runWithCaller({ caller: CALLER, tokens: rotated }, () => mindbodyAuth.getAuthHeaders()).catch(
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(MindbodyAuthError);
    expect((error as Error).message).toContain('/oauth/start');
    expect(rotated.get(CALLER)).toBeUndefined();
  });

  it('reports a changed OAuth client as a mass sign-out, once, instead of a missing token', () => {
    const directory = tempDirectory();
    const key = newKey();
    new EncryptedFileTokenStore(settingsFor(directory, key)).set(
      CALLER,
      storedToken('old-client-access', { clientId: 'client-old' })
    );

    const current = new EncryptedFileTokenStore(settingsFor(directory, key, { clientId: 'client-new' }));
    const reported: string[] = [];
    const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      reported.push(args.map(String).join(' '));
    });
    try {
      expect(current.get(CALLER)).toBeUndefined();
      expect(current.get(CALLER)).toBeUndefined();
    } finally {
      spy.mockRestore();
    }

    const massSignOut = reported.filter((line) => line.includes('OAuth client'));
    expect(massSignOut).toHaveLength(1);
    expect(massSignOut[0]).toContain('a stored token was issued to a different OAuth client');
    expect(massSignOut[0]).toContain('the configured client ID changed');
    expect(massSignOut[0]).toContain('sign in again');
    for (const withheld of [OAUTH_CLIENT_ID_ENV, 'client-old', 'client-new', 'old-client-access', 'refresh-old-client-access']) {
      expect(reported.join('\n')).not.toContain(withheld);
    }
    expect(tokenFiles(directory)).toHaveLength(1);
  });
});

describe('encrypted file token store across processes', () => {
  const directories: string[] = [];

  function tempDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), 'mindbody-token-store-process-'));
    directories.push(directory);
    return directory;
  }

  afterEach(() => {
    while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
  });

  it('a record written by one process is sent by a tool call in another', async () => {
    const directory = tempDirectory();
    const scratch = tempDirectory();
    const key = newKey();
    const token = storedToken('cross-process-access');
    const writer = resolve(__dirname, './support/token-store-writer.ts');
    const reader = resolve(__dirname, './support/token-store-reader.ts');
    const recorder = await startRecorder();
    try {
      const env: Record<string, string> = {
        ...buildStubEnv({ apiUrl: recorder.url, scratchDir: scratch }),
        ...REMOTE_OAUTH_ENV,
        [STORE_DIR_ENV]: directory,
        [STORE_KEY_ENV]: key,
        TOKEN_STORE_CALLER: CALLER,
        TOKEN_STORE_TOKEN: JSON.stringify(token),
      };

      const write = Bun.spawn([process.execPath, 'run', writer], { cwd: scratch, env, stdout: 'pipe', stderr: 'pipe' });
      const [writeCode, writeError] = await Promise.all([write.exited, new Response(write.stderr).text()]);
      expect(writeCode, writeError).toBe(0);

      const read = Bun.spawn([process.execPath, 'run', reader], { cwd: scratch, env, stdout: 'pipe', stderr: 'pipe' });
      const [readCode, readError] = await Promise.all([read.exited, new Response(read.stderr).text()]);
      expect(readCode, readError).toBe(0);

      expect(recorder.requests).toHaveLength(1);
      expect(recorder.requests[0].authorization).toBe(`Bearer ${token.accessToken}`);
    } finally {
      await recorder.stop();
    }
  }, 60_000);
});

describe('startup refuses missing or invalid token store settings in per-user mode', () => {
  const SERVER_ENTRY = resolve(__dirname, '../src/index.ts');
  const BUN_BINARY = process.execPath;
  const validKey = newKey();
  let scratchDir: string;
  let blockedPath: string;

  beforeAll(() => {
    scratchDir = mkdtempSync(join(tmpdir(), 'mindbody-token-store-startup-'));
    blockedPath = join(scratchDir, 'not-a-directory');
    writeFileSync(blockedPath, '');
  });

  afterAll(() => {
    rmSync(scratchDir, { recursive: true, force: true });
  });

  const cases: Array<{ title: string; env: () => Record<string, string>; expected: string }> = [
    {
      title: 'the directory is unset',
      env: () => ({ [STORE_KEY_ENV]: validKey }),
      expected: STORE_DIR_ENV,
    },
    {
      title: 'the key is unset',
      env: () => ({ [STORE_DIR_ENV]: scratchDir }),
      expected: STORE_KEY_ENV,
    },
    {
      title: 'the key does not decode to 32 bytes',
      env: () => ({
        [STORE_DIR_ENV]: scratchDir,
        [STORE_KEY_ENV]: Buffer.from('short').toString('base64'),
      }),
      expected: STORE_KEY_ENV,
    },
    {
      title: 'the directory is not writable',
      env: () => ({ [STORE_DIR_ENV]: blockedPath, [STORE_KEY_ENV]: validKey }),
      expected: STORE_DIR_ENV,
    },
  ];

  for (const testCase of cases) {
    it(`exits non-zero and names the setting when ${testCase.title}`, async () => {
      const env: Record<string, string> = {
        ...buildStubEnv({ apiUrl: 'http://127.0.0.1:1', scratchDir }),
        ...REMOTE_SERVER_ENV,
        ...testCase.env(),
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
