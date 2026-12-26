import axios, { type AxiosResponse } from 'axios';
import { errorMessage } from '../utils/errors.js';
import { usesCallerTokens } from './authMode.js';
import { MindbodyAuthError, signInRequired } from './authError.js';
import { AUTH_REQUEST_TIMEOUT_MS } from './authRequest.js';
import { currentCaller } from './callerContext.js';
import { EXPIRY_MARGIN_MS } from './tokenRenewal.js';

export { MindbodyAuthError };

type IsoInstant = string;

const FALLBACK_TOKEN_LIFETIME_MS = 23 * 60 * 60 * 1000;

interface TokenResponse {
  TokenType?: string;
  AccessToken?: unknown;
  Expires?: IsoInstant;
}

type UncheckedTokenReply = TokenResponse | string | null | undefined;

interface UserToken {
  token: string;
  expiresAt: Date;
}

function siteIdHeader(): Record<string, string> {
  const siteId = process.env.MINDBODY_SITE_ID?.trim();
  return siteId ? { SiteId: siteId } : {};
}

function tokenExpiry(expires: IsoInstant | undefined): Date {
  if (!expires) return new Date(Date.now() + FALLBACK_TOKEN_LIFETIME_MS);
  return new Date(new Date(expires).getTime() - EXPIRY_MARGIN_MS);
}

function issuedToken(response: AxiosResponse<UncheckedTokenReply>): UserToken {
  const reply = response.data && typeof response.data === 'object' ? response.data : {};
  const token = reply.AccessToken;
  if (typeof token !== 'string' || token.trim() === '') {
    throw new MindbodyAuthError(`Mindbody user token request failed (${response.status}): the reply carried no AccessToken`);
  }
  return { token, expiresAt: tokenExpiry(reply.Expires) };
}

export function assertCallerCredential(): void {
  if (!usesCallerTokens()) return;
  const context = currentCaller();
  if (!context || !context.tokens.get(context.caller)) throw signInRequired(context?.caller);
}

function tokenErrorMessage(error: unknown): string {
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  const mindbodyMessage = axios.isAxiosError(error) ? error.response?.data?.Error?.Message : undefined;
  const message = typeof mindbodyMessage === 'string' && mindbodyMessage.trim() !== ''
    ? mindbodyMessage
    : errorMessage(error);
  return `Mindbody user token request failed (${status ?? 'no status'}): ${message}`;
}

export class MindbodyAuth {
  private userToken: UserToken | null = null;
  private issueSharedByConcurrentCallers: Promise<string> | null = null;
  private readonly apiUrl: string;

  constructor() {
    this.apiUrl = process.env.MINDBODY_API_URL || 'https://api.mindbodyonline.com/public/v6';
  }

  private hasSourceCredentials(): boolean {
    return !!(process.env.MINDBODY_SOURCE_NAME && process.env.MINDBODY_SOURCE_PASSWORD);
  }

  private async callerToken(): Promise<string> {
    const context = currentCaller();
    if (!context) throw signInRequired(undefined);
    const token = context.tokens.get(context.caller);
    if (!token) throw signInRequired(context.caller);
    return context.renewal ? context.renewal.accessToken(context.caller) : token.accessToken;
  }

  async renewCallerToken(usedAccessToken: string): Promise<string> {
    const context = currentCaller();
    if (!context) throw signInRequired(undefined);
    if (!context.renewal) {
      const token = context.tokens.get(context.caller);
      if (!token) throw signInRequired(context.caller);
      return token.accessToken;
    }
    return context.renewal.afterUnauthorized(context.caller, usedAccessToken);
  }

  async getUserToken(): Promise<string> {
    if (usesCallerTokens()) return this.callerToken();

    if (!this.hasSourceCredentials()) {
      throw new MindbodyAuthError(
        'MINDBODY_SOURCE_NAME and MINDBODY_SOURCE_PASSWORD must be set; refusing to call Mindbody without a user token'
      );
    }

    if (this.userToken && this.userToken.expiresAt > new Date()) {
      return this.userToken.token;
    }

    this.issueSharedByConcurrentCallers ??= this.issueToken().finally(() => {
      this.issueSharedByConcurrentCallers = null;
    });
    return this.issueSharedByConcurrentCallers;
  }

  private async issueToken(): Promise<string> {
    let response: AxiosResponse<UncheckedTokenReply>;
    try {
      response = await axios.post<UncheckedTokenReply>(
        `${this.apiUrl}/usertoken/issue`,
        {
          Username: process.env.MINDBODY_SOURCE_NAME,
          Password: process.env.MINDBODY_SOURCE_PASSWORD,
        },
        {
          headers: {
            'Api-Key': process.env.MINDBODY_API_KEY!,
            ...siteIdHeader(),
            'Content-Type': 'application/json',
          },
          timeout: AUTH_REQUEST_TIMEOUT_MS,
        }
      );
    } catch (error: unknown) {
      throw new MindbodyAuthError(tokenErrorMessage(error));
    }

    this.userToken = issuedToken(response);
    return this.userToken.token;
  }

  resetTokenState(): void {
    this.userToken = null;
  }

  getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Api-Key': process.env.MINDBODY_API_KEY!,
      ...siteIdHeader(),
      'Content-Type': 'application/json',
    };

    return headers;
  }

  async getAuthHeaders(): Promise<Record<string, string>> {
    const headers = this.getHeaders();
    headers['Authorization'] = `Bearer ${await this.getUserToken()}`;
    return headers;
  }
}

export const mindbodyAuth = new MindbodyAuth();
