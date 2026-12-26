import { createHash, randomBytes } from 'node:crypto';
import axios from 'axios';
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { LOGIN_ENV, isLocalOAuth, LOCAL_SIGN_IN_COMMAND, SIGN_IN_PATH, type AuthSetup } from './authMode.js';
import { AUTH_REQUEST_TIMEOUT_MS } from './authRequest.js';
import { OAUTH_CLIENT_ID_ENV } from './fileTokenStore.js';
import type { StoredMindbodyToken, TokenStore } from './tokenStore.js';

export const OAUTH_WEB_CLIENT_AUTH_ENV = 'MINDBODY_OAUTH_CLIENT_SECRET';
export const OAUTH_REDIRECT_URI_ENV = 'MINDBODY_OAUTH_REDIRECT_URI';
export const IDENTITY_BASE_URL = 'https://signin.mindbodyonline.com';
export const SIGN_IN_SCOPE = 'openid email profile Mindbody.Api.Public.v6 offline_access';
export const STAFF_USER_TYPE = 'MindbodyAccountStaff';
export const SIGN_IN_STATE_TTL_MS = 10 * 60 * 1000;
export const SIGN_IN_RESPONSE_TYPE = 'code id_token';
export const SIGN_IN_RESPONSE_MODE = 'form_post';
export const PASTE_SIGN_IN_RESPONSE_MODE = 'fragment';
export const ID_TOKEN_ALGORITHMS = ['RS256'];
export const ID_TOKEN_CLOCK_TOLERANCE_SECONDS = 30;

const FALLBACK_TOKEN_LIFETIME_SECONDS = 3600;

export interface OAuthSignInSettings {
  siteId: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tokens: TokenStore;
  identityUrl?: string;
  idTokenKeys?: JWTVerifyGetKey;
  now?: () => number;
  responseMode?: SignInResponseMode;
  restartInstruction?: string;
}

export type SignInResponseMode = typeof SIGN_IN_RESPONSE_MODE | typeof PASTE_SIGN_IN_RESPONSE_MODE;

export interface SignInOutcome {
  status: number;
  title: string;
  detail: string;
}

export interface SignInPage {
  status: number;
  html: string;
}

export type TokenCheck = 'user type' | 'site' | 'subject';

export type TokenCheckResult = { subject: string } | { failures: TokenCheck[] };

export type IdTokenCheck = 'missing' | 'signature' | 'issuer' | 'audience' | 'expiry' | 'nonce' | 'code hash' | 'subject' | 'format';

export type IdTokenResult = { subject: string } | { failure: IdTokenCheck };

interface PendingSignIn {
  accessEmail: string;
  verifier: string;
  nonce: string;
  createdAt: number;
}

export interface TokenGrant {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

type ExchangeResult = { grant: TokenGrant } | { failure: string };

interface ResolvedSettings {
  siteId: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tokens: TokenStore;
  identityUrl: string;
  idTokenKeys: JWTVerifyGetKey;
  now: () => number;
  responseMode: SignInResponseMode;
  restartInstruction: string;
}

const PROVIDER_ERROR_CODE = /^[a-z_]{1,64}$/;

const CHECK_DETAIL: Record<TokenCheck, string> = {
  'user type': 'the token is not a Mindbody staff token',
  site: 'the token was issued for a different Mindbody site',
  subject: 'the token carries no subject',
};

const ID_TOKEN_DETAIL: Record<IdTokenCheck, string> = {
  missing: 'the callback carried no id_token',
  signature: 'the id_token signature did not verify against the identity provider keys',
  issuer: 'the id_token was issued by a different identity provider',
  audience: 'the id_token was issued for a different client',
  expiry: 'the id_token has expired',
  nonce: 'the id_token nonce does not match this sign-in',
  'code hash': 'the id_token c_hash does not match the authorization code',
  subject: 'the id_token names a different subject from the access token',
  format: 'the id_token could not be verified',
};

const randomValue = (): string => randomBytes(32).toString('base64url');

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function claim(claims: Record<string, unknown> | undefined, name: string): string | undefined {
  if (!claims) return undefined;
  const key = Object.keys(claims).find((entry) => entry.toLowerCase() === name.toLowerCase());
  const value = key ? claims[key] : undefined;
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

export function codeHash(code: string): string {
  return createHash('sha256').update(code, 'ascii').digest().subarray(0, 16).toString('base64url');
}

function claimFailure(error: unknown): IdTokenCheck {
  if (error instanceof joseErrors.JWTExpired) return 'expiry';
  if (error instanceof joseErrors.JWTClaimValidationFailed) {
    if (error.claim === 'iss') return 'issuer';
    if (error.claim === 'aud') return 'audience';
    if (error.claim === 'nonce') return 'nonce';
    if (error.claim === 'c_hash') return 'code hash';
    if (error.claim === 'sub') return 'subject';
    return 'format';
  }
  if (error instanceof joseErrors.JWSSignatureVerificationFailed || error instanceof joseErrors.JWKSNoMatchingKey) {
    return 'signature';
  }
  return 'format';
}

export async function verifyIdToken(
  idToken: string | null,
  expected: { issuer: string; clientId: string; nonce: string; code: string; keys: JWTVerifyGetKey; now: number }
): Promise<IdTokenResult> {
  if (!idToken) return { failure: 'missing' };
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(idToken, expected.keys, {
      issuer: expected.issuer,
      audience: expected.clientId,
      algorithms: ID_TOKEN_ALGORITHMS,
      requiredClaims: ['exp', 'iat', 'sub', 'nonce', 'c_hash'],
      clockTolerance: ID_TOKEN_CLOCK_TOLERANCE_SECONDS,
      currentDate: new Date(expected.now),
    }));
  } catch (error) {
    return { failure: claimFailure(error) };
  }
  if (payload.nonce !== expected.nonce) return { failure: 'nonce' };
  if (payload.c_hash !== codeHash(expected.code)) return { failure: 'code hash' };
  return typeof payload.sub === 'string' && payload.sub !== '' ? { subject: payload.sub } : { failure: 'subject' };
}

export function decodeTokenClaims(token: string): Record<string, unknown> | undefined {
  try {
    const payload = token.split('.')[1];
    if (!payload) return undefined;
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
    return decoded && typeof decoded === 'object' && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function checkStaffToken(claims: Record<string, unknown> | undefined, siteId: string): TokenCheckResult {
  const subject = claim(claims, 'sub');
  const failures: TokenCheck[] = [];
  if (claim(claims, 'UserType') !== STAFF_USER_TYPE) failures.push('user type');
  if (claim(claims, 'SubscriberId') !== siteId) failures.push('site');
  if (!subject) failures.push('subject');
  return subject && failures.length === 0 ? { subject } : { failures };
}

function outcome(status: number, title: string, detail: string): SignInOutcome {
  return { status, title, detail };
}

export function signInPage(result: SignInOutcome): SignInPage {
  return {
    status: result.status,
    html: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${result.title}</title></head>
<body><h1>${result.title}</h1><p>${result.detail}</p></body>
</html>`,
  };
}

function refusal(failures: TokenCheck[]): SignInOutcome {
  const named = failures.map((failure) => `the ${failure} check failed: ${CHECK_DETAIL[failure]}`);
  return outcome(403, 'Mindbody sign-in refused', `${named.join('; ')}. Nothing was stored.`);
}

function idTokenRefusal(failure: IdTokenCheck): SignInOutcome {
  return outcome(400, 'Mindbody sign-in refused', `The ${failure} check failed: ${ID_TOKEN_DETAIL[failure]}. Nothing was stored.`);
}

function providerErrorDetail(params: URLSearchParams): string {
  const code = params.get('error') ?? '';
  const named = PROVIDER_ERROR_CODE.test(code) ? ` (${code})` : '';
  return `The identity provider did not complete the sign-in${named}.`;
}

export function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function tokenGrant(body: Record<string, unknown> | undefined): TokenGrant | undefined {
  const accessToken = body?.access_token;
  if (typeof accessToken !== 'string' || accessToken === '') return undefined;
  const expiresIn = Number(body?.expires_in);
  return {
    accessToken,
    refreshToken: typeof body?.refresh_token === 'string' ? body.refresh_token : '',
    expiresInSeconds:
      Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : FALLBACK_TOKEN_LIFETIME_SECONDS,
  };
}

async function requestToken(url: string, form: URLSearchParams): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
  const response = await axios.post(url, form.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    validateStatus: () => true,
    timeout: AUTH_REQUEST_TIMEOUT_MS,
  });
  return { status: response.status, body: jsonObject(response.data) };
}

export class OAuthSignIn {
  private readonly settings: ResolvedSettings;
  private readonly pending = new Map<string, PendingSignIn>();

  constructor(settings: OAuthSignInSettings) {
    const identityUrl = (settings.identityUrl ?? IDENTITY_BASE_URL).replace(/\/+$/, '');
    this.settings = {
      ...settings,
      identityUrl,
      idTokenKeys:
        settings.idTokenKeys ?? createRemoteJWKSet(new URL(`${identityUrl}/.well-known/openid-configuration/jwks`)),
      now: settings.now ?? (() => Date.now()),
      responseMode: settings.responseMode ?? SIGN_IN_RESPONSE_MODE,
      restartInstruction: settings.restartInstruction ?? `Start again at ${SIGN_IN_PATH}.`,
    };
  }

  start(caller: string): string {
    this.prune();
    const state = randomValue();
    const verifier = randomValue();
    const nonce = randomValue();
    this.pending.set(state, { accessEmail: caller, verifier, nonce, createdAt: this.settings.now() });
    return this.authorizeUrl(state, verifier, nonce);
  }

  async callback(caller: string, params: URLSearchParams): Promise<SignInPage> {
    return signInPage(await this.complete(caller, params));
  }

  async completeFromPastedAddress(caller: string, pasted: string): Promise<SignInOutcome> {
    const params = this.pastedRedirectParams(pasted);
    return 'status' in params ? params : this.complete(caller, params);
  }

  private pastedRedirectParams(pasted: string): URLSearchParams | SignInOutcome {
    const notCompleted = (detail: string) =>
      outcome(400, 'Mindbody sign-in was not completed', `${detail} Nothing was stored. ${this.settings.restartInstruction}`);
    let address: URL;
    try {
      address = new URL(pasted.trim());
    } catch {
      return notCompleted('The pasted text is not a web address. Paste the whole address from the browser\'s address bar.');
    }
    const expected = new URL(this.settings.redirectUri);
    if (address.origin !== expected.origin || address.pathname !== expected.pathname) {
      return notCompleted(`The pasted address is not the registered redirect ${expected.origin}${expected.pathname}.`);
    }
    const params = new URLSearchParams(address.hash.slice(1));
    if (!params.get('state') && !params.get('error')) {
      return notCompleted('The pasted address carries no sign-in result. Paste the whole address, including everything after #.');
    }
    return params;
  }

  private async complete(caller: string, params: URLSearchParams): Promise<SignInOutcome> {
    const pending = this.take(params.get('state'));
    if (!pending) return outcome(400, 'Mindbody sign-in link is invalid or expired', this.settings.restartInstruction);
    if (pending.accessEmail !== caller) {
      return outcome(403, 'Mindbody sign-in refused', 'This sign-in was started by a different caller. Nothing was stored.');
    }
    if (params.get('error')) {
      return outcome(400, 'Mindbody sign-in was not completed', `${providerErrorDetail(params)} ${this.settings.restartInstruction}`);
    }
    const code = params.get('code');
    if (!code) return outcome(400, 'Mindbody sign-in was not completed', 'The callback carried no authorization code.');
    const idToken = await verifyIdToken(params.get('id_token'), {
      issuer: this.settings.identityUrl,
      clientId: this.settings.clientId,
      nonce: pending.nonce,
      code,
      keys: this.settings.idTokenKeys,
      now: this.settings.now(),
    });
    if ('failure' in idToken) return idTokenRefusal(idToken.failure);
    const exchanged = await this.exchange(code, pending.verifier);
    if ('failure' in exchanged) return outcome(400, 'Mindbody sign-in failed', exchanged.failure);
    const check = checkStaffToken(decodeTokenClaims(exchanged.grant.accessToken), this.settings.siteId);
    if ('failures' in check) {
      this.settings.tokens.delete(caller);
      return refusal(check.failures);
    }
    if (check.subject !== idToken.subject) return idTokenRefusal('subject');
    this.settings.tokens.set(caller, this.storedToken(exchanged.grant, check.subject));
    return outcome(200, 'Mindbody sign-in complete', 'Your staff token is stored. You can return to your MCP client.');
  }

  private authorizeUrl(state: string, verifier: string, nonce: string): string {
    const url = new URL(`${this.settings.identityUrl}/connect/authorize`);
    const query = url.searchParams;
    query.set('client_id', this.settings.clientId);
    query.set('redirect_uri', this.settings.redirectUri);
    query.set('response_type', SIGN_IN_RESPONSE_TYPE);
    query.set('response_mode', this.settings.responseMode);
    query.set('scope', SIGN_IN_SCOPE);
    query.set('state', state);
    query.set('nonce', nonce);
    query.set('code_challenge', pkceChallenge(verifier));
    query.set('code_challenge_method', 'S256');
    query.set('staff', 'true');
    query.set('subscriberId', this.settings.siteId);
    return url.toString();
  }

  private take(state: string | null): PendingSignIn | undefined {
    if (!state) return undefined;
    const pending = this.pending.get(state);
    if (!pending) return undefined;
    this.pending.delete(state);
    return this.settings.now() - pending.createdAt > SIGN_IN_STATE_TTL_MS ? undefined : pending;
  }

  private prune(): void {
    const now = this.settings.now();
    for (const [state, pending] of this.pending) {
      if (now - pending.createdAt > SIGN_IN_STATE_TTL_MS) this.pending.delete(state);
    }
  }

  private async exchange(code: string, verifier: string): Promise<ExchangeResult> {
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.settings.redirectUri,
      client_id: this.settings.clientId,
      client_secret: this.settings.clientSecret,
      code_verifier: verifier,
      subscriberId: this.settings.siteId,
    });
    let answer: { status: number; body: Record<string, unknown> | undefined };
    try {
      answer = await requestToken(`${this.settings.identityUrl}/connect/token`, form);
    } catch {
      return { failure: 'The identity provider could not be reached.' };
    }
    if (answer.status < 200 || answer.status >= 300) {
      return { failure: `The identity provider refused the code (HTTP ${answer.status}).` };
    }
    const grant = tokenGrant(answer.body);
    return grant ? { grant } : { failure: 'The identity provider answered without an access token.' };
  }

  private storedToken(grant: TokenGrant, subject: string): StoredMindbodyToken {
    return {
      accessToken: grant.accessToken,
      refreshToken: grant.refreshToken,
      expiresAt: new Date(this.settings.now() + grant.expiresInSeconds * 1000).toISOString(),
      subject,
      siteId: this.settings.siteId,
      clientId: this.settings.clientId,
    };
  }
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} must be set when ${LOGIN_ENV}=oauth`);
  return value;
}

function httpsRedirect(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${OAUTH_REDIRECT_URI_ENV} must be an https URL; got "${value}"`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`${OAUTH_REDIRECT_URI_ENV} must be an https URL; got "${value}"`);
  return value;
}

export function resolveOAuthSignInSettings(
  env: NodeJS.ProcessEnv,
  tokens: TokenStore,
  setup: AuthSetup = { deployment: 'remote', credential: 'oauth' }
): OAuthSignInSettings {
  const local = isLocalOAuth(setup);
  return {
    siteId: required(env, 'MINDBODY_SITE_ID'),
    clientId: required(env, OAUTH_CLIENT_ID_ENV),
    clientSecret: required(env, OAUTH_WEB_CLIENT_AUTH_ENV),
    redirectUri: httpsRedirect(required(env, OAUTH_REDIRECT_URI_ENV)),
    tokens,
    ...(local
      ? { responseMode: PASTE_SIGN_IN_RESPONSE_MODE, restartInstruction: `Sign in again: run \`${LOCAL_SIGN_IN_COMMAND}\`.` }
      : {}),
  };
}
