import axios from 'axios';
import { MindbodyAuthError, signInRequired } from './authError.js';
import { signInInstruction } from './authMode.js';
import { AUTH_REQUEST_TIMEOUT_MS } from './authRequest.js';
import { checkStaffToken, decodeTokenClaims, IDENTITY_BASE_URL } from './oauthSignIn.js';
import type { StoredMindbodyToken, TokenStore } from './tokenStore.js';
import { errorMessage } from '../utils/errors.js';

export const EXPIRY_MARGIN_MS = 60_000;
const FALLBACK_TOKEN_LIFETIME_SECONDS = 3600;
const PERMANENT_GRANT_ERRORS = new Set(['invalid_grant', 'invalid_token']);

export interface TokenRenewalSettings {
  siteId: string;
  clientId: string;
  clientSecret: string;
  tokens: TokenStore;
  identityUrl?: string;
  now?: () => number;
  timeoutMs?: number;
}

interface RefreshGrant {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

type RefreshOutcome = { grant: RefreshGrant } | { permanent: true } | { transient: true };

interface ResolvedSettings {
  siteId: string;
  clientId: string;
  clientSecret: string;
  tokens: TokenStore;
  identityUrl: string;
  now: () => number;
  timeoutMs: number;
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function refreshGrant(value: unknown): RefreshGrant | undefined {
  const body = jsonObject(value);
  const accessToken = body?.access_token;
  if (typeof accessToken !== 'string' || accessToken === '') return undefined;
  const expiresIn = Number(body?.expires_in);
  return {
    accessToken,
    refreshToken: typeof body?.refresh_token === 'string' ? body.refresh_token : '',
    expiresInSeconds: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : FALLBACK_TOKEN_LIFETIME_SECONDS,
  };
}

function grantErrorCode(value: unknown): string {
  const error = jsonObject(value)?.error;
  return typeof error === 'string' ? error.toLowerCase() : '';
}

export class CallerTokenRenewal {
  private readonly settings: ResolvedSettings;
  private readonly inFlight = new Map<string, Promise<StoredMindbodyToken>>();

  constructor(settings: TokenRenewalSettings) {
    this.settings = {
      ...settings,
      identityUrl: (settings.identityUrl ?? IDENTITY_BASE_URL).replace(/\/+$/, ''),
      now: settings.now ?? (() => Date.now()),
      timeoutMs: settings.timeoutMs ?? AUTH_REQUEST_TIMEOUT_MS,
    };
  }

  async accessToken(caller: string): Promise<string> {
    const token = this.storedToken(caller);
    if (!this.expiresSoon(token)) return token.accessToken;
    return (await this.renew(caller, token.accessToken)).accessToken;
  }

  async afterUnauthorized(caller: string, usedAccessToken: string): Promise<string> {
    const token = this.storedToken(caller);
    if (usedAccessToken && token.accessToken !== usedAccessToken) return token.accessToken;
    return (await this.renew(caller, usedAccessToken)).accessToken;
  }

  private storedToken(caller: string): StoredMindbodyToken {
    const token = this.settings.tokens.get(caller);
    if (!token) throw signInRequired(caller);
    return token;
  }

  private expiresSoon(token: StoredMindbodyToken): boolean {
    const expiresAt = Date.parse(token.expiresAt);
    return !Number.isFinite(expiresAt) || expiresAt - this.settings.now() <= EXPIRY_MARGIN_MS;
  }

  private renew(caller: string, staleAccessToken: string): Promise<StoredMindbodyToken> {
    const existing = this.inFlight.get(caller);
    if (existing) return existing;
    const work = this.performRenewal(caller, staleAccessToken).finally(() => {
      if (this.inFlight.get(caller) === work) this.inFlight.delete(caller);
    });
    this.inFlight.set(caller, work);
    return work;
  }

  private async performRenewal(caller: string, staleAccessToken: string): Promise<StoredMindbodyToken> {
    const current = this.storedToken(caller);
    if (staleAccessToken && current.accessToken !== staleAccessToken) return current;

    const outcome = await this.requestRefresh(current.refreshToken);
    const latest = this.storedToken(caller);
    if (latest.accessToken !== current.accessToken) return this.newerSignIn(caller, current, latest);
    if ('transient' in outcome) {
      throw new MindbodyAuthError(
        `Mindbody token refresh failed for ${caller}; the stored sign-in is kept. ` +
          `Retry later; if it keeps failing, ${signInInstruction()} to sign in again`
      );
    }
    if ('permanent' in outcome) {
      throw this.endSignIn(caller);
    }

    const check = checkStaffToken(decodeTokenClaims(outcome.grant.accessToken), this.settings.siteId);
    if ('failures' in check || check.subject !== current.subject) {
      throw this.endSignIn(caller);
    }

    const renewed: StoredMindbodyToken = {
      accessToken: outcome.grant.accessToken,
      refreshToken: outcome.grant.refreshToken || current.refreshToken,
      expiresAt: new Date(this.settings.now() + outcome.grant.expiresInSeconds * 1000).toISOString(),
      subject: check.subject,
      siteId: this.settings.siteId,
      clientId: this.settings.clientId,
    };
    this.settings.tokens.set(caller, renewed);
    return renewed;
  }

  private newerSignIn(caller: string, refreshed: StoredMindbodyToken, latest: StoredMindbodyToken): StoredMindbodyToken {
    if (latest.subject === refreshed.subject) return latest;
    throw new MindbodyAuthError(
      `${caller} signed in to Mindbody with another staff login while this call was running, so the call was stopped. Try again`
    );
  }

  private endSignIn(caller: string): MindbodyAuthError {
    try {
      this.settings.tokens.delete(caller);
    } catch (error) {
      return new MindbodyAuthError(`Mindbody no longer accepts the sign-in stored for ${caller}. ${errorMessage(error)}`);
    }
    return signInRequired(caller);
  }

  private async requestRefresh(refreshToken: string): Promise<RefreshOutcome> {
    if (!refreshToken) return { permanent: true };
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.settings.clientId,
      client_secret: this.settings.clientSecret,
    });
    let answer;
    try {
      answer = await axios.post(`${this.settings.identityUrl}/connect/token`, form.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        validateStatus: () => true,
        timeout: this.settings.timeoutMs,
      });
    } catch {
      return { transient: true };
    }
    if (answer.status >= 500) return { transient: true };
    if (answer.status < 200 || answer.status >= 300) {
      return PERMANENT_GRANT_ERRORS.has(grantErrorCode(answer.data)) ? { permanent: true } : { transient: true };
    }
    const grant = refreshGrant(answer.data);
    return grant ? { grant } : { transient: true };
  }
}
