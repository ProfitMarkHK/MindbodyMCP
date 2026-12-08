import { createHash, randomBytes } from 'node:crypto';
import axios from 'axios';
import type { StoredMindbodyToken } from './tokenStore.js';

export const CALLBACK_PATH = '/oauth/callback';
export const SIGN_IN_SCOPE = 'openid email profile Mindbody.Api.Public.v6 offline_access';
export const DEFAULT_IDENTITY_BASE_URL = 'https://signin.mindbodyonline.com';
export const SIGN_IN_STATE_TTL_MS = 10 * 60 * 1000;

const AUTHORIZE_PATH = '/connect/authorize';
const EXCHANGE_PATH = '/connect/token';
const STAFF_USER_TYPE = 'MindbodyAccountStaff';

export interface SignInOptions {
  siteId: string;
  clientId: string;
  clientSecret: string;
  identityBaseUrl?: string;
  tokenEndpoint?: string;
  scope?: string;
  now?: () => number;
}

export type TokenCheck = 'user-type' | 'site';

export type SignInOutcome =
  | { status: 'signed-in'; token: StoredMindbodyToken }
  | { status: 'bad-request'; reason: 'state' | 'provider' }
  | { status: 'wrong-caller' }
  | { status: 'token-refused'; failedChecks: TokenCheck[] }
  | { status: 'exchange-failed'; providerStatus?: number };

interface PendingSignIn {
  caller: string;
  verifier: string;
  nonce: string;
  redirectUri: string;
  startedAt: number;
}

type StateClaim = { pending: PendingSignIn } | { refusal: 'unknown' | 'expired' | 'wrong-caller' };

interface ExchangedToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  claims: Record<string, unknown> | undefined;
}

interface ExchangeResult {
  token?: ExchangedToken;
  providerStatus?: number;
}

const base64url = (value: Buffer): string => value.toString('base64url');

export function pkceChallenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier).digest());
}

export function tokenEndpointFor(opts: { identityBaseUrl?: string; tokenEndpoint?: string }): string {
  if (opts.tokenEndpoint) return opts.tokenEndpoint;
  const identityBaseUrl = (opts.identityBaseUrl ?? DEFAULT_IDENTITY_BASE_URL).replace(/\/+$/, '');
  return `${identityBaseUrl}${EXCHANGE_PATH}`;
}

export function decodeTokenClaims(accessToken: string): Record<string, unknown> | undefined {
  const payload = accessToken.split('.')[1];
  if (!payload) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function failedTokenChecks(claims: Record<string, unknown> | undefined, siteId: string): TokenCheck[] {
  const failed: TokenCheck[] = [];
  if (claims?.UserType !== STAFF_USER_TYPE) failed.push('user-type');
  if (String(claims?.SubscriberId ?? '') !== String(siteId)) failed.push('site');
  return failed;
}

export function expiryFrom(payload: Record<string, unknown>, claims: Record<string, unknown> | undefined, now: number): string {
  const expiresIn = Number(payload.expires_in);
  if (Number.isFinite(expiresIn) && expiresIn > 0) return new Date(now + expiresIn * 1000).toISOString();
  const exp = Number(claims?.exp);
  if (Number.isFinite(exp) && exp > 0) return new Date(exp * 1000).toISOString();
  return new Date(now + 60 * 60 * 1000).toISOString();
}

export class SignInFlow {
  private readonly pending = new Map<string, PendingSignIn>();
  private readonly now: () => number;
  private readonly authorizeEndpoint: string;
  private readonly tokenEndpoint: string;
  private readonly scope: string;

  constructor(private readonly opts: SignInOptions) {
    const identityBaseUrl = (opts.identityBaseUrl ?? DEFAULT_IDENTITY_BASE_URL).replace(/\/+$/, '');
    this.now = opts.now ?? Date.now;
    this.authorizeEndpoint = `${identityBaseUrl}${AUTHORIZE_PATH}`;
    this.tokenEndpoint = tokenEndpointFor(opts);
    this.scope = opts.scope ?? SIGN_IN_SCOPE;
  }

  start(input: { caller: string; redirectUri: string }): string {
    const now = this.now();
    this.prune(now);
    const state = randomBytes(32).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const nonce = randomBytes(16).toString('base64url');
    this.pending.set(state, {
      caller: input.caller,
      verifier,
      nonce,
      redirectUri: input.redirectUri,
      startedAt: now,
    });
    const query = new URLSearchParams({
      client_id: this.opts.clientId,
      redirect_uri: input.redirectUri,
      scope: this.scope,
      state,
      nonce,
      response_type: 'code',
      code_challenge: pkceChallenge(verifier),
      code_challenge_method: 'S256',
      subscriberId: this.opts.siteId,
      staff: 'true',
    });
    return `${this.authorizeEndpoint}?${query.toString()}`;
  }

  async complete(input: { caller: string; state: string; code: string }): Promise<SignInOutcome> {
    const claimed = this.claim(input.state, input.caller, this.now());
    if ('refusal' in claimed) {
      return claimed.refusal === 'wrong-caller' ? { status: 'wrong-caller' } : { status: 'bad-request', reason: 'state' };
    }
    const exchanged = await this.exchange(claimed.pending, input.code);
    const token = exchanged.token;
    if (!token) return { status: 'exchange-failed', providerStatus: exchanged.providerStatus };
    const failedChecks = failedTokenChecks(token.claims, this.opts.siteId);
    if (failedChecks.length > 0) return { status: 'token-refused', failedChecks };
    return {
      status: 'signed-in',
      token: {
        accessToken: token.accessToken,
        refreshToken: token.refreshToken,
        expiresAt: token.expiresAt,
        subject: String(token.claims?.sub ?? ''),
        siteId: String(token.claims?.SubscriberId ?? ''),
      },
    };
  }

  private claim(state: string, caller: string, now: number): StateClaim {
    const pending = this.pending.get(state);
    if (!pending) return { refusal: 'unknown' };
    if (now - pending.startedAt > SIGN_IN_STATE_TTL_MS) {
      this.pending.delete(state);
      return { refusal: 'expired' };
    }
    if (pending.caller !== caller) return { refusal: 'wrong-caller' };
    this.pending.delete(state);
    return { pending };
  }

  private prune(now: number): void {
    for (const [state, pending] of this.pending) {
      if (now - pending.startedAt > SIGN_IN_STATE_TTL_MS) this.pending.delete(state);
    }
  }

  private async exchange(pending: PendingSignIn, code: string): Promise<ExchangeResult> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: pending.redirectUri,
      client_id: this.opts.clientId,
      client_secret: this.opts.clientSecret,
      code_verifier: pending.verifier,
      scope: this.scope,
    });
    let status: number;
    let data: unknown;
    try {
      const response = await axios.post(this.tokenEndpoint, body.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        validateStatus: () => true,
      });
      status = response.status;
      data = response.data;
    } catch {
      return {};
    }
    if (status !== 200) return { providerStatus: status };
    if (!data || typeof data !== 'object') return { providerStatus: status };
    const payload = data as Record<string, unknown>;
    const accessToken = typeof payload.access_token === 'string' ? payload.access_token : '';
    if (!accessToken) return { providerStatus: status };
    const claims = decodeTokenClaims(accessToken);
    return {
      token: {
        accessToken,
        refreshToken: typeof payload.refresh_token === 'string' ? payload.refresh_token : '',
        expiresAt: expiryFrom(payload, claims, this.now()),
        claims,
      },
    };
  }
}
