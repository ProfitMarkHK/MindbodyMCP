import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { errorMessage } from '../utils/errors.js';
import { AUTH_MODE_ENV, type AuthMode } from './authMode.js';
import type { StoredMindbodyToken, TokenStore } from './tokenStore.js';

export const STORE_DIR_ENV = 'MINDBODY_TOKEN_STORE_DIR';
export const STORE_KEY_ENV = 'MINDBODY_TOKEN_STORE_KEY';
export const OAUTH_CLIENT_ID_ENV = 'MINDBODY_OAUTH_CLIENT_ID';
export const STORE_KEY_BYTES = 32;

const ALGORITHM = 'aes-256-gcm';
const FORMAT_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const RECORD_SUFFIX = '.token';

interface TokenRecord extends StoredMindbodyToken {
  callers: string[];
}

export interface FileTokenStoreSettings {
  directory: string;
  key: Buffer;
  siteId?: string;
  clientId?: string;
}

export function tokenRecordKey(siteId: string, subject: string): string {
  return `${siteId}\u0000${subject}`;
}

export function parseTokenStoreKey(raw: string): Buffer {
  const key = Buffer.from(raw.trim(), 'base64');
  if (key.length !== STORE_KEY_BYTES) {
    throw new Error(`${STORE_KEY_ENV} must be base64 for exactly ${STORE_KEY_BYTES} bytes; got ${key.length}`);
  }
  return key;
}

function requiredSetting(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} must be set when ${AUTH_MODE_ENV}=per-user`);
  return value;
}

function optionalSetting(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

export function resolveFileTokenStoreSettings(env: NodeJS.ProcessEnv = process.env): FileTokenStoreSettings {
  const directory = requiredSetting(env, STORE_DIR_ENV);
  const key = parseTokenStoreKey(requiredSetting(env, STORE_KEY_ENV));
  assertWritableDirectory(directory);
  return {
    directory,
    key,
    siteId: optionalSetting(env, 'MINDBODY_SITE_ID'),
    clientId: optionalSetting(env, OAUTH_CLIENT_ID_ENV),
  };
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

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function isCallerList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

function isTokenRecord(value: Partial<TokenRecord>): value is TokenRecord {
  return (
    isCallerList(value.callers) &&
    isNonEmptyString(value.clientId) &&
    isNonEmptyString(value.accessToken) &&
    typeof value.refreshToken === 'string' &&
    isNonEmptyString(value.expiresAt) &&
    isNonEmptyString(value.subject) &&
    isNonEmptyString(value.siteId)
  );
}

function parseRecord(plaintext: string): TokenRecord | undefined {
  try {
    const value = JSON.parse(plaintext) as Partial<TokenRecord>;
    return isTokenRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function storedTokenOf(record: StoredMindbodyToken): StoredMindbodyToken {
  return {
    accessToken: record.accessToken,
    refreshToken: record.refreshToken,
    expiresAt: record.expiresAt,
    subject: record.subject,
    siteId: record.siteId,
    clientId: record.clientId,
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
  private readonly siteId?: string;
  private readonly clientId?: string;
  private readonly byCaller = new Map<string, string>();
  private clientChangeReported = false;

  constructor(settings: FileTokenStoreSettings) {
    this.directory = settings.directory;
    this.key = settings.key;
    this.siteId = settings.siteId;
    this.clientId = settings.clientId;
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): EncryptedFileTokenStore {
    return new EncryptedFileTokenStore(resolveFileTokenStoreSettings(env));
  }

  get(caller: string): StoredMindbodyToken | undefined {
    const file = this.fileForCaller(caller);
    if (!file) return undefined;
    const record = this.readRecord(file);
    if (!record) return this.discard(file, caller);
    if (!record.callers.includes(caller)) {
      this.byCaller.delete(caller);
      return undefined;
    }
    if (this.issuedToAnotherClient(record)) {
      this.reportClientChange();
      return undefined;
    }
    return storedTokenOf(record);
  }

  set(caller: string, token: StoredMindbodyToken): void {
    const file = this.fileForToken(token);
    const previous = this.fileForCaller(caller);
    if (previous && previous !== file) this.detach(caller, previous);
    const existing = this.readRecord(file);
    const callers = new Set(existing?.callers ?? []);
    callers.add(caller);
    this.writeRecord(file, { ...storedTokenOf(token), callers: [...callers].sort() });
    this.byCaller.set(caller, file);
  }

  delete(caller: string): boolean {
    const file = this.fileForCaller(caller);
    if (!file) return false;
    this.detach(caller, file);
    return true;
  }

  private fileForToken(token: Pick<StoredMindbodyToken, 'siteId' | 'subject'>): string {
    if (!token.siteId || !token.subject) throw new Error('A stored token needs a site and a subject');
    const digest = createHash('sha256').update(tokenRecordKey(token.siteId, token.subject), 'utf8').digest('hex');
    return join(this.directory, digest + RECORD_SUFFIX);
  }

  private fileForCaller(caller: string): string | undefined {
    const known = this.byCaller.get(caller);
    if (known && fs.existsSync(known)) return known;
    if (known) this.byCaller.delete(caller);
    this.scan();
    return this.byCaller.get(caller);
  }

  private recordFiles(): string[] {
    try {
      return fs
        .readdirSync(this.directory)
        .filter((name) => name.endsWith(RECORD_SUFFIX))
        .map((name) => join(this.directory, name));
    } catch {
      return [];
    }
  }

  private scan(): void {
    for (const file of this.recordFiles()) {
      const record = this.readRecord(file);
      if (!record || this.fileForToken(record) !== file) {
        this.remove(file);
        continue;
      }
      this.index(file, record);
    }
  }

  private index(file: string, record: TokenRecord): void {
    if (this.siteId !== undefined && record.siteId !== this.siteId) return;
    if (this.issuedToAnotherClient(record)) {
      this.reportClientChange();
      return;
    }
    for (const caller of record.callers) this.byCaller.set(caller, file);
  }

  private discard(file: string, caller: string): undefined {
    this.byCaller.delete(caller);
    this.remove(file);
    return undefined;
  }

  private remove(file: string): void {
    removeFile(file);
    for (const [caller, indexed] of this.byCaller) {
      if (indexed === file) this.byCaller.delete(caller);
    }
  }

  private detach(caller: string, file: string): void {
    this.byCaller.delete(caller);
    const record = this.readRecord(file);
    if (!record) {
      this.remove(file);
      return;
    }
    const callers = record.callers.filter((entry) => entry !== caller);
    if (callers.length === 0) {
      this.remove(file);
      return;
    }
    this.writeRecord(file, { ...storedTokenOf(record), callers });
  }

  private issuedToAnotherClient(record: TokenRecord): boolean {
    return this.clientId !== undefined && record.clientId !== this.clientId;
  }

  private reportClientChange(): void {
    if (this.clientChangeReported) return;
    this.clientChangeReported = true;
    console.error(
      `[auth] stored Mindbody tokens were issued to a different OAuth client than ${OAUTH_CLIENT_ID_ENV}; every caller must sign in again`
    );
  }

  private readRecord(file: string): TokenRecord | undefined {
    let bytes: Buffer;
    try {
      bytes = fs.readFileSync(file);
    } catch {
      return undefined;
    }
    return this.decrypt(bytes);
  }

  private writeRecord(file: string, record: TokenRecord): void {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv(ALGORITHM, this.key, nonce);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
    writeAtomically(
      file,
      Buffer.concat([Buffer.from([FORMAT_VERSION]), nonce, cipher.getAuthTag(), ciphertext])
    );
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
