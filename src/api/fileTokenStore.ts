import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '../utils/errors.js';
import type { AuthMode } from './authMode.js';
import type { StoredMindbodyToken, TokenStore } from './tokenStore.js';

export const STORE_DIR_ENV = 'MINDBODY_TOKEN_STORE_DIR';
export const STORE_KEY_ENV = 'MINDBODY_TOKEN_STORE_KEY';
export const STORE_KEY_BYTES = 32;

const ALGORITHM = 'aes-256-gcm';
const FORMAT_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const RECORD_SUFFIX = '.token';

interface TokenRecord extends StoredMindbodyToken {
  caller: string;
}

export interface FileTokenStoreSettings {
  directory: string;
  key: Buffer;
}

export type TokenRecordRead =
  | { status: 'ok'; token: StoredMindbodyToken }
  | { status: 'absent' }
  | { status: 'unreadable' };

export type TokenRecordListing =
  | { status: 'ok'; caller: string; expiresAt: string }
  | { status: 'unreadable'; file: string };

export function parseTokenStoreKey(raw: string): Buffer {
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== STORE_KEY_BYTES) {
    throw new Error(
      `${STORE_KEY_ENV} must be base64 for exactly ${STORE_KEY_BYTES} bytes; got ${key.length}`
    );
  }
  return key;
}

export function resolveFileTokenStoreSettings(env: NodeJS.ProcessEnv = process.env): FileTokenStoreSettings {
  const directory = env[STORE_DIR_ENV];
  if (!directory || directory.trim() === '') {
    throw new Error(`${STORE_DIR_ENV} must be set when MINDBODY_AUTH_MODE=per-user`);
  }
  const rawKey = env[STORE_KEY_ENV];
  if (!rawKey || rawKey.trim() === '') {
    throw new Error(`${STORE_KEY_ENV} must be set when MINDBODY_AUTH_MODE=per-user`);
  }
  const key = parseTokenStoreKey(rawKey);
  assertWritableDirectory(directory);
  return { directory, key };
}

export function tokenStoreSettingsForAuthMode(
  mode: AuthMode,
  env: NodeJS.ProcessEnv = process.env
): FileTokenStoreSettings | undefined {
  if (mode !== 'per-user') return undefined;
  return resolveFileTokenStoreSettings(env);
}

function assertWritableDirectory(directory: string): void {
  const probe = join(directory, `.write-probe-${randomBytes(6).toString('hex')}`);
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(probe, '');
  } catch (error) {
    throw new Error(`${STORE_DIR_ENV} is not writable: ${directory} (${errorMessage(error)})`);
  } finally {
    removeFile(probe);
  }
}

function removeFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    return;
  }
}

function parseRecord(plaintext: string): TokenRecord | undefined {
  try {
    const value = JSON.parse(plaintext) as Partial<TokenRecord>;
    const isRecord =
      typeof value.caller === 'string' &&
      typeof value.accessToken === 'string' &&
      typeof value.refreshToken === 'string' &&
      typeof value.expiresAt === 'string' &&
      typeof value.subject === 'string' &&
      typeof value.siteId === 'string';
    return isRecord ? (value as TokenRecord) : undefined;
  } catch {
    return undefined;
  }
}

function storedTokenOf(record: TokenRecord): StoredMindbodyToken {
  return {
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    expiresAt: record.expiresAt,
    subject: record.subject,
    siteId: record.siteId,
  };
}

function writeAtomically(file: string, bytes: Buffer): void {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, bytes, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    removeFile(temp);
    throw error;
  }
}

export class EncryptedFileTokenStore implements TokenStore {
  private readonly directory: string;
  private readonly key: Buffer;

  constructor(settings: FileTokenStoreSettings) {
    this.directory = settings.directory;
    this.key = settings.key;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): EncryptedFileTokenStore {
    return new EncryptedFileTokenStore(resolveFileTokenStoreSettings(env));
  }

  get(caller: string): StoredMindbodyToken | undefined {
    const read = this.read(caller);
    if (read.status === 'ok') return read.token;
    if (read.status === 'unreadable') removeFile(this.fileFor(caller));
    return undefined;
  }

  read(caller: string): TokenRecordRead {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(this.fileFor(caller));
    } catch {
      return { status: 'absent' };
    }
    const record = this.decrypt(bytes);
    if (!record || record.caller !== caller) return { status: 'unreadable' };
    return { status: 'ok', token: storedTokenOf(record) };
  }

  list(): TokenRecordListing[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.directory).filter((name) => name.endsWith(RECORD_SUFFIX)).sort();
    } catch {
      return [];
    }
    return names.map((name) => {
      const file = join(this.directory, name);
      let record: TokenRecord | undefined;
      try {
        record = this.decrypt(fs.readFileSync(file));
      } catch {
        record = undefined;
      }
      return record && this.fileFor(record.caller) === file
        ? { status: 'ok', caller: record.caller, expiresAt: record.expiresAt }
        : { status: 'unreadable', file: name };
    });
  }

  set(caller: string, token: StoredMindbodyToken): void {
    const record: TokenRecord = { caller, ...token };
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, nonce);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
    writeAtomically(
      this.fileFor(caller),
      Buffer.concat([Buffer.from([FORMAT_VERSION]), nonce, cipher.getAuthTag(), ciphertext])
    );
  }

  delete(caller: string): boolean {
    try {
      fs.unlinkSync(this.fileFor(caller));
      return true;
    } catch {
      return false;
    }
  }

  private fileFor(caller: string): string {
    return join(this.directory, createHash('sha256').update(caller, 'utf8').digest('hex') + RECORD_SUFFIX);
  }

  private decrypt(bytes: Buffer): TokenRecord | undefined {
    if (bytes.length <= 1 + NONCE_BYTES + TAG_BYTES) return undefined;
    if (bytes[0] !== FORMAT_VERSION) return undefined;
    const nonce = bytes.subarray(1, 1 + NONCE_BYTES);
    const tag = bytes.subarray(1 + NONCE_BYTES, 1 + NONCE_BYTES + TAG_BYTES);
    const ciphertext = bytes.subarray(1 + NONCE_BYTES + TAG_BYTES);
    try {
      const decipher = createDecipheriv(ALGORITHM, this.key, nonce);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      return parseRecord(plaintext);
    } catch {
      return undefined;
    }
  }
}
