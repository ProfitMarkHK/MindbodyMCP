#!/usr/bin/env bun
/**
 * Dev-only probe of Mindbody's OAuth 2.0 / OIDC sign-in, for the per-user identity investigation
 * (docs/oauth-investigation.md). It drives the real identity provider and Public API v6:
 *
 *   authorize -> callback -> code exchange -> userinfo -> introspection -> API v6 -> refresh -> API
 *
 * Secret handling. Every value comes from the environment, built by the local launcher
 * (scripts/mcp-launch.ts --run) from the sandbox ref file, which holds `op://` pointers only. The
 * launcher keeps the 1Password service account token out of this process. The probe reads no `.env` file. It never prints a token,
 * code or secret in full (12-character pawprints only), and it prints no personal claim: for
 * tokens and userinfo it lists the claim names and shows values only for routing claims (issuer,
 * audience, scope, user type, identity provider, and any claim naming a site, subscriber, staff or
 * studio). API answers are reduced to status, error code and row counts, never record contents.
 * The one exception is the attribution test, which prints the staff name a note is credited to.
 *
 * usage:
 *   bun run oauth:probe --url
 *   bun run oauth:probe --code <code> [--keep-token] [<target>]
 *   bun run oauth:probe --stored [<target>]
 *   bun run oauth:probe --forget-token
 *   bun run oauth:probe --control <target>
 *   bun run oauth:probe
 *   production: bun run oauth:probe:prod … (the launcher's prod --confirm-prod --run)
 *
 *   --url          print the authorize URL, save the PKCE state to a 0600 temp file, and stop
 *   --code <code>  exchange a code read from the browser URL, reusing the state saved by --url
 *   --keep-token   with --code: keep the access token in the OS secret store (as the SAT is kept),
 *                  one per site, until it expires (scripts/oauth-token-store.ts)
 *   --stored       no sign-in: reuse the kept token for MINDBODY_SITE_ID
 *   --forget-token delete the kept token for MINDBODY_SITE_ID
 *   --note-client <id>
 *                  the attribution test: add one formula note to that client with the token, read
 *                  back who Mindbody credits, then delete it. The client's first or last name must
 *                  contain the word "test", and an OAuth token must name the site it writes to.
 *                  This is the probe's only write.
 *   --note-appointment <id>
 *                  tie the note to that appointment, which must belong to the client. Mindbody
 *                  leaves a note's author fields empty without one (production, 2026-12-04)
 *   --contact-log  with --note-client: test a contact log instead of a formula note. Its CreatedBy is
 *                  documented as the creator. Sends a Test: true dry run only, which saves nothing
 *   --commit       with --contact-log: also add a real (complete, unassigned) log, read it back and
 *                  delete it
 *   --control      no OAuth: run the note test with the server's usual source-user token
 *                  (/usertoken/issue with MINDBODY_SOURCE_NAME and MINDBODY_SOURCE_PASSWORD)
 *   (neither)      listen on 127.0.0.1:MB_OAUTH_PORT for the callback. The developer portal only
 *                  accepts HTTPS redirect URIs, so this mode suits a client registered with a
 *                  loopback redirect, which the portal refused on 2026-11-18.
 *
 * Variables:
 *   MB_OAUTH_CLIENT_ID      (required) public client ID from the developer portal
 *   MB_OAUTH_CLIENT_TYPE    native (PKCE, default) | web
 *   MB_OAUTH_CLIENT_SECRET  web clients only; never a value in a file. The launcher resolves only
 *                           MINDBODY_* pointers, so a web client needs that filter widened first
 *   MB_OAUTH_REDIRECT_URI   default http://localhost:8787/callback
 *   MB_OAUTH_PORT           default 8787 (callback-listener mode)
 *   MB_OAUTH_SCOPE          default "openid email profile Mindbody.Api.Public.v6"
 *   MB_OAUTH_SUBSCRIBER_ID  site ID for a staff sign-in, e.g. -99
 *   MB_OAUTH_STAFF          true => staff=true on the authorize request
 *   MB_OAUTH_OMIT_SITE_ID   true => no SiteId header on the API calls
 *   MINDBODY_API_KEY        (required) API key for the v6 calls
 *   MINDBODY_SITE_ID        default -99 (the sandbox ref file pins no site)
 *   MINDBODY_API_URL        default https://api.mindbodyonline.com/public/v6
 *   MINDBODY_SOURCE_NAME, MINDBODY_SOURCE_PASSWORD   --control only
 *
 * Exit codes: 0 the flow ran; 1 a step failed; 2 a usage problem or a missing variable.
 *
 * Gate 13 rule 4 exempts this file, like scripts/mb-auth-check.ts: its job is to send a credential
 * outside the server's request path. It reads no list through pagination, so a truncated read
 * cannot reach a tool.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultSatContext } from './op-sat.ts';
import { forgetToken, loadToken, saveToken, type TokenStoreContext } from './oauth-token-store.ts';

const IDENTITY_BASE = 'https://signin.mindbodyonline.com';
const AUTH_URL = `${IDENTITY_BASE}/connect/authorize`;
const TOKEN_URL = `${IDENTITY_BASE}/connect/token`;
const USERINFO_URL = `${IDENTITY_BASE}/connect/userinfo`;
const INTROSPECT_URL = `${IDENTITY_BASE}/connect/introspect`;
export const STATE_FILE = join(tmpdir(), 'mindbody-mcp-oauth-probe-state.json');

export const USAGE =
  'usage: oauth-probe [--url | --code <code> [--keep-token] [<target>] | --stored [<target>] | --forget-token | --control <target>]; target: --note-client <id> [--note-appointment <id> | --contact-log [--commit]]';

/** The note the attribution test writes and deletes; it says what it is in case the delete fails. */
export const NOTE_PREFIX = 'MCP OAuth attribution probe';

export interface ProbeConfig {
  clientId: string;
  clientSecret: string;
  clientType: 'native' | 'web';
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

/** Builds the config from the environment alone. Throws UsageError on a missing or bad value. */
export function loadConfig(env: Record<string, string | undefined>): ProbeConfig {
  const get = (name: string, fallback = '') => env[name]?.trim() || fallback;
  const clientType = get('MB_OAUTH_CLIENT_TYPE', 'native').toLowerCase();
  if (clientType !== 'native' && clientType !== 'web') throw new UsageError(`Unknown MB_OAUTH_CLIENT_TYPE: ${clientType}`);
  const cfg: ProbeConfig = {
    clientId: get('MB_OAUTH_CLIENT_ID'),
    clientSecret: get('MB_OAUTH_CLIENT_SECRET'),
    clientType,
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
  if (!cfg.clientId) throw new UsageError('MB_OAUTH_CLIENT_ID is required. See docs/oauth-investigation.md.');
  if (!cfg.apiKey) throw new UsageError('MINDBODY_API_KEY is required. Run it with `bun run oauth:probe`.');
  if (cfg.clientType === 'web' && !cfg.clientSecret) throw new UsageError('MB_OAUTH_CLIENT_SECRET is required for a web client.');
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
}

/** The value after `flag`, or undefined when the flag is absent. A missing value is a usage error. */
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
  const code = flagValue(argv, '--code');
  const noteClientId = flagValue(argv, '--note-client');
  const noteAppointmentId = flagValue(argv, '--note-appointment');
  if ([urlOnly, Boolean(code), control, stored, forget].filter(Boolean).length > 1) throw new UsageError(USAGE);
  if (keepToken && !code) throw new UsageError(`--keep-token needs --code. ${USAGE}`);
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
    '--url', '--control', '--stored', '--forget-token', '--keep-token', '--contact-log', '--commit', '--code', code, '--note-client', noteClientId, '--note-appointment', noteAppointmentId,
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
  };
}

export const pawprint = (value: unknown) =>
  typeof value === 'string' && value ? `${value.slice(0, 12)}… (len ${value.length})` : '(absent)';

const b64url = (buf: Buffer) => buf.toString('base64url');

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
/** Routing-looking claims whose value embeds the user's login name (seen 2026-12-02 on a staff token). */
const IDENTIFYING_PATTERN = /unique/i;

/** Claim names, with values only for routing claims. Profile claims (name, email, sub) stay hidden. */
export function summariseClaims(claims: Record<string, unknown> | undefined): string {
  if (!claims) return '(not a readable JWT/JSON object)';
  const shown: Record<string, unknown> = {};
  const hidden: string[] = [];
  for (const [key, value] of Object.entries(claims)) {
    if (IDENTIFYING_PATTERN.test(key)) hidden.push(key);
    else if (ROUTING_CLAIMS.has(key) || ROUTING_PATTERN.test(key)) shown[key] = value;
    else hidden.push(key);
  }
  return `${JSON.stringify(shown)} | hidden claims: ${hidden.sort().join(', ') || '(none)'}`;
}

/** Status, error code and list sizes from a v6 answer, never the records themselves. */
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
  if (cfg.clientType === 'native') {
    q.set('response_type', 'code');
    q.set('response_mode', 'query');
    q.set('code_challenge', pkceChallenge(verifier));
    q.set('code_challenge_method', 'S256');
  } else {
    q.set('response_type', 'code id_token');
    q.set('response_mode', 'form_post');
  }
  if (cfg.subscriberId) q.set('subscriberId', cfg.subscriberId);
  if (cfg.staff) q.set('staff', 'true');
  return `${AUTH_URL}?${q.toString()}`;
}

async function postForm(url: string, params: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
  } catch {
    return { status: res.status, body: { nonJsonLength: text.length } };
  }
}

/** The error fields of a token-endpoint answer, never its tokens. */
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

async function apiRequest(
  cfg: ProbeConfig,
  accessToken: string,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: unknown
): Promise<{ status: number; text: string; json: Record<string, unknown> | undefined }> {
  const res = await fetch(`${cfg.apiUrl}${path}`, {
    method,
    headers: {
      'Api-Key': cfg.apiKey,
      ...(cfg.omitSiteId ? {} : { SiteId: cfg.siteId }),
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    json = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json };
}

async function callApi(cfg: ProbeConfig, accessToken: string, path: string): Promise<string> {
  try {
    const res = await apiRequest(cfg, accessToken, 'GET', path);
    return `HTTP ${res.status} — ${summariseApiBody(res.text)}`;
  } catch (err) {
    return `request failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** A site the probe may only write to with an explicit test client: anything but the -99 sandbox. */
export const isProductionSite = (siteId: string) => siteId !== '-99';

/** The site an OAuth token names, from its SubscriberId claim (any case), or undefined. */
export function tokenSiteId(claims: Record<string, unknown> | undefined): string | undefined {
  if (!claims) return undefined;
  const key = Object.keys(claims).find((k) => k.toLowerCase() === 'subscriberid');
  const value = key ? claims[key] : undefined;
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/** True when a first or last name contains the word "test", so the note lands on a test client only. */
export function isTestClient(client: Record<string, unknown>): boolean {
  return [client.FirstName, client.LastName].some((name) => typeof name === 'string' && /\btest\b/i.test(name));
}

/** The author fields of a formula note, the attribution evidence, and nothing of its text. */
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

/**
 * Guards shared by every write: the SiteId header is sent, an OAuth token names the site written
 * to, and the client is a test client. Prints the reason and returns false when one fails.
 */
async function checkWriteTarget(cfg: ProbeConfig, accessToken: string, clientId: string, tokenSite?: string): Promise<boolean> {
  if (cfg.omitSiteId) {
    console.error('Refused: the attribution test needs the SiteId header; unset MB_OAUTH_OMIT_SITE_ID.');
    return false;
  }
  if (tokenSite !== undefined && tokenSite !== cfg.siteId) {
    console.error(`Refused: the token names site ${tokenSite}, not ${cfg.siteId}. Sign in with MB_OAUTH_SUBSCRIBER_ID=${cfg.siteId}.`);
    return false;
  }
  const lookup = await apiRequest(cfg, accessToken, 'GET', `/client/clients?ClientIds=${clientId}&Limit=2`);
  const clients = Array.isArray(lookup.json?.Clients) ? (lookup.json.Clients as Record<string, unknown>[]) : [];
  if (lookup.status !== 200 || clients.length !== 1) {
    console.error(`Refused: client lookup gave HTTP ${lookup.status} — ${summariseApiBody(lookup.text)}`);
    return false;
  }
  if (!isTestClient(clients[0])) {
    console.error('Refused: the client\'s first or last name does not contain the word "test".');
    return false;
  }
  console.log('Client is a test client (name not printed).');
  return true;
}

/** Who a contact log names as its creator: the staff ID and names only, never its text. */
export function contactLogCreator(log: Record<string, unknown> | undefined): Record<string, unknown> {
  const by = (log?.CreatedBy ?? undefined) as Record<string, unknown> | undefined;
  return {
    Id: log?.Id,
    CreatedBy: by ? { Id: by.Id, FirstName: by.FirstName, LastName: by.LastName, DisplayName: by.DisplayName } : by,
    CreatedDateTime: log?.CreatedDateTime,
  };
}

/**
 * The contact-log attribution test. `CreatedBy` on a contact log is documented as the staff member
 * who created it. The first add is a `Test: true` dry run, which saves nothing. Only with `commit`
 * is a real, already-complete, unassigned log added, read back and deleted.
 */
export async function runContactLogTest(
  cfg: ProbeConfig,
  accessToken: string,
  clientId: string,
  label: string,
  tokenSite: string | undefined,
  commit: boolean
): Promise<number> {
  console.log(`\n--- Attribution test, contact log (${label}) on client ${clientId}, site ${cfg.siteId}${isProductionSite(cfg.siteId) ? ' [PRODUCTION]' : ''} ---`);
  if (!(await checkWriteTarget(cfg, accessToken, clientId, tokenSite))) return 1;
  const body = {
    ClientId: clientId,
    Text: `${NOTE_PREFIX} (${label}) ${new Date().toISOString()}; safe to delete`,
    ContactMethod: 'Email',
    IsComplete: true,
  };

  const dry = await apiRequest(cfg, accessToken, 'POST', '/client/addcontactlog', { ...body, Test: true });
  console.log(`Dry run (Test: true, nothing saved): HTTP ${dry.status} | ${dry.status === 200 ? JSON.stringify(contactLogCreator(dry.json)) : summariseApiBody(dry.text)}`);
  if (!commit) return dry.status === 200 ? 0 : 1;
  const dryBy = dry.json?.CreatedBy as Record<string, unknown> | null | undefined;
  if (dry.status === 200 && dryBy && dryBy.Id) {
    console.log('The dry run already names a creator, so no real contact log is added.');
    return 0;
  }

  const added = await apiRequest(cfg, accessToken, 'POST', '/client/addcontactlog', body);
  const logId = added.json?.Id;
  if (added.status !== 200 || (typeof logId !== 'number' && typeof logId !== 'string')) {
    console.error(`Add failed: HTTP ${added.status} — ${summariseApiBody(added.text)}`);
    return 1;
  }
  console.log(`Added contact log ${String(logId)}. Add response: ${JSON.stringify(contactLogCreator(added.json))}`);

  const today = new Date().toISOString().slice(0, 10);
  const range = `ClientId=${clientId}&StartDate=${today}&EndDate=2100-12-31&Limit=200`;
  let code = 0;
  const read = await apiRequest(cfg, accessToken, 'GET', `/client/contactlogs?${range}`);
  const logs = Array.isArray(read.json?.ContactLogs) ? (read.json.ContactLogs as Record<string, unknown>[]) : [];
  const readBack = logs.find((l) => String(l.Id) === String(logId));
  if (readBack) console.log(`Read-back: ${JSON.stringify(contactLogCreator(readBack))}`);
  else {
    console.error(`Read-back did not find contact log ${String(logId)}: HTTP ${read.status} — ${summariseApiBody(read.text)}`);
    code = 1;
  }

  const del = await apiRequest(cfg, accessToken, 'DELETE', `/client/deletecontactlog?ClientId=${clientId}&ContactLogId=${String(logId)}`);
  const after = await apiRequest(cfg, accessToken, 'GET', `/client/contactlogs?${range}`);
  const left = Array.isArray(after.json?.ContactLogs) && (after.json.ContactLogs as Record<string, unknown>[]).some((l) => String(l.Id) === String(logId));
  if (del.status >= 300 || left || after.status !== 200) {
    console.error(`DELETE NOT CONFIRMED for contact log ${String(logId)} (HTTP ${del.status}, still listed: ${left}). Remove it in the web app; its text starts "${NOTE_PREFIX}".`);
    return 1;
  }
  console.log(`Deleted contact log ${String(logId)} (HTTP ${del.status}); a re-read no longer lists it.`);
  return code;
}

/**
 * The attribution test: one formula note added with `accessToken`, read back for who Mindbody
 * credits, then deleted. Refuses before writing unless the client is a test client and, for an
 * OAuth token, the token names the site the note would be written to.
 */
export async function runNoteTest(
  cfg: ProbeConfig,
  accessToken: string,
  clientId: string,
  label: string,
  tokenSite?: string,
  appointmentId?: string
): Promise<number> {
  const where = appointmentId ? `client ${clientId}, appointment ${appointmentId}` : `client ${clientId}`;
  console.log(`\n--- Attribution test, formula note (${label}) on ${where}, site ${cfg.siteId}${isProductionSite(cfg.siteId) ? ' [PRODUCTION]' : ''} ---`);
  if (!(await checkWriteTarget(cfg, accessToken, clientId, tokenSite))) return 1;
  if (appointmentId) {
    const appt = await apiRequest(
      cfg,
      accessToken,
      'GET',
      `/appointment/staffappointments?AppointmentIds=${appointmentId}&StartDate=2000-01-01&EndDate=2100-12-31&Limit=2`
    );
    const appts = Array.isArray(appt.json?.Appointments) ? (appt.json.Appointments as Record<string, unknown>[]) : [];
    if (appt.status !== 200 || appts.length !== 1 || String(appts[0].ClientId) !== clientId) {
      console.error(`Refused: appointment ${appointmentId} was not found for client ${clientId} (HTTP ${appt.status}, ${appts.length} found).`);
      return 1;
    }
    console.log(`Appointment ${appointmentId} belongs to the client; its staff ID is ${String(appts[0].StaffId)}.`);
  }

  const note = `${NOTE_PREFIX} (${label}) ${new Date().toISOString()}; safe to delete`;
  const added = await apiRequest(cfg, accessToken, 'POST', '/client/addclientformulanote', {
    ClientId: clientId,
    Note: note,
    ...(appointmentId ? { AppointmentId: Number(appointmentId) } : {}),
  });
  const noteId = added.json?.Id;
  if (added.status !== 200 || (typeof noteId !== 'number' && typeof noteId !== 'string')) {
    console.error(`Add failed: HTTP ${added.status} — ${summariseApiBody(added.text)}`);
    return 1;
  }
  console.log(`Added note ${String(noteId)}. Add response author: ${JSON.stringify(noteAuthor(added.json ?? {}))}`);

  let code = 0;
  const read = await apiRequest(cfg, accessToken, 'GET', `/client/clientformulanotes?ClientId=${clientId}&Limit=200`);
  const notes = Array.isArray(read.json?.FormulaNotes) ? (read.json.FormulaNotes as Record<string, unknown>[]) : [];
  const readBack = notes.find((n) => String(n.Id) === String(noteId));
  if (readBack) console.log(`Read-back author: ${JSON.stringify(noteAuthor(readBack))}`);
  else {
    console.error(`Read-back did not find note ${String(noteId)}: HTTP ${read.status} — ${summariseApiBody(read.text)}`);
    code = 1;
  }

  const del = await apiRequest(cfg, accessToken, 'DELETE', `/client/clientformulanote?ClientId=${clientId}&FormulaNoteId=${String(noteId)}`);
  const after = await apiRequest(cfg, accessToken, 'GET', `/client/clientformulanotes?ClientId=${clientId}&Limit=200`);
  const left = Array.isArray(after.json?.FormulaNotes) && (after.json.FormulaNotes as Record<string, unknown>[]).some((n) => String(n.Id) === String(noteId));
  if (del.status >= 300 || left || after.status !== 200) {
    console.error(`DELETE NOT CONFIRMED for note ${String(noteId)} (HTTP ${del.status}, still listed: ${left}). Remove it in the web app; its text starts "${NOTE_PREFIX}".`);
    return 1;
  }
  console.log(`Deleted note ${String(noteId)} (HTTP ${del.status}); a re-read no longer lists it.`);
  return code;
}

/** The server's usual staff token, from /usertoken/issue with the source credentials. */
async function issueSourceUserToken(cfg: ProbeConfig): Promise<string> {
  if (!cfg.sourceName || !cfg.sourcePassword) throw new UsageError('--control needs MINDBODY_SOURCE_NAME and MINDBODY_SOURCE_PASSWORD.');
  const res = await fetch(`${cfg.apiUrl}/usertoken/issue`, {
    method: 'POST',
    headers: { 'Api-Key': cfg.apiKey, SiteId: cfg.siteId, 'Content-Type': 'application/json' },
    body: JSON.stringify({ Username: cfg.sourceName, Password: cfg.sourcePassword }),
  });
  const text = await res.text();
  let token: unknown;
  try {
    token = (JSON.parse(text) as Record<string, unknown>).AccessToken;
  } catch {
    token = undefined;
  }
  if (res.status !== 200 || typeof token !== 'string' || !token) throw new Error(`/usertoken/issue failed: HTTP ${res.status} — ${summariseApiBody(text)}`);
  return token;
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

/** The v6 reads and, when a target is given, the attribution test, all with one token. */
async function exerciseToken(cfg: ProbeConfig, accessToken: string, args: ProbeArgs, label: string, tokenSite?: string): Promise<number> {
  // /client/clients answers an empty 200 when the token does not unlock client data (AGENTS.md,
  // defect class 4), so its TotalResults is the signal that matters, not its status.
  console.log('\n--- Public API v6 with the bearer token ---');
  for (const path of ['/site/sites', '/client/clients?limit=5', '/staff/staff?limit=5']) {
    console.log(`${path}: ${await callApi(cfg, accessToken, path)}`);
  }
  if (!args.noteClientId) return 0;
  return args.contactLog
    ? runContactLogTest(cfg, accessToken, args.noteClientId, label, tokenSite, Boolean(args.commit))
    : runNoteTest(cfg, accessToken, args.noteClientId, label, tokenSite, args.noteAppointmentId);
}

export async function runProbe(cfg: ProbeConfig, args: ProbeArgs, store: TokenStoreContext = defaultSatContext()): Promise<number> {
  if (args.forgetToken) {
    await forgetToken(cfg.siteId, store);
    console.log(`Deleted any kept OAuth token for site ${cfg.siteId}.`);
    return 0;
  }
  if (args.stored) {
    console.log(`=== Mindbody OAuth probe: kept token for site ${cfg.siteId} ===`);
    const kept = await loadToken(cfg.siteId, store);
    if ('problem' in kept) {
      console.error(`No usable kept token: ${kept.problem}. Sign in again with --url, then --code <code> --keep-token.`);
      return 1;
    }
    console.log(`Kept token ${pawprint(kept.accessToken)} | expires ${kept.expiresAt}`);
    console.log(`access_token claims: ${summariseClaims(decodeJwt(kept.accessToken))}`);
    const result = await exerciseToken(cfg, kept.accessToken, args, 'OAuth staff', tokenSiteId(decodeJwt(kept.accessToken)) ?? '(none)');
    console.log('\nDone. No full token or secret was printed.');
    return result;
  }
  if (args.control) {
    console.log('=== Mindbody OAuth probe: control (source-user token, no OAuth) ===');
    const token = await issueSourceUserToken(cfg);
    console.log(`Source-user token ${pawprint(token)}`);
    return args.contactLog
      ? runContactLogTest(cfg, token, args.noteClientId!, 'source user', undefined, Boolean(args.commit))
      : runNoteTest(cfg, token, args.noteClientId!, 'source user', undefined, args.noteAppointmentId);
  }
  let saved: SavedState;
  if (args.code) {
    saved = loadSavedState();
  } else {
    saved = { state: randomBytes(16).toString('hex'), nonce: randomBytes(16).toString('hex'), verifier: b64url(randomBytes(32)) };
    writeFileSync(STATE_FILE, JSON.stringify({ ...saved, createdAt: new Date().toISOString() }), { mode: 0o600 });
  }

  console.log('=== Mindbody OAuth probe ===');
  console.log(`Client type : ${cfg.clientType}`);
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
  if (params.id_token) console.log(`id_token claims: ${summariseClaims(decodeJwt(params.id_token))}`);

  console.log('\n--- Code -> tokens ---');
  const exchange: Record<string, string> = {
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: cfg.redirectUri,
    client_id: cfg.clientId,
    scope: cfg.scope,
  };
  if (cfg.clientType === 'web') exchange.client_secret = cfg.clientSecret;
  else exchange.code_verifier = saved.verifier;
  if (cfg.subscriberId) exchange.subscriberId = cfg.subscriberId;
  const tokenRes = await postForm(TOKEN_URL, exchange);
  rmSync(STATE_FILE, { force: true }); // a code is single-use, so the verifier is spent either way
  if (tokenRes.status !== 200) {
    console.error(`Token exchange failed: HTTP ${tokenRes.status} ${tokenError(tokenRes.body)}`);
    return 1;
  }
  const accessToken = tokenRes.body.access_token;
  if (typeof accessToken !== 'string' || !accessToken) {
    console.error('Token exchange answered 200 without an access_token');
    return 1;
  }
  console.log(`HTTP 200 | access_token ${pawprint(accessToken)} | expires_in ${String(tokenRes.body.expires_in)}`);
  console.log(`refresh_token: ${pawprint(tokenRes.body.refresh_token)}`);
  console.log(`access_token claims: ${summariseClaims(decodeJwt(accessToken))}`);

  console.log('\n--- OIDC userinfo ---');
  try {
    const ui = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` } });
    const text = await ui.text();
    let claims: Record<string, unknown> | undefined;
    try {
      claims = JSON.parse(text) as Record<string, unknown>;
    } catch {
      claims = undefined;
    }
    console.log(`HTTP ${ui.status} | ${summariseClaims(claims)}`);
  } catch (err) {
    console.log(`request failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  console.log('\n--- Token introspection (best effort; a native client has no secret) ---');
  const intro = await postForm(INTROSPECT_URL, {
    token: accessToken,
    client_id: cfg.clientId,
    ...(cfg.clientType === 'web' ? { client_secret: cfg.clientSecret } : {}),
  });
  console.log(`HTTP ${intro.status} | ${intro.status === 200 ? summariseClaims(intro.body) : tokenError(intro.body)}`);

  const refreshToken = tokenRes.body.refresh_token;
  if (typeof refreshToken === 'string' && refreshToken) {
    console.log('\n--- Refresh token grant ---');
    const refresh: Record<string, string> = { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: cfg.clientId, scope: cfg.scope };
    if (cfg.clientType === 'web') refresh.client_secret = cfg.clientSecret;
    const rr = await postForm(TOKEN_URL, refresh);
    const newAccess = rr.body.access_token;
    if (rr.status !== 200 || typeof newAccess !== 'string' || !newAccess) {
      console.error(`Refresh failed: HTTP ${rr.status} ${tokenError(rr.body)}`);
      return 1;
    }
    console.log(`HTTP 200 | new access_token ${pawprint(newAccess)}`);
    console.log(`/client/clients?limit=5 after refresh: ${await callApi(cfg, newAccess, '/client/clients?limit=5')}`);
  }

  const site = tokenSiteId(decodeJwt(accessToken)) ?? '(none)';
  if (args.keepToken) {
    if (site !== cfg.siteId) {
      console.error(`Not kept: the token names site ${site}, not ${cfg.siteId}.`);
      return 1;
    }
    const kept = await saveToken(accessToken, cfg.siteId, Number(tokenRes.body.expires_in), store);
    console.log(`\nKept the token in the OS secret store for site ${cfg.siteId} until ${kept.expiresAt}; reuse it with --stored.`);
  }

  const result = await exerciseToken(cfg, accessToken, args, 'OAuth staff', site);

  console.log('\nDone. No full token, code or secret was printed; the only names printed are note authors.');
  return result;
}

if (import.meta.main) {
  let code: number;
  try {
    code = await runProbe(loadConfig(process.env), parseArgs(process.argv.slice(2)));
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
