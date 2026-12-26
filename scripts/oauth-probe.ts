#!/usr/bin/env bun
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultSatContext } from './op-sat.ts';
import {
  forgetRefreshToken,
  forgetToken,
  loadRefreshToken,
  loadToken,
  saveRefreshToken,
  saveToken,
  type StoredRefreshToken,
  type TokenStoreContext,
} from './oauth-token-store.ts';
import {
  emailFacts,
  formatClaimComparison,
  formatComparisonRow,
  formatEmailFacts,
  harvestIds,
  hoursBetween,
  orderPaths,
  parseJsonObject,
  parseUniqueSubscriberClaim,
  readServerSources,
  requestQuery,
  responseShape,
  routingClaim,
  serverGetPaths,
  statedLifetimes,
  summariseDiscovery,
  tokenErrorCode,
  yesNo,
  type PlanContext,
} from './oauth-probe-checks.ts';

const IDENTITY_BASE = 'https://signin.mindbodyonline.com';
const AUTH_URL = `${IDENTITY_BASE}/connect/authorize`;
const TOKEN_URL = `${IDENTITY_BASE}/connect/token`;
const USERINFO_URL = `${IDENTITY_BASE}/connect/userinfo`;
const INTROSPECT_URL = `${IDENTITY_BASE}/connect/introspect`;
export const DISCOVERY_URL = `${IDENTITY_BASE}/.well-known/openid-configuration`;
export const STATE_FILE = join(tmpdir(), 'mindbody-mcp-oauth-probe-state.json');
const SRC_DIR = join(dirname(dirname(fileURLToPath(import.meta.url))), 'src');

export const USAGE =
  'usage: oauth-probe [--url | --code <code> [--keep-token] [--no-reuse] [<target>] | --stored [<target>] | --refresh-stored | --forget-token | --control <target> | --key-only [--stored] | --discovery]; target: --note-client <id> [--note-appointment <id> | --contact-log [--commit]]';

export const HELP = [
  USAGE,
  '',
  "Dev-only probe of Mindbody's OAuth 2.0 / OIDC sign-in (docs/oauth-investigation.md):",
  '  authorize -> callback -> code exchange -> userinfo -> introspection -> API v6 -> refresh -> API',
  'Run it through the launcher: bun run oauth:probe … (production: bun run oauth:probe:prod …).',
  '',
  '  --url              print the authorize URL, save the PKCE state to a 0600 temp file, and stop',
  '  --code <code>      exchange a code read from the browser URL, reusing the state saved by --url.',
  '                     With a refresh token it also refreshes, reuses the old refresh token once',
  '                     and, after a refused reuse, tries the newer one (Q1-Q4); it prints Q6',
  '                     email booleans for the access token, id_token and userinfo',
  '  --keep-token       with --code: keep the newest access token and refresh token in the OS',
  '                     secret store, one slot each per site',
  '  --no-reuse         with --code: skip the second use of the old refresh token, for a sign-in',
  '                     whose refresh token must survive for --refresh-stored',
  '  --stored           no sign-in: reuse the kept access token for MINDBODY_SITE_ID',
  '  --refresh-stored   no sign-in: send the kept refresh token once (Q5), keep what comes back,',
  '                     then call the API with the new access token',
  '  --forget-token     delete the kept access and refresh tokens for MINDBODY_SITE_ID',
  '  --note-client <id> the attribution test: add one formula note to that client, read back who',
  '                     Mindbody credits, then delete it. On a production site the client\'s',
  '                     first or last name must contain "test"; any sandbox client will do.',
  '                     An OAuth token must name the site it writes to.',
  "                     This is the probe's only write.",
  '  --note-appointment <id>',
  '                     tie the note to that appointment, which must belong to the client',
  '  --contact-log      with --note-client: test a contact log instead (Test: true dry run only)',
  '  --commit           with --contact-log: also add a real log, read it back and delete it; with',
  '                     an OAuth token, also print whether CreatedBy.Id equals the staff ID in',
  '                     UniqueSubscriberClaim (Q7)',
  "  --control          no OAuth: run the note test with the server's source-user token",
  '  --key-only         sandbox only, read-only: send every GET path the server uses twice, with',
  '                     the API key alone and with a user token (/usertoken/issue, or the kept',
  '                     OAuth token with --stored), and print status and counts only (Q9)',
  '  --discovery        print the OIDC discovery facts: endpoints, auth methods, grants (Q8)',
  '  (none of these)    listen on 127.0.0.1:MB_OAUTH_PORT for the callback. The developer portal',
  '                     accepts only HTTPS redirect URIs (it refused a loopback one, 2026-11-18)',
  '                     and this listener is plain HTTP, so use --url then --code. A fragment',
  '                     response, the web client default, is refused here: no browser sends it',
  '',
  'Variables:',
  '  MB_OAUTH_CLIENT_ID      (required) public client ID from the developer portal',
  '  MB_OAUTH_CLIENT_TYPE    native (default) | web; both send a PKCE challenge',
  '  MB_OAUTH_CLIENT_SECRET  web clients only: an op:// pointer in the launcher ref file',
  '  MB_OAUTH_CLIENT_AUTH    post (default) | basic: how a web client sends its secret',
  '  MB_OAUTH_RESPONSE_TYPE  code (native default) | code id_token (web default)',
  '  MB_OAUTH_RESPONSE_MODE  query (default for code) | fragment (default otherwise) | form_post',
  '  MB_OAUTH_REDIRECT_URI   default http://localhost:8787/callback',
  '  MB_OAUTH_PORT           default 8787 (callback-listener mode)',
  '  MB_OAUTH_SCOPE          default "openid email profile Mindbody.Api.Public.v6"; add',
  '                          offline_access for a refresh token',
  '  MB_OAUTH_SUBSCRIBER_ID  site ID for a staff sign-in, e.g. -99',
  '  MB_OAUTH_STAFF          true => staff=true on the authorize request',
  '  MB_OAUTH_OMIT_SITE_ID   true => no SiteId header on the API calls',
  '  MINDBODY_API_KEY        (required) API key for the v6 calls',
  '  MINDBODY_SITE_ID        default -99 (the sandbox ref file pins no site)',
  '  MINDBODY_API_URL        default https://api.mindbodyonline.com/public/v6',
  '  MINDBODY_SOURCE_NAME, MINDBODY_SOURCE_PASSWORD   --control and --key-only',
  '',
  'Output never includes a full token, code or secret (12-character pawprints), a personal',
  'claim, or record content. Email claims are reported as yes/no only. The attribution test',
  'prints the staff name a note is credited to.',
  '',
  'Exit codes: 0 the flow ran; 1 a step failed; 2 a usage problem or a missing variable.',
].join('\n');

export const NOTE_PREFIX = 'MCP OAuth attribution probe';

export type Http = (url: string, init?: RequestInit) => Promise<Response>;

const defaultHttp: Http = (url, init) => fetch(url, init);

type ResponseType = 'code' | 'code id_token';
type ResponseMode = 'query' | 'fragment' | 'form_post';

export interface ProbeConfig {
  clientId: string;
  clientSecret: string;
  clientType: 'native' | 'web';
  clientAuth: 'post' | 'basic';
  responseType: ResponseType;
  responseMode: ResponseMode;
  redirectUri: string;
  port: number;
  scope: string;
  subscriberId: string;
  staff: boolean;
  apiKey: string;
  siteId: string;
  omitSiteId: boolean;
  apiUrl: string;
  sourceName: string;
  sourcePassword: string;
}

export class UsageError extends Error {}

export interface ConfigNeeds {
  clientId: boolean;
  apiKey: boolean;
}

function oneOf<T extends string>(name: string, value: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(value)) throw new UsageError(`Unknown ${name}: ${value}`);
  return value as T;
}

export function loadConfig(env: Record<string, string | undefined>, needs: ConfigNeeds = { clientId: true, apiKey: true }): ProbeConfig {
  const get = (name: string, fallback = '') => env[name]?.trim() || fallback;
  const clientType = oneOf('MB_OAUTH_CLIENT_TYPE', get('MB_OAUTH_CLIENT_TYPE', 'native').toLowerCase(), ['native', 'web'] as const);
  const responseType = oneOf(
    'MB_OAUTH_RESPONSE_TYPE',
    get('MB_OAUTH_RESPONSE_TYPE', clientType === 'web' ? 'code id_token' : 'code').toLowerCase(),
    ['code', 'code id_token'] as const
  );
  const responseMode = oneOf(
    'MB_OAUTH_RESPONSE_MODE',
    get('MB_OAUTH_RESPONSE_MODE', responseType === 'code' ? 'query' : 'fragment').toLowerCase(),
    ['query', 'fragment', 'form_post'] as const
  );
  if (responseType !== 'code' && responseMode === 'query') throw new UsageError('MB_OAUTH_RESPONSE_MODE=query cannot carry an id_token; use fragment or form_post.');
  const cfg: ProbeConfig = {
    clientId: get('MB_OAUTH_CLIENT_ID'),
    clientSecret: get('MB_OAUTH_CLIENT_SECRET'),
    clientType,
    clientAuth: oneOf('MB_OAUTH_CLIENT_AUTH', get('MB_OAUTH_CLIENT_AUTH', 'post').toLowerCase(), ['post', 'basic'] as const),
    responseType,
    responseMode,
    redirectUri: get('MB_OAUTH_REDIRECT_URI', 'http://localhost:8787/callback'),
    port: Number(get('MB_OAUTH_PORT', '8787')),
    scope: get('MB_OAUTH_SCOPE', 'openid email profile Mindbody.Api.Public.v6'),
    subscriberId: get('MB_OAUTH_SUBSCRIBER_ID'),
    staff: get('MB_OAUTH_STAFF').toLowerCase() === 'true',
    apiKey: get('MINDBODY_API_KEY'),
    siteId: get('MINDBODY_SITE_ID', '-99'),
    omitSiteId: get('MB_OAUTH_OMIT_SITE_ID').toLowerCase() === 'true',
    apiUrl: get('MINDBODY_API_URL', 'https://api.mindbodyonline.com/public/v6'),
    sourceName: get('MINDBODY_SOURCE_NAME'),
    sourcePassword: env.MINDBODY_SOURCE_PASSWORD ?? '',
  };
  if (needs.clientId && !cfg.clientId) throw new UsageError('MB_OAUTH_CLIENT_ID is required. See docs/oauth-investigation.md.');
  if (needs.apiKey && !cfg.apiKey) throw new UsageError('MINDBODY_API_KEY is required. Run it with `bun run oauth:probe`.');
  if (needs.clientId && cfg.clientType === 'web' && !cfg.clientSecret) {
    throw new UsageError('MB_OAUTH_CLIENT_SECRET is required for a web client. Put its op:// pointer in the launcher ref file.');
  }
  if (!Number.isInteger(cfg.port) || cfg.port <= 0) throw new UsageError(`Bad MB_OAUTH_PORT: ${get('MB_OAUTH_PORT')}`);
  return cfg;
}

export interface ProbeArgs {
  urlOnly: boolean;
  code?: string;
  noteClientId?: string;
  noteAppointmentId?: string;
  contactLog?: boolean;
  commit?: boolean;
  control?: boolean;
  keepToken?: boolean;
  stored?: boolean;
  forgetToken?: boolean;
  refreshStored?: boolean;
  noReuse?: boolean;
  keyOnly?: boolean;
  discovery?: boolean;
}

export function configNeeds(args: ProbeArgs): ConfigNeeds {
  if (args.discovery) return { clientId: false, apiKey: false };
  if (args.keyOnly) return { clientId: false, apiKey: true };
  return { clientId: true, apiKey: true };
}

function flagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx < 0) return undefined;
  const value = argv[idx + 1];
  if (!value || value.startsWith('--')) throw new UsageError(USAGE);
  return value;
}

export function parseArgs(argv: string[]): ProbeArgs {
  const urlOnly = argv.includes('--url');
  const control = argv.includes('--control');
  const stored = argv.includes('--stored');
  const forget = argv.includes('--forget-token');
  const keepToken = argv.includes('--keep-token');
  const refreshStored = argv.includes('--refresh-stored');
  const noReuse = argv.includes('--no-reuse');
  const keyOnly = argv.includes('--key-only');
  const discovery = argv.includes('--discovery');
  const code = flagValue(argv, '--code');
  const noteClientId = flagValue(argv, '--note-client');
  const noteAppointmentId = flagValue(argv, '--note-appointment');
  const modes = [urlOnly, Boolean(code), control, stored && !keyOnly, forget, refreshStored, keyOnly, discovery];
  if (modes.filter(Boolean).length > 1) throw new UsageError(USAGE);
  if (keepToken && !code) throw new UsageError(`--keep-token needs --code. ${USAGE}`);
  if (noReuse && !code) throw new UsageError(`--no-reuse needs --code. ${USAGE}`);
  if (keyOnly && noteClientId !== undefined) throw new UsageError(`--key-only takes no target. ${USAGE}`);
  if (noteClientId !== undefined && !code && !control && !stored) throw new UsageError(`--note-client needs --code, --stored or --control. ${USAGE}`);
  if (control && noteClientId === undefined) throw new UsageError(`--control needs --note-client. ${USAGE}`);
  if (noteClientId !== undefined && !/^[1-9]\d*$/.test(noteClientId)) throw new UsageError(`--note-client takes a positive client ID, got ${noteClientId}`);
  if (noteAppointmentId !== undefined && noteClientId === undefined) throw new UsageError(`--note-appointment needs --note-client. ${USAGE}`);
  if (noteAppointmentId !== undefined && !/^[1-9]\d*$/.test(noteAppointmentId)) {
    throw new UsageError(`--note-appointment takes a positive appointment ID, got ${noteAppointmentId}`);
  }
  const contactLog = argv.includes('--contact-log');
  const commit = argv.includes('--commit');
  if (contactLog && noteClientId === undefined) throw new UsageError(`--contact-log needs --note-client. ${USAGE}`);
  if (contactLog && noteAppointmentId !== undefined) throw new UsageError(`--contact-log takes no --note-appointment. ${USAGE}`);
  if (commit && !contactLog) throw new UsageError(`--commit needs --contact-log. ${USAGE}`);
  const known = new Set([
    '--url', '--control', '--stored', '--forget-token', '--keep-token', '--refresh-stored', '--no-reuse', '--key-only', '--discovery', '--contact-log', '--commit',
    '--code', code, '--note-client', noteClientId, '--note-appointment', noteAppointmentId,
  ]);
  if (argv.some((a) => !known.has(a))) throw new UsageError(USAGE);
  return {
    urlOnly,
    code,
    ...(noteClientId ? { noteClientId } : {}),
    ...(noteAppointmentId ? { noteAppointmentId } : {}),
    ...(contactLog ? { contactLog } : {}),
    ...(commit ? { commit } : {}),
    ...(control ? { control } : {}),
    ...(keepToken ? { keepToken } : {}),
    ...(stored ? { stored } : {}),
    ...(forget ? { forgetToken: forget } : {}),
    ...(refreshStored ? { refreshStored } : {}),
    ...(noReuse ? { noReuse } : {}),
    ...(keyOnly ? { keyOnly } : {}),
    ...(discovery ? { discovery } : {}),
  };
}

export const pawprint = (value: unknown) =>
  typeof value === 'string' && value ? `${value.slice(0, 12)}… (len ${value.length})` : '(absent)';

const b64url = (buf: Buffer) => buf.toString('base64url');

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';

export function pkceChallenge(verifier: string): string {
  return b64url(createHash('sha256').update(verifier).digest());
}

export function decodeJwt(token: string): Record<string, unknown> | undefined {
  try {
    const payload = token.split('.')[1];
    return payload ? (JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const ROUTING_CLAIMS = new Set(['iss', 'aud', 'scope', 'UserType', 'idp', 'client_id', 'amr', 'exp', 'iat', 'nbf']);
const ROUTING_PATTERN = /site|subscriber|staff|studio|location|tenant|role/i;
const CLAIM_NAMES_EMBEDDING_LOGIN_NAME = /unique/i;

export function summariseClaims(claims: Record<string, unknown> | undefined): string {
  if (!claims) return '(not a readable JWT/JSON object)';
  const shown: Record<string, unknown> = {};
  const hidden: string[] = [];
  for (const [key, value] of Object.entries(claims)) {
    if (CLAIM_NAMES_EMBEDDING_LOGIN_NAME.test(key)) hidden.push(key);
    else if (ROUTING_CLAIMS.has(key) || ROUTING_PATTERN.test(key)) shown[key] = value;
    else hidden.push(key);
  }
  return `${JSON.stringify(shown)} | hidden claims: ${hidden.sort().join(', ') || '(none)'}`;
}

export function summariseApiBody(text: string): string {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return `non-JSON body (len ${text.length})`;
  }
  if (!body || typeof body !== 'object') return 'empty body';
  const obj = body as Record<string, unknown>;
  const parts: string[] = [];
  const error = obj.Error as Record<string, unknown> | undefined;
  if (error) parts.push(`Error ${String(error.Code)}: ${String(error.Message)}`);
  const pagination = obj.PaginationResponse as Record<string, unknown> | undefined;
  if (pagination) parts.push(`TotalResults ${String(pagination.TotalResults)}`);
  for (const [key, value] of Object.entries(obj)) if (Array.isArray(value)) parts.push(`${key}[${value.length}]`);
  return parts.join(' | ') || `keys: ${Object.keys(obj).join(', ')}`;
}

export function makeAuthorizeUrl(cfg: ProbeConfig, verifier: string, state: string, nonce: string): string {
  const q = new URLSearchParams({ client_id: cfg.clientId, redirect_uri: cfg.redirectUri, scope: cfg.scope, state, nonce });
  q.set('response_type', cfg.responseType);
  q.set('response_mode', cfg.responseMode);
  q.set('code_challenge', pkceChallenge(verifier));
  q.set('code_challenge_method', 'S256');
  if (cfg.subscriberId) q.set('subscriberId', cfg.subscriberId);
  if (cfg.staff) q.set('staff', 'true');
  return `${AUTH_URL}?${q.toString()}`;
}

export function clientAuthentication(cfg: ProbeConfig): { params: Record<string, string>; headers: Record<string, string> } {
  if (cfg.clientType !== 'web') return { params: { client_id: cfg.clientId }, headers: {} };
  if (cfg.clientAuth === 'post') return { params: { client_id: cfg.clientId, client_secret: cfg.clientSecret }, headers: {} };
  const basic = Buffer.from(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`).toString('base64');
  return { params: {}, headers: { Authorization: `Basic ${basic}` } };
}

interface FormResult {
  status: number;
  body: Record<string, unknown>;
}

async function postForm(url: string, params: Record<string, string>, headers: Record<string, string> = {}, http: Http = defaultHttp): Promise<FormResult> {
  const res = await http(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  return { status: res.status, body: parseJsonObject(text) ?? { nonJsonLength: text.length } };
}

async function tokenRequest(cfg: ProbeConfig, params: Record<string, string>, http: Http, url = TOKEN_URL): Promise<FormResult> {
  const auth = clientAuthentication(cfg);
  return postForm(url, { ...params, ...auth.params }, auth.headers, http);
}

export function refreshGrant(cfg: ProbeConfig, refreshToken: string, http: Http = defaultHttp): Promise<FormResult> {
  return tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: refreshToken, scope: cfg.scope }, http);
}

const tokenError = (body: Record<string, unknown>) => JSON.stringify({ error: body.error, error_description: body.error_description });

function waitForCallback(port: number): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const params =
          req.method === 'POST'
            ? Object.fromEntries(new URLSearchParams(raw))
            : Object.fromEntries(new URL(req.url ?? '/', 'http://127.0.0.1').searchParams);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h2>Mindbody OAuth probe</h2><p>Callback received. You can close this window.</p>');
        server.close();
        resolve(params);
      });
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => console.log(`Listening for the callback on http://127.0.0.1:${port} …`));
    setTimeout(() => {
      server.close();
      reject(new Error('Timed out after 5 minutes waiting for the callback'));
    }, 5 * 60 * 1000).unref();
  });
}

interface ApiAnswer {
  status: number;
  text: string;
  json: Record<string, unknown> | undefined;
}

const NO_ANSWER_STATUS = 0;

async function answerOrFailure(request: Promise<ApiAnswer>): Promise<ApiAnswer> {
  try {
    return await request;
  } catch (err) {
    return { status: NO_ANSWER_STATUS, text: err instanceof Error ? err.message : String(err), json: undefined };
  }
}

const describeAnswer = (answer: ApiAnswer): string =>
  answer.status === NO_ANSWER_STATUS ? `request failed: ${answer.text}` : `HTTP ${answer.status} — ${summariseApiBody(answer.text)}`;

const describeStatus = (answer: ApiAnswer): string => (answer.status === NO_ANSWER_STATUS ? describeAnswer(answer) : `HTTP ${answer.status}`);

const isSuccess = (answer: ApiAnswer): boolean => answer.status >= 200 && answer.status < 300;

async function apiRequest(
  cfg: ProbeConfig,
  accessToken: string | undefined,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown,
  http: Http = defaultHttp
): Promise<ApiAnswer> {
  const res = await http(`${cfg.apiUrl}${path}`, {
    method,
    headers: {
      'Api-Key': cfg.apiKey,
      ...(cfg.omitSiteId ? {} : { SiteId: cfg.siteId }),
      ...(accessToken === undefined ? {} : { Authorization: `Bearer ${accessToken}` }),
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, json: parseJsonObject(text) };
}

async function callApi(cfg: ProbeConfig, accessToken: string, path: string, http: Http = defaultHttp): Promise<string> {
  try {
    const res = await apiRequest(cfg, accessToken, 'GET', path, undefined, http);
    return `HTTP ${res.status} — ${summariseApiBody(res.text)}`;
  } catch (err) {
    return `request failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export const isProductionSite = (siteId: string) => siteId !== '-99';

export function tokenSiteId(claims: Record<string, unknown> | undefined): string | undefined {
  return routingClaim(claims, 'SubscriberId');
}

export function isTestClient(client: Record<string, unknown>): boolean {
  return [client.FirstName, client.LastName].some((name) => typeof name === 'string' && /\btest\b/i.test(name));
}

export function isAllowedWriteTarget(siteId: string, client: Record<string, unknown>): boolean {
  return !isProductionSite(siteId) || isTestClient(client);
}

export function noteAuthor(note: Record<string, unknown>): Record<string, unknown> {
  return {
    Id: note.Id,
    StaffDisplayName: note.StaffDisplayName,
    StaffFirstName: note.StaffFirstName,
    StaffLastName: note.StaffLastName,
    AppointmentId: note.AppointmentId,
    EntryDate: note.EntryDate,
    SiteId: note.SiteId,
  };
}

async function checkWriteTarget(cfg: ProbeConfig, accessToken: string, clientId: string, tokenSite: string | undefined, http: Http): Promise<boolean> {
  if (cfg.omitSiteId) {
    console.error('Refused: the attribution test needs the SiteId header; unset MB_OAUTH_OMIT_SITE_ID.');
    return false;
  }
  if (tokenSite !== undefined && tokenSite !== cfg.siteId) {
    console.error(`Refused: the token names site ${tokenSite}, not ${cfg.siteId}. Sign in with MB_OAUTH_SUBSCRIBER_ID=${cfg.siteId}.`);
    return false;
  }
  const lookup = await apiRequest(cfg, accessToken, 'GET', `/client/clients?ClientIds=${clientId}&Limit=2`, undefined, http);
  const clients = Array.isArray(lookup.json?.Clients) ? (lookup.json.Clients as Record<string, unknown>[]) : [];
  if (lookup.status !== 200 || clients.length !== 1) {
    console.error(`Refused: client lookup gave HTTP ${lookup.status} — ${summariseApiBody(lookup.text)}`);
    return false;
  }
  if (!isAllowedWriteTarget(cfg.siteId, clients[0])) {
    console.error('Refused: on a production site the client\'s first or last name must contain the word "test".');
    return false;
  }
  console.log(isProductionSite(cfg.siteId) ? 'Client is a test client (name not printed).' : 'Sandbox client (name not checked or printed).');
  return true;
}

export function contactLogCreator(log: Record<string, unknown> | undefined): Record<string, unknown> {
  const by = (log?.CreatedBy ?? undefined) as Record<string, unknown> | undefined;
  return {
    Id: log?.Id,
    CreatedBy: by ? { Id: by.Id, FirstName: by.FirstName, LastName: by.LastName, DisplayName: by.DisplayName } : by,
    CreatedDateTime: log?.CreatedDateTime,
  };
}

export function claimStaffIdMatch(loginStaffId: string, log: Record<string, unknown> | undefined, source: string): string {
  const by = log?.CreatedBy as Record<string, unknown> | null | undefined;
  const createdById = by && (typeof by.Id === 'number' || typeof by.Id === 'string') ? String(by.Id) : undefined;
  const verdict = createdById === undefined ? 'no CreatedBy.Id to compare' : yesNo(createdById === loginStaffId);
  return `Q7 UniqueSubscriberClaim staff ID equals CreatedBy.Id (${source}): ${verdict}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function contactLogStartDate(now: Date): string {
  return new Date(now.getTime() - DAY_MS).toISOString().slice(0, 10);
}

export async function runContactLogTest(
  cfg: ProbeConfig,
  accessToken: string,
  clientId: string,
  label: string,
  tokenSite: string | undefined,
  commit: boolean,
  loginStaffId?: string,
  http: Http = defaultHttp
): Promise<number> {
  console.log(`\n--- Attribution test, contact log (${label}) on client ${clientId}, site ${cfg.siteId}${isProductionSite(cfg.siteId) ? ' [PRODUCTION]' : ''} ---`);
  if (!(await checkWriteTarget(cfg, accessToken, clientId, tokenSite, http))) return 1;
  const body = {
    ClientId: clientId,
    Text: `${NOTE_PREFIX} (${label}) ${new Date().toISOString()}; safe to delete`,
    ContactMethod: 'Email',
    IsComplete: true,
  };

  const dry = await apiRequest(cfg, accessToken, 'POST', '/client/addcontactlog', { ...body, Test: true }, http);
  console.log(`Dry run (Test: true, nothing saved): HTTP ${dry.status} | ${dry.status === 200 ? JSON.stringify(contactLogCreator(dry.json)) : summariseApiBody(dry.text)}`);
  if (!commit) return dry.status === 200 ? 0 : 1;
  const dryBy = dry.json?.CreatedBy as Record<string, unknown> | null | undefined;
  if (dry.status === 200 && dryBy && dryBy.Id) {
    console.log('The dry run already names a creator, so no real contact log is added.');
    if (loginStaffId !== undefined) console.log(claimStaffIdMatch(loginStaffId, dry.json, 'dry run'));
    return 0;
  }

  const added = await apiRequest(cfg, accessToken, 'POST', '/client/addcontactlog', body, http);
  const logId = added.json?.Id;
  if (added.status !== 200 || (typeof logId !== 'number' && typeof logId !== 'string')) {
    console.error(`Add failed: HTTP ${added.status} — ${summariseApiBody(added.text)}`);
    return 1;
  }
  console.log(`Added contact log ${String(logId)}. Add response: ${JSON.stringify(contactLogCreator(added.json))}`);

  const range = `ClientId=${clientId}&StartDate=${contactLogStartDate(new Date())}&EndDate=2100-12-31&Limit=200`;
  let code = 0;
  const read = await answerOrFailure(apiRequest(cfg, accessToken, 'GET', `/client/contactlogs?${range}`, undefined, http));
  const logs = Array.isArray(read.json?.ContactLogs) ? (read.json.ContactLogs as Record<string, unknown>[]) : [];
  const readBack = logs.find((l) => String(l.Id) === String(logId));
  if (readBack) console.log(`Read-back: ${JSON.stringify(contactLogCreator(readBack))}`);
  else {
    console.error(`Read-back did not find contact log ${String(logId)}: ${describeAnswer(read)}`);
    code = 1;
  }
  if (loginStaffId !== undefined) console.log(claimStaffIdMatch(loginStaffId, readBack ?? added.json, readBack ? 'read-back' : 'add response'));

  const del = await answerOrFailure(apiRequest(cfg, accessToken, 'DELETE', `/client/deletecontactlog?ClientId=${clientId}&ContactLogId=${String(logId)}`, undefined, http));
  const after = await answerOrFailure(apiRequest(cfg, accessToken, 'GET', `/client/contactlogs?${range}`, undefined, http));
  const left = Array.isArray(after.json?.ContactLogs) && (after.json.ContactLogs as Record<string, unknown>[]).some((l) => String(l.Id) === String(logId));
  if (!isSuccess(del) || left || after.status !== 200) {
    console.error(`DELETE NOT CONFIRMED for contact log ${String(logId)} (${describeStatus(del)}, still listed: ${after.status === 200 ? left : 'unknown'}). Remove it in the web app; its text starts "${NOTE_PREFIX}".`);
    return 1;
  }
  console.log(`Deleted contact log ${String(logId)} (HTTP ${del.status}); a re-read no longer lists it.`);
  return code;
}

export async function runNoteTest(
  cfg: ProbeConfig,
  accessToken: string,
  clientId: string,
  label: string,
  tokenSite?: string,
  appointmentId?: string,
  http: Http = defaultHttp
): Promise<number> {
  const where = appointmentId ? `client ${clientId}, appointment ${appointmentId}` : `client ${clientId}`;
  console.log(`\n--- Attribution test, formula note (${label}) on ${where}, site ${cfg.siteId}${isProductionSite(cfg.siteId) ? ' [PRODUCTION]' : ''} ---`);
  if (!(await checkWriteTarget(cfg, accessToken, clientId, tokenSite, http))) return 1;
  if (appointmentId) {
    const appt = await apiRequest(
      cfg,
      accessToken,
      'GET',
      `/appointment/staffappointments?AppointmentIds=${appointmentId}&StartDate=2000-01-01&EndDate=2100-12-31&Limit=2`,
      undefined,
      http
    );
    const appts = Array.isArray(appt.json?.Appointments) ? (appt.json.Appointments as Record<string, unknown>[]) : [];
    if (appt.status !== 200 || appts.length !== 1 || String(appts[0].ClientId) !== clientId) {
      console.error(`Refused: appointment ${appointmentId} was not found for client ${clientId} (HTTP ${appt.status}, ${appts.length} found).`);
      return 1;
    }
    console.log(`Appointment ${appointmentId} belongs to the client; its staff ID is ${String(appts[0].StaffId)}.`);
  }

  const note = `${NOTE_PREFIX} (${label}) ${new Date().toISOString()}; safe to delete`;
  const added = await apiRequest(
    cfg,
    accessToken,
    'POST',
    '/client/addclientformulanote',
    { ClientId: clientId, Note: note, ...(appointmentId ? { AppointmentId: Number(appointmentId) } : {}) },
    http
  );
  const noteId = added.json?.Id;
  if (added.status !== 200 || (typeof noteId !== 'number' && typeof noteId !== 'string')) {
    console.error(`Add failed: HTTP ${added.status} — ${summariseApiBody(added.text)}`);
    return 1;
  }
  console.log(`Added note ${String(noteId)}. Add response author: ${JSON.stringify(noteAuthor(added.json ?? {}))}`);

  let code = 0;
  const read = await answerOrFailure(apiRequest(cfg, accessToken, 'GET', `/client/clientformulanotes?ClientId=${clientId}&Limit=200`, undefined, http));
  const notes = Array.isArray(read.json?.FormulaNotes) ? (read.json.FormulaNotes as Record<string, unknown>[]) : [];
  const readBack = notes.find((n) => String(n.Id) === String(noteId));
  if (readBack) console.log(`Read-back author: ${JSON.stringify(noteAuthor(readBack))}`);
  else {
    console.error(`Read-back did not find note ${String(noteId)}: ${describeAnswer(read)}`);
    code = 1;
  }

  const del = await answerOrFailure(apiRequest(cfg, accessToken, 'DELETE', `/client/clientformulanote?ClientId=${clientId}&FormulaNoteId=${String(noteId)}`, undefined, http));
  const after = await answerOrFailure(apiRequest(cfg, accessToken, 'GET', `/client/clientformulanotes?ClientId=${clientId}&Limit=200`, undefined, http));
  const left = Array.isArray(after.json?.FormulaNotes) && (after.json.FormulaNotes as Record<string, unknown>[]).some((n) => String(n.Id) === String(noteId));
  if (!isSuccess(del) || left || after.status !== 200) {
    console.error(`DELETE NOT CONFIRMED for note ${String(noteId)} (${describeStatus(del)}, still listed: ${after.status === 200 ? left : 'unknown'}). Remove it in the web app; its text starts "${NOTE_PREFIX}".`);
    return 1;
  }
  console.log(`Deleted note ${String(noteId)} (HTTP ${del.status}); a re-read no longer lists it.`);
  return code;
}

export type IssuedUserToken = { token: string } | { refused: string };

export async function issueUserToken(cfg: ProbeConfig, http: Http = defaultHttp): Promise<IssuedUserToken> {
  if (!cfg.sourceName || !cfg.sourcePassword) return { refused: 'MINDBODY_SOURCE_NAME or MINDBODY_SOURCE_PASSWORD is not set' };
  const res = await http(`${cfg.apiUrl}/usertoken/issue`, {
    method: 'POST',
    headers: { 'Api-Key': cfg.apiKey, SiteId: cfg.siteId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ Username: cfg.sourceName, Password: cfg.sourcePassword }),
  });
  const text = await res.text();
  const body = parseJsonObject(text);
  const token = body?.AccessToken;
  if (res.status === 200 && isNonEmptyString(token)) return { token };
  const error = body?.Error as Record<string, unknown> | undefined;
  return { refused: `/usertoken/issue HTTP ${res.status}, error ${error?.Code === undefined ? '(none)' : String(error.Code)}` };
}

async function issueSourceUserToken(cfg: ProbeConfig, http: Http): Promise<string> {
  if (!cfg.sourceName || !cfg.sourcePassword) throw new UsageError('--control needs MINDBODY_SOURCE_NAME and MINDBODY_SOURCE_PASSWORD.');
  const issued = await issueUserToken(cfg, http);
  if ('refused' in issued) throw new Error(issued.refused);
  return issued.token;
}

export type ComparisonToken = { token: string; state: string } | { unmeasured: string };

export async function runKeyOnlyComparison(
  cfg: ProbeConfig,
  paths: string[],
  token: ComparisonToken,
  http: Http = defaultHttp,
  now: Date = new Date()
): Promise<number> {
  console.log(`=== Mindbody OAuth probe: API key alone vs a user token, site ${cfg.siteId} (Q9) ===`);
  console.log('Key only: Api-Key and SiteId headers, no Authorization header.');
  console.log(`Token: ${'unmeasured' in token ? `unmeasured (${token.unmeasured})` : token.state}`);
  console.log(`${paths.length} GET paths from src/; paged paths send Limit and Offset. Only status, error code and counts are printed.\n`);
  const ctx: PlanContext = { ids: {}, today: now.toISOString().slice(0, 10), siteId: cfg.siteId };
  let failures = 0;
  for (const { path, plan } of orderPaths(paths)) {
    if (!plan) {
      console.log(`${path} | skipped: no request plan in KEY_ONLY_PLANS`);
      continue;
    }
    const planned = plan.params(ctx);
    if ('skip' in planned) {
      console.log(`${path} | skipped: ${planned.skip}`);
      continue;
    }
    const url = requestQuery(path, planned.params);
    try {
      const keyOnly = await apiRequest(cfg, undefined, 'GET', url, undefined, http);
      const withToken = 'token' in token ? await apiRequest(cfg, token.token, 'GET', url, undefined, http) : undefined;
      const tokenShape = withToken ? responseShape(withToken.status, withToken.text) : { unmeasured: 'unmeasured' in token ? token.unmeasured : '' };
      console.log(formatComparisonRow(path, responseShape(keyOnly.status, keyOnly.text), tokenShape));
      harvestIds(plan, ctx, [withToken?.status === 200 ? withToken.json : undefined, keyOnly.status === 200 ? keyOnly.json : undefined]);
    } catch (err) {
      failures++;
      console.log(`${path} | request failed: ${err instanceof Error ? err.name : 'error'}`);
    }
  }
  const sources = Object.entries(ctx.ids).map(([key, id]) => `${key} from ${id.source}`);
  console.log(`\nIDs used (values not printed): ${sources.join(', ') || '(none)'}`);
  return failures ? 1 : 0;
}

export async function runDiscovery(http: Http = defaultHttp): Promise<number> {
  console.log(`=== OIDC discovery (Q8): ${DISCOVERY_URL} ===`);
  const res = await http(DISCOVERY_URL);
  const doc = parseJsonObject(await res.text());
  if (res.status !== 200 || !doc) {
    console.error(`Discovery failed: HTTP ${res.status}`);
    return 1;
  }
  for (const line of summariseDiscovery(doc)) console.log(line);
  return 0;
}

export interface RefreshOutcome {
  code: number;
  accessToken?: string;
  accessExpiresIn?: number;
  refreshToken?: string;
  refreshBody?: Record<string, unknown>;
}

function accepted(res: FormResult): res is FormResult & { body: { access_token: string } } {
  return res.status === 200 && isNonEmptyString(res.body.access_token);
}

const refusesTheToken = (res: FormResult): boolean => res.body.error === 'invalid_grant';

function describeRefusal(res: FormResult): string {
  const code = tokenErrorCode(res.body);
  return refusesTheToken(res) ? `refused (${code})` : `no verdict (${code}): the server did not judge the token`;
}

export function tokenLifetimeSeconds(body: Record<string, unknown>): number | undefined {
  const seconds = Number(body.expires_in);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

function outcomeFrom(res: FormResult & { body: { access_token: string } }, fallbackRefresh: string | undefined): RefreshOutcome {
  const next = isNonEmptyString(res.body.refresh_token) ? res.body.refresh_token : fallbackRefresh;
  return { code: 0, accessToken: res.body.access_token, accessExpiresIn: tokenLifetimeSeconds(res.body), refreshToken: next, refreshBody: res.body };
}

export async function runRefreshChecks(
  cfg: ProbeConfig,
  accessToken: string,
  refreshToken: string,
  http: Http = defaultHttp,
  testReuse = true
): Promise<RefreshOutcome> {
  console.log('\n--- Refresh token grant (Q2-Q4) ---');
  const first = await refreshGrant(cfg, refreshToken, http);
  if (!accepted(first)) {
    console.error(`Q2 refresh grant refused: HTTP ${first.status} ${tokenError(first.body)}`);
    return { code: 1 };
  }
  const newAccess = first.body.access_token;
  const returned = isNonEmptyString(first.body.refresh_token) ? first.body.refresh_token : undefined;
  const rotated = returned !== undefined && returned !== refreshToken;
  console.log(
    `Q2 refresh grant: HTTP 200 | new access_token ${pawprint(newAccess)} | access token changed: ${yesNo(newAccess !== accessToken)} | refresh_token in response: ${yesNo(returned !== undefined)} | rotated: ${yesNo(rotated)} | lifetimes: ${statedLifetimes(first.body)}`
  );
  console.log(formatClaimComparison('refreshed access token vs original', decodeJwt(accessToken), decodeJwt(newAccess)));
  console.log(`/client/clients?limit=5 after refresh: ${await callApi(cfg, newAccess, '/client/clients?limit=5', http)}`);

  let latest = outcomeFrom(first, refreshToken);
  if (!testReuse) {
    console.log('Q3 skipped (--no-reuse): the old refresh token was not sent again.');
    return latest;
  }
  const reuse = await refreshGrant(cfg, refreshToken, http);
  console.log(`Q3 second use of the original refresh token: HTTP ${reuse.status} ${accepted(reuse) ? 'accepted' : describeRefusal(reuse)}`);
  if (accepted(reuse)) latest = outcomeFrom(reuse, latest.refreshToken);
  else if (rotated && refusesTheToken(reuse)) {
    const after = await refreshGrant(cfg, returned, http);
    const revoked = refusesTheToken(after);
    const finding = accepted(after) ? 'accepted (the reuse did not revoke it)' : `${describeRefusal(after)}${revoked ? ': the reuse revoked the newer token too' : ''}`;
    console.log(`Q3 the newer refresh token after that refused reuse: HTTP ${after.status} ${finding}`);
    if (accepted(after)) latest = outcomeFrom(after, returned);
    else if (revoked) latest = { ...latest, refreshToken: undefined };
  }
  return latest;
}

export function refreshExpiry(body: Record<string, unknown> | undefined, now: Date): string | undefined {
  const seconds = Number(body?.refresh_token_expires_in);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(now.getTime() + seconds * 1000).toISOString() : undefined;
}

interface SavedState {
  state: string;
  nonce: string;
  verifier: string;
}

function loadSavedState(): SavedState {
  let saved: Partial<SavedState>;
  try {
    saved = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as Partial<SavedState>;
  } catch {
    throw new Error(`No saved PKCE state at ${STATE_FILE}; run with --url first`);
  }
  if (!saved.state || !saved.nonce || !saved.verifier) throw new Error(`Saved state at ${STATE_FILE} is incomplete; run with --url again`);
  return saved as SavedState;
}

async function exerciseToken(cfg: ProbeConfig, accessToken: string, args: ProbeArgs, label: string, tokenSite: string | undefined, http: Http): Promise<number> {
  console.log('\n--- Public API v6 with the bearer token ---');
  for (const path of ['/site/sites', '/client/clients?limit=5', '/staff/staff?limit=5']) {
    console.log(`${path}: ${await callApi(cfg, accessToken, path, http)}`);
  }
  if (!args.noteClientId) return 0;
  const loginStaffId = parseUniqueSubscriberClaim(decodeJwt(accessToken))?.staffId;
  return args.contactLog
    ? runContactLogTest(cfg, accessToken, args.noteClientId, label, tokenSite, Boolean(args.commit), loginStaffId, http)
    : runNoteTest(cfg, accessToken, args.noteClientId, label, tokenSite, args.noteAppointmentId, http);
}

export async function keepTokens(
  cfg: ProbeConfig,
  latest: RefreshOutcome & { accessToken: string },
  accessClaims: Record<string, unknown> | undefined,
  signInLifetimeSeconds: number | undefined,
  store: TokenStoreContext
): Promise<void> {
  const lifetimeSeconds = latest.accessExpiresIn ?? signInLifetimeSeconds;
  if (lifetimeSeconds === undefined) console.log('\nAccess token not kept: no response stated its lifetime.');
  else {
    const kept = await saveToken(latest.accessToken, cfg.siteId, lifetimeSeconds, store);
    console.log(`\nKept the access token in the OS secret store for site ${cfg.siteId} until ${kept.expiresAt}; reuse it with --stored.`);
  }
  if (!latest.refreshToken) {
    console.log('No usable refresh token to keep.');
    return;
  }
  const now = new Date();
  const entry: StoredRefreshToken = {
    refreshToken: latest.refreshToken,
    siteId: cfg.siteId,
    clientId: cfg.clientId,
    issuedAt: now.toISOString(),
    signedInAt: now.toISOString(),
    expiresAt: refreshExpiry(latest.refreshBody, now),
    userType: routingClaim(accessClaims, 'UserType'),
    subscriberId: tokenSiteId(accessClaims),
  };
  await saveRefreshToken(entry, store);
  console.log(`Kept the refresh token in the OS secret store for site ${cfg.siteId}; test it again after 24 h with --refresh-stored.`);
}

async function runStoredRefresh(cfg: ProbeConfig, args: ProbeArgs, store: TokenStoreContext, http: Http): Promise<number> {
  console.log(`=== Mindbody OAuth probe: kept refresh token for site ${cfg.siteId} (Q5) ===`);
  const kept = await loadRefreshToken(cfg.siteId, cfg.clientId, store);
  if ('problem' in kept) {
    console.error(`No usable kept refresh token: ${kept.problem}. Sign in again with --url, then --code <code> --keep-token.`);
    return 1;
  }
  const now = new Date();
  const age = hoursBetween(kept.issuedAt, now);
  console.log(
    `Kept refresh token ${pawprint(kept.refreshToken)} | issued ${kept.issuedAt} (${age} h ago) | signed in ${kept.signedInAt} (${hoursBetween(kept.signedInAt, now)} h ago) | stated expiry ${kept.expiresAt ?? '(none stated)'}`
  );
  const res = await refreshGrant(cfg, kept.refreshToken, http);
  if (!accepted(res)) {
    console.error(`Q5 refresh token ${age} h old: HTTP ${res.status} refused (${tokenErrorCode(res.body)})`);
    return 1;
  }
  const access = res.body.access_token;
  const next = isNonEmptyString(res.body.refresh_token) ? res.body.refresh_token : undefined;
  const rotated = next !== undefined && next !== kept.refreshToken;
  console.log(`Q5 refresh token ${age} h old: HTTP 200 accepted | new access_token ${pawprint(access)} | rotated: ${yesNo(rotated)} | lifetimes: ${statedLifetimes(res.body)}`);
  const claims = decodeJwt(access);
  console.log(formatClaimComparison('refreshed access token vs sign-in', { UserType: kept.userType, SubscriberId: kept.subscriberId }, claims));
  console.log(formatEmailFacts('refreshed access token', emailFacts(claims, parseUniqueSubscriberClaim(claims))));
  if (rotated) {
    await saveRefreshToken({ ...kept, refreshToken: next, issuedAt: now.toISOString(), expiresAt: refreshExpiry(res.body, now) ?? kept.expiresAt }, store);
    console.log('Kept the rotated refresh token in the OS secret store.');
  }
  const expiresIn = tokenLifetimeSeconds(res.body);
  if (expiresIn !== undefined) await saveToken(access, cfg.siteId, expiresIn, store);
  const result = await exerciseToken(cfg, access, args, 'OAuth staff', tokenSiteId(claims) ?? '(none)', http);
  console.log('\nDone. No full token or secret was printed.');
  return result;
}

async function runKeyOnly(cfg: ProbeConfig, args: ProbeArgs, store: TokenStoreContext, http: Http): Promise<number> {
  if (isProductionSite(cfg.siteId)) throw new UsageError('--key-only runs on the sandbox (MINDBODY_SITE_ID=-99) only.');
  if (cfg.omitSiteId) throw new UsageError('--key-only needs the SiteId header; unset MB_OAUTH_OMIT_SITE_ID.');
  let token: ComparisonToken;
  if (args.stored) {
    const kept = await loadToken(cfg.siteId, store);
    const claims = 'problem' in kept ? undefined : decodeJwt(kept.accessToken);
    token =
      'problem' in kept
        ? { unmeasured: `no kept OAuth token: ${kept.problem}` }
        : { token: kept.accessToken, state: `kept OAuth token, UserType ${routingClaim(claims, 'UserType') ?? '(absent)'}, SubscriberId ${tokenSiteId(claims) ?? '(absent)'}` };
  } else {
    const issued = await issueUserToken(cfg, http);
    token = 'token' in issued ? { token: issued.token, state: 'source-user token from /usertoken/issue (HTTP 200)' } : { unmeasured: issued.refused };
  }
  return runKeyOnlyComparison(cfg, serverGetPaths(readServerSources(SRC_DIR)), token, http);
}

export async function runProbe(
  cfg: ProbeConfig,
  args: ProbeArgs,
  store: TokenStoreContext = defaultSatContext(),
  http: Http = defaultHttp
): Promise<number> {
  if (args.discovery) return runDiscovery(http);
  if (args.keyOnly) return runKeyOnly(cfg, args, store, http);
  if (args.forgetToken) {
    const failures: string[] = [];
    for (const forget of [forgetToken, forgetRefreshToken]) {
      try {
        await forget(cfg.siteId, store);
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (failures.length > 0) throw new Error(failures.join('; '));
    console.log(`Deleted any kept OAuth access and refresh tokens for site ${cfg.siteId}.`);
    return 0;
  }
  if (args.refreshStored) return runStoredRefresh(cfg, args, store, http);
  if (args.stored) {
    console.log(`=== Mindbody OAuth probe: kept token for site ${cfg.siteId} ===`);
    const kept = await loadToken(cfg.siteId, store);
    if ('problem' in kept) {
      console.error(`No usable kept token: ${kept.problem}. Sign in again with --url, then --code <code> --keep-token.`);
      return 1;
    }
    console.log(`Kept token ${pawprint(kept.accessToken)} | expires ${kept.expiresAt}`);
    console.log(`access_token claims: ${summariseClaims(decodeJwt(kept.accessToken))}`);
    const result = await exerciseToken(cfg, kept.accessToken, args, 'OAuth staff', tokenSiteId(decodeJwt(kept.accessToken)) ?? '(none)', http);
    console.log('\nDone. No full token or secret was printed.');
    return result;
  }
  if (args.control) {
    console.log('=== Mindbody OAuth probe: control (source-user token, no OAuth) ===');
    const token = await issueSourceUserToken(cfg, http);
    console.log(`Source-user token ${pawprint(token)}`);
    return args.contactLog
      ? runContactLogTest(cfg, token, args.noteClientId!, 'source user', undefined, Boolean(args.commit), undefined, http)
      : runNoteTest(cfg, token, args.noteClientId!, 'source user', undefined, args.noteAppointmentId, http);
  }
  if (!args.code && !args.urlOnly && cfg.responseMode === 'fragment') {
    throw new UsageError(
      'The callback listener cannot receive a fragment response: the browser never sends it. Run with --url, then --code <code>.'
    );
  }
  let saved: SavedState;
  if (args.code) {
    saved = loadSavedState();
  } else {
    saved = { state: randomBytes(16).toString('hex'), nonce: randomBytes(16).toString('hex'), verifier: b64url(randomBytes(32)) };
    writeFileSync(STATE_FILE, JSON.stringify({ ...saved, createdAt: new Date().toISOString() }), { mode: 0o600 });
  }

  console.log('=== Mindbody OAuth probe ===');
  console.log(`Client type : ${cfg.clientType}${cfg.clientType === 'web' ? ` (secret sent by client_secret_${cfg.clientAuth})` : ''}`);
  console.log(`Response    : ${cfg.responseType}, mode ${cfg.responseMode}`);
  console.log(`Redirect URI: ${cfg.redirectUri}`);
  console.log(`Scope       : ${cfg.scope}`);
  console.log(`Staff/site  : staff=${cfg.staff} subscriberId=${cfg.subscriberId || '(none)'} SiteId header=${cfg.omitSiteId ? '(omitted)' : cfg.siteId}`);

  if (!args.code) {
    console.log('\nOpen this URL in a browser and sign in:\n');
    console.log(makeAuthorizeUrl(cfg, saved.verifier, saved.state, saved.nonce));
    console.log('');
  }
  if (args.urlOnly) {
    console.log(`(--url: PKCE state saved to ${STATE_FILE}; run again with --code <code>.)`);
    return 0;
  }

  const params: Record<string, string> = args.code ? { code: args.code } : await waitForCallback(cfg.port);
  if (params.error) throw new Error(`Authorization error: ${params.error} ${params.error_description ?? ''}`);
  if (params.state && params.state !== saved.state) throw new Error('State mismatch between the callback and the saved request');
  if (!params.code) throw new Error(`No authorization code in callback (keys: ${Object.keys(params).join(', ')})`);
  console.log(`Authorization code: ${pawprint(params.code)}`);
  if (params.id_token) console.log(`callback id_token claims: ${summariseClaims(decodeJwt(params.id_token))}`);

  console.log('\n--- Code -> tokens ---');
  const exchange: Record<string, string> = {
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: cfg.redirectUri,
    scope: cfg.scope,
    code_verifier: saved.verifier,
  };
  if (cfg.subscriberId) exchange.subscriberId = cfg.subscriberId;
  const tokenRes = await tokenRequest(cfg, exchange, http);
  discardPkceStateSpentBySingleUseCode();
  if (tokenRes.status !== 200) {
    console.error(`Token exchange failed: HTTP ${tokenRes.status} ${tokenError(tokenRes.body)}`);
    return 1;
  }
  const accessToken = tokenRes.body.access_token;
  if (!isNonEmptyString(accessToken)) {
    console.error('Token exchange answered 200 without an access_token');
    return 1;
  }
  const refreshToken = tokenRes.body.refresh_token;
  const accessClaims = decodeJwt(accessToken);
  const login = parseUniqueSubscriberClaim(accessClaims);
  console.log(`HTTP 200 | access_token ${pawprint(accessToken)} | expires_in ${String(tokenRes.body.expires_in)}`);
  console.log(
    `Q1 refresh_token in token response: ${yesNo(isNonEmptyString(refreshToken))} ${pawprint(refreshToken)} | offline_access requested: ${yesNo(cfg.scope.split(/\s+/).includes('offline_access'))} | lifetimes stated: ${statedLifetimes(tokenRes.body)}`
  );
  console.log(`access_token claims: ${summariseClaims(accessClaims)}`);
  console.log(formatEmailFacts('access token', emailFacts(accessClaims, login)));
  if (isNonEmptyString(tokenRes.body.id_token)) {
    const idClaims = decodeJwt(tokenRes.body.id_token);
    console.log(`id_token claims: ${summariseClaims(idClaims)}`);
    console.log(formatEmailFacts('id_token', emailFacts(idClaims, parseUniqueSubscriberClaim(idClaims) ?? login)));
  }

  console.log('\n--- OIDC userinfo ---');
  try {
    const ui = await http(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
    const claims = parseJsonObject(await ui.text());
    console.log(`HTTP ${ui.status} | ${summariseClaims(claims)}`);
    if (ui.status === 200) console.log(formatEmailFacts('userinfo', emailFacts(claims, parseUniqueSubscriberClaim(claims) ?? login)));
  } catch (err) {
    console.log(`request failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  console.log(`\n--- Token introspection (best effort; ${cfg.clientType === 'web' ? 'with the client secret' : 'a native client has no secret'}) ---`);
  const intro = await tokenRequest(cfg, { token: accessToken }, http, INTROSPECT_URL);
  console.log(`HTTP ${intro.status} | ${intro.status === 200 ? summariseClaims(intro.body) : tokenError(intro.body)}`);

  let latest: RefreshOutcome = { code: 0, accessToken, accessExpiresIn: tokenLifetimeSeconds(tokenRes.body), refreshToken: isNonEmptyString(refreshToken) ? refreshToken : undefined, refreshBody: tokenRes.body };
  if (isNonEmptyString(refreshToken)) {
    latest = await runRefreshChecks(cfg, accessToken, refreshToken, http, !args.noReuse);
    if (latest.code !== 0) return latest.code;
  }

  const site = tokenSiteId(accessClaims) ?? '(none)';
  const currentAccess = latest.accessToken ?? accessToken;
  if (args.keepToken) {
    if (site !== cfg.siteId) {
      console.error(`Not kept: the token names site ${site}, not ${cfg.siteId}.`);
      return 1;
    }
    await keepTokens(cfg, { ...latest, accessToken: currentAccess }, accessClaims, tokenLifetimeSeconds(tokenRes.body), store);
  }

  const result = await exerciseToken(cfg, currentAccess, args, 'OAuth staff', site, http);

  console.log('\nDone. No full token, code or secret was printed; the only names printed are note authors.');
  return result;
}

function discardPkceStateSpentBySingleUseCode(): void {
  rmSync(STATE_FILE, { force: true });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes('-h') || argv.includes('--help')) {
    console.log(HELP);
    process.exit(0);
  }
  let code: number;
  try {
    const args = parseArgs(argv);
    code = await runProbe(loadConfig(process.env, configNeeds(args)), args);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(err.message);
      code = 2;
    } else {
      console.error('PROBE FAILED:', err instanceof Error ? err.message : String(err));
      code = 1;
    }
  }
  process.exit(code);
}
