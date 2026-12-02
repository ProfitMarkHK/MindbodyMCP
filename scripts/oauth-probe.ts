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
 *
 * usage (sandbox only; the launcher refuses --run for prod):
 *   bun run oauth:probe --url
 *   bun run oauth:probe --code <code>
 *   bun run oauth:probe
 *
 *   --url          print the authorize URL, save the PKCE state to a 0600 temp file, and stop
 *   --code <code>  exchange a code read from the browser URL, reusing the state saved by --url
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

const IDENTITY_BASE = 'https://signin.mindbodyonline.com';
const AUTH_URL = `${IDENTITY_BASE}/connect/authorize`;
const TOKEN_URL = `${IDENTITY_BASE}/connect/token`;
const USERINFO_URL = `${IDENTITY_BASE}/connect/userinfo`;
const INTROSPECT_URL = `${IDENTITY_BASE}/connect/introspect`;
export const STATE_FILE = join(tmpdir(), 'mindbody-mcp-oauth-probe-state.json');

export const USAGE = 'usage: oauth-probe [--url | --code <code>]';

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
  };
  if (!cfg.clientId) throw new UsageError('MB_OAUTH_CLIENT_ID is required. See docs/oauth-investigation.md.');
  if (!cfg.apiKey) throw new UsageError('MINDBODY_API_KEY is required. Run it with `bun run oauth:probe`.');
  if (cfg.clientType === 'web' && !cfg.clientSecret) throw new UsageError('MB_OAUTH_CLIENT_SECRET is required for a web client.');
  if (!Number.isInteger(cfg.port) || cfg.port <= 0) throw new UsageError(`Bad MB_OAUTH_PORT: ${get('MB_OAUTH_PORT')}`);
  return cfg;
}

export function parseArgs(argv: string[]): { urlOnly: boolean; code?: string } {
  const urlOnly = argv.includes('--url');
  const codeIdx = argv.indexOf('--code');
  const code = codeIdx >= 0 ? argv[codeIdx + 1] : undefined;
  if (codeIdx >= 0 && (!code || code.startsWith('--'))) throw new UsageError(USAGE);
  if (urlOnly && code) throw new UsageError(USAGE);
  const known = new Set(['--url', '--code', code]);
  const unknown = argv.filter((a) => !known.has(a));
  if (unknown.length) throw new UsageError(USAGE);
  return { urlOnly, code };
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

async function callApi(cfg: ProbeConfig, accessToken: string, path: string): Promise<string> {
  try {
    const res = await fetch(`${cfg.apiUrl}${path}`, {
      headers: {
        'Api-Key': cfg.apiKey,
        ...(cfg.omitSiteId ? {} : { SiteId: cfg.siteId }),
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    });
    return `HTTP ${res.status} — ${summariseApiBody(await res.text())}`;
  } catch (err) {
    return `request failed: ${err instanceof Error ? err.message : String(err)}`;
  }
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

export async function runProbe(cfg: ProbeConfig, args: { urlOnly: boolean; code?: string }): Promise<number> {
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

  // /client/clients answers an empty 200 when the token does not unlock client data (AGENTS.md,
  // defect class 4), so its TotalResults is the signal that matters, not its status.
  console.log('\n--- Public API v6 with the OAuth bearer token ---');
  for (const path of ['/site/sites', '/client/clients?limit=5', '/staff/staff?limit=5']) {
    console.log(`${path}: ${await callApi(cfg, accessToken, path)}`);
  }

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

  console.log('\nDone. No full token, code, secret or personal claim was printed.');
  return 0;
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
