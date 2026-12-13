import axios from 'axios';
import { errorMessage } from '../utils/errors.js';
import { isPerUserAuthMode, SIGN_IN_PATH } from './authMode.js';
import { callerAccessToken, currentCaller } from './callerContext.js';

type IsoInstant = string;

const FALLBACK_TOKEN_LIFETIME_MS = 23 * 60 * 60 * 1000;
const EXPIRY_SAFETY_MARGIN_MS = 60_000;

interface TokenResponse {
  TokenType: string;
  AccessToken: string;
  Expires: IsoInstant;
}

interface UserToken {
  token: string;
  expiresAt: Date;
}

export class MindbodyAuthError extends Error {
  readonly isAuthError = true;

  constructor(message: string) {
    super(message);
    this.name = 'MindbodyAuthError';
  }
}

function siteIdHeader(): Record<string, string> {
  const siteId = process.env.MINDBODY_SITE_ID?.trim();
  return siteId ? { SiteId: siteId } : {};
}

function tokenExpiry(expires: IsoInstant | undefined): Date {
  if (!expires) return new Date(Date.now() + FALLBACK_TOKEN_LIFETIME_MS);
  return new Date(new Date(expires).getTime() - EXPIRY_SAFETY_MARGIN_MS);
}

function perUserAccessToken(): string {
  const token = callerAccessToken();
  if (!token) {
    const caller = currentCaller()?.caller;
    throw new MindbodyAuthError(
      `No Mindbody credential is stored for ${caller ?? 'this caller'}; sign in at ${SIGN_IN_PATH}`
    );
  }
  return token;
}

export function assertCallerCredential(): void {
  if (!isPerUserAuthMode()) return;
  perUserAccessToken();
}

function tokenErrorMessage(error: unknown): string {
  const status = axios.isAxiosError(error) ? error.response?.status : undefined;
  const mindbodyMessage = axios.isAxiosError(error) ? error.response?.data?.Error?.Message : undefined;
  const message = typeof mindbodyMessage === 'string' && mindbodyMessage.trim() !== ''
    ? mindbodyMessage
    : errorMessage(error);
  return `Mindbody user token request failed (${status ?? 'no status'}): ${message}`;
}

class MindbodyAuth {
  private userToken: UserToken | null = null;
  private issueSharedByConcurrentCallers: Promise<string> | null = null;
  private readonly apiUrl: string;

  constructor() {
    this.apiUrl = process.env.MINDBODY_API_URL || 'https://api.mindbodyonline.com/public/v6';
  }

  private hasSourceCredentials(): boolean {
    return !!(process.env.MINDBODY_SOURCE_NAME && process.env.MINDBODY_SOURCE_PASSWORD);
  }

  async getUserToken(): Promise<string> {
    if (isPerUserAuthMode()) return perUserAccessToken();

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
    try {
      const response = await axios.post<TokenResponse>(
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
        }
      );

      this.userToken = {
        token: response.data.AccessToken,
        expiresAt: tokenExpiry(response.data.Expires),
      };

      return this.userToken.token;
    } catch (error: unknown) {
      throw new MindbodyAuthError(tokenErrorMessage(error));
    }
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
