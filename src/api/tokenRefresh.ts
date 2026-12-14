import axios from 'axios';
import { errorMessage } from '../utils/errors.js';
import {
  decodeTokenClaims,
  expiryFrom,
  failedTokenChecks,
  SIGN_IN_SCOPE,
  tokenEndpointFor,
  type SignInOptions,
} from './signIn.js';
import type { StoredMindbodyToken, TokenStore } from './tokenStore.js';

export const REFRESH_MARGIN_MS = 60_000;

export type CallerTokenResult =
  | { status: 'ok'; accessToken: string }
  | { status: 'sign-in-required' }
  | { status: 'refresh-failed'; message: string };

interface TokenEndpointReply {
  status: number;
  data: unknown;
}

interface TokenGrant {
  payload: Record<string, unknown>;
  accessToken: string;
}

function grantedToken(reply: TokenEndpointReply): TokenGrant | undefined {
  if (reply.status !== 200 || !reply.data || typeof reply.data !== 'object') return undefined;
  const payload = reply.data as Record<string, unknown>;
  const accessToken = payload.access_token;
  return typeof accessToken === 'string' && accessToken !== '' ? { payload, accessToken } : undefined;
}

function renewedToken(
  stored: StoredMindbodyToken,
  grant: TokenGrant,
  claims: Record<string, unknown> | undefined,
  now: number
): StoredMindbodyToken {
  const { payload, accessToken } = grant;
  return {
    accessToken,
    refreshToken:
      typeof payload.refresh_token === 'string' && payload.refresh_token !== ''
        ? payload.refresh_token
        : stored.refreshToken,
    expiresAt: expiryFrom(payload, claims, now),
    subject: String(claims?.sub ?? stored.subject),
    siteId: String(claims?.SubscriberId ?? stored.siteId),
  };
}

export class CallerTokenRefresher {
  private readonly now: () => number;
  private readonly tokenEndpoint: string;
  private readonly scope: string;
  private readonly inFlight = new Map<string, Promise<CallerTokenResult>>();

  constructor(private readonly options: SignInOptions) {
    this.now = options.now ?? Date.now;
    this.tokenEndpoint = tokenEndpointFor(options);
    this.scope = options.scope ?? SIGN_IN_SCOPE;
  }

  async currentAccessToken(caller: string, tokens: TokenStore): Promise<CallerTokenResult> {
    const stored = tokens.get(caller);
    if (!stored) return { status: 'sign-in-required' };
    if (!this.isNearExpiry(stored)) return { status: 'ok', accessToken: stored.accessToken };
    return this.refreshShared(caller, tokens);
  }

  async accessTokenAfterUnauthorized(
    caller: string,
    tokens: TokenStore,
    rejectedAccessToken: string | undefined
  ): Promise<CallerTokenResult> {
    const running = this.inFlight.get(caller);
    if (running) return running;
    const stored = tokens.get(caller);
    if (!stored) return { status: 'sign-in-required' };
    if (
      rejectedAccessToken !== undefined &&
      stored.accessToken !== rejectedAccessToken &&
      !this.isNearExpiry(stored)
    ) {
      return { status: 'ok', accessToken: stored.accessToken };
    }
    return this.refreshShared(caller, tokens);
  }

  private isNearExpiry(token: StoredMindbodyToken): boolean {
    const expiresAt = Date.parse(token.expiresAt);
    return !Number.isFinite(expiresAt) || expiresAt - this.now() <= REFRESH_MARGIN_MS;
  }

  private refreshShared(caller: string, tokens: TokenStore): Promise<CallerTokenResult> {
    const running = this.inFlight.get(caller);
    if (running) return running;
    const refresh = this.refresh(caller, tokens).finally(() => {
      this.inFlight.delete(caller);
    });
    this.inFlight.set(caller, refresh);
    return refresh;
  }

  private async refresh(caller: string, tokens: TokenStore): Promise<CallerTokenResult> {
    const stored = tokens.get(caller);
    if (!stored) return { status: 'sign-in-required' };

    let reply: TokenEndpointReply;
    try {
      reply = await this.postRefreshToken(stored.refreshToken);
    } catch (error: unknown) {
      return { status: 'refresh-failed', message: errorMessage(error) };
    }

    const grant = grantedToken(reply);
    if (!grant) return this.refuse(caller, tokens);

    const claims = decodeTokenClaims(grant.accessToken);
    if (failedTokenChecks(claims, this.options.siteId).length > 0) return this.refuse(caller, tokens);

    tokens.set(caller, renewedToken(stored, grant, claims, this.now()));
    return { status: 'ok', accessToken: grant.accessToken };
  }

  private async postRefreshToken(refreshToken: string): Promise<TokenEndpointReply> {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      scope: this.scope,
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
    });
    const response = await axios.post(this.tokenEndpoint, body.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      validateStatus: () => true,
    });
    return { status: response.status, data: response.data };
  }

  private refuse(caller: string, tokens: TokenStore): CallerTokenResult {
    tokens.delete(caller);
    return { status: 'sign-in-required' };
  }
}
