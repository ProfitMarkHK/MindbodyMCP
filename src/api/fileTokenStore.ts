import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { errorMessage } from '../utils/errors.js';
import { DEPLOYMENT_ENV, isLocalOAuth, type AuthSetup } from './authMode.js';
import type { StoredMindbodyToken, TokenStore } from './tokenStore.js';

export const STORE_DIR_ENV = 'MINDBODY_TOKEN_STORE_DIR';
export const STORE_KEY_ENV = 'MINDBODY_TOKEN_STORE_KEY';
export const OAUTH_CLIENT_ID_ENV = 'MINDBODY_OAUTH_CLIENT_ID';
export const STORE_KEY_BYTES = 32;
export const LOCAL_STATE_DIR_NAME = '.mindbody-mcp';
export const LOCAL_TOKEN_DIR_NAME = 'tokens';
export const LOCAL_KEY_FILE_NAME = 'token-store.key';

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
  if (!value) throw new Error(`${name} must be set when ${DEPLOYMENT_ENV}=remote`);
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

export function localStateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, LOCAL_STATE_DIR_NAME);
}

export function localKeyFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(localStateDirectory(env), LOCAL_KEY_FILE_NAME);
}

function readKeyFile(file: string): Buffer {
  try {
    return parseTokenStoreKey(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`The token store key file ${file} is unreadable (${errorMessage(error)}); delete it and sign in again`);
  }
}

export function loadOrCreateLocalKey(file: string): Buffer {
  if (fs.existsSync(file)) return readKeyFile(file);
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, randomBytes(STORE_KEY_BYTES).toString('base64') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new Error(`Could not create the token store key file ${file} (${errorMessage(error)})`);
    }
  }
  return readKeyFile(file);
}

export function resolveLocalTokenStoreSettings(env: NodeJS.ProcessEnv = process.env): FileTokenStoreSettings {
  const directory = optionalSetting(env, STORE_DIR_ENV) ?? join(localStateDirectory(env), LOCAL_TOKEN_DIR_NAME);
  const rawKey = optionalSetting(env, STORE_KEY_ENV);
  const key = rawKey ? parseTokenStoreKey(rawKey) : loadOrCreateLocalKey(localKeyFile(env));
  assertWritableDirectory(directory);
  return {
    directory,
    key,
    siteId: optionalSetting(env, 'MINDBODY_SITE_ID'),
    clientId: optionalSetting(env, OAUTH_CLIENT_ID_ENV),
  };
}

export function tokenStoreSettingsForAuthSetup(
  setup: AuthSetup,
  env: NodeJS.ProcessEnv = process.env
): FileTokenStoreSettings | undefined {
  if (setup.credential !== 'oauth') return undefined;
  return isLocalOAuth(setup) ? resolveLocalTokenStoreSettings(env) : resolveFileTokenStoreSettings(env);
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

function fileErrorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException)?.code ?? 'unknown error';
}

export class TokenFileError extends Error {
  constructor(readonly path: string, failed: 'read' | 'deleted', error: unknown) {
    super(
      `The token store entry ${basename(path)} could not be ${failed} (${fileErrorCode(error)}); it was kept, and any sign-in in it still stands`
    );
    this.name = 'TokenFileError';
  }
}

function removeFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    return;
  }
}

function deleteRecordFile(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (fileErrorCode(error) !== 'ENOENT') throw new TokenFileError(file, 'deleted', error);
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

function recordFilesIn(directory: string): string[] {
  try {
    return fs
      .readdirSync(directory)
      .filter((name) => name.endsWith(RECORD_SUFFIX))
      .map((name) => join(directory, name));
  } catch (error) {
    if (fileErrorCode(error) === 'ENOENT') return [];
    throw new TokenFileError(directory, 'read', error);
  }
}

function readRecordFile(file: string, key: Buffer): TokenRecord | undefined {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    if (fileErrorCode(error) === 'ENOENT') return undefined;
    throw new TokenFileError(file, 'read', error);
  }
  return decryptRecord(bytes, key);
}

function writeRecordFile(file: string, record: TokenRecord, key: Buffer): void {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
  writeAtomically(
    file,
    Buffer.concat([Buffer.from([FORMAT_VERSION]), nonce, cipher.getAuthTag(), ciphertext])
  );
}

function decryptRecord(bytes: Buffer, key: Buffer): TokenRecord | undefined {
  if (bytes.length <= 1 + NONCE_BYTES + TAG_BYTES) return undefined;
  if (bytes[0] !== FORMAT_VERSION) return undefined;
  const nonce = bytes.subarray(1, 1 + NONCE_BYTES);
  const tag = bytes.subarray(1 + NONCE_BYTES, 1 + NONCE_BYTES + TAG_BYTES);
  const ciphertext = bytes.subarray(1 + NONCE_BYTES + TAG_BYTES);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, nonce);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return parseRecord(plaintext);
  } catch {
    return undefined;
  }
}

export class EncryptedFileTokenStore implements TokenStore {
  private readonly directory: string;
  private readonly key: Buffer;
  private readonly siteId?: string;
  private readonly clientId?: string;
  private readonly byCaller = new Map<string, string>();
  private clientChangeReported = false;
  private readonly unreadablePathsReported = new Set<string>();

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
    try {
      return this.readToken(caller);
    } catch (error) {
      if (!(error instanceof TokenFileError)) throw error;
      if (!this.unreadablePathsReported.has(error.path)) this.reportFileError(error);
      this.unreadablePathsReported.add(error.path);
      return undefined;
    }
  }

  private readToken(caller: string): StoredMindbodyToken | undefined {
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
    this.reportingFileErrors(() => this.storeToken(caller, token));
  }

  private storeToken(caller: string, token: StoredMindbodyToken): void {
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
    return this.reportingFileErrors(() => this.removeToken(caller));
  }

  private removeToken(caller: string): boolean {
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
    const unreadable = this.scan();
    const found = this.byCaller.get(caller);
    if (!found && unreadable) throw unreadable;
    return found;
  }

  private recordFiles(): string[] {
    const files = recordFilesIn(this.directory);
    for (const path of this.unreadablePathsReported) {
      if (!files.includes(path)) this.unreadablePathsReported.delete(path);
    }
    return files;
  }

  private scan(): TokenFileError | undefined {
    let unreadable: TokenFileError | undefined;
    for (const file of this.recordFiles()) {
      try {
        this.scanFile(file);
      } catch (error) {
        if (!(error instanceof TokenFileError)) throw error;
        unreadable ??= error;
      }
    }
    return unreadable;
  }

  private scanFile(file: string): void {
    const record = this.readRecord(file);
    if (!record || this.fileForToken(record) !== file) this.remove(file);
    else this.index(file, record);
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
    this.forget(file);
  }

  private signOutEveryCaller(file: string): void {
    deleteRecordFile(file);
    this.forget(file);
  }

  private forget(file: string): void {
    for (const [caller, indexed] of this.byCaller) {
      if (indexed === file) this.byCaller.delete(caller);
    }
  }

  private detach(caller: string, file: string): void {
    this.byCaller.delete(caller);
    const record = this.readRecord(file);
    if (!record) {
      this.signOutEveryCaller(file);
      return;
    }
    const callers = record.callers.filter((entry) => entry !== caller);
    if (callers.length === 0) {
      this.signOutEveryCaller(file);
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
      '[auth] a stored token was issued to a different OAuth client; signing out (the configured client ID changed), so every caller must sign in again'
    );
  }

  private reportFileError(error: TokenFileError): void {
    console.error(`[auth] ${error.message}`);
  }

  private reportingFileErrors<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (error instanceof TokenFileError) this.reportFileError(error);
      throw error;
    }
  }

  private readRecord(file: string): TokenRecord | undefined {
    const record = readRecordFile(file, this.key);
    this.unreadablePathsReported.delete(file);
    return record;
  }

  private writeRecord(file: string, record: TokenRecord): void {
    writeRecordFile(file, record, this.key);
  }
}

export interface StoredCallerEntry {
  caller: string;
  expiresAt: string;
}

export class UnreadableTokenRecordError extends Error {
  constructor(file: string) {
    super(`${STORE_KEY_ENV} does not decrypt every record in the token store (${basename(file)}); nothing was changed`);
    this.name = 'UnreadableTokenRecordError';
  }
}

interface DecryptedRecordFile {
  file: string;
  record: TokenRecord;
}

function decryptEveryRecordFile(directory: string, key: Buffer): DecryptedRecordFile[] {
  return recordFilesIn(directory).map((file) => {
    const record = readRecordFile(file, key);
    if (!record) throw new UnreadableTokenRecordError(file);
    return { file, record };
  });
}

function compareCallerEntries(a: StoredCallerEntry, b: StoredCallerEntry): number {
  if (a.caller !== b.caller) return a.caller < b.caller ? -1 : 1;
  if (a.expiresAt !== b.expiresAt) return a.expiresAt < b.expiresAt ? -1 : 1;
  return 0;
}

export function listStoredCallers(settings: FileTokenStoreSettings): StoredCallerEntry[] {
  const entries = decryptEveryRecordFile(settings.directory, settings.key).flatMap(({ record }) =>
    record.callers.map((caller) => ({ caller, expiresAt: record.expiresAt }))
  );
  return entries.sort(compareCallerEntries);
}

export function removeStoredCaller(settings: FileTokenStoreSettings, caller: string): number {
  let removed = 0;
  for (const { file, record } of decryptEveryRecordFile(settings.directory, settings.key)) {
    if (!record.callers.includes(caller)) continue;
    removed += 1;
    const callers = record.callers.filter((entry) => entry !== caller);
    if (callers.length === 0) deleteRecordFile(file);
    else writeRecordFile(file, { ...storedTokenOf(record), callers }, settings.key);
  }
  return removed;
}
