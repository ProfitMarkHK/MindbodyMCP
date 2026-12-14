import axios from 'axios';
import { errorMessage } from '../utils/errors.js';
import { isPerUserAuthMode, SIGN_IN_PATH } from './authMode.js';
import { currentCaller } from './callerContext.js';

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

function signInRequired(caller: string | undefined): MindbodyAuthError {
  return new MindbodyAuthError(
    `No Mindbody credential is stored for ${caller ?? 'this caller'}; sign in at ${SIGN_IN_PATH}`
  );
}

async function perUserAccessToken(rejectedAccessToken?: string): Promise<string> {
  const context = currentCaller();
  const stored = context ? context.tokens.get(context.caller) : undefined;
  if (!context || !stored) throw signInRequired(context?.caller);
  if (!context.refresh) return stored.accessToken;

  const result =
    rejectedAccessToken === undefined
      ? await context.refresh.currentAccessToken(context.caller, context.tokens)
      : await context.refresh.accessTokenAfterUnauthorized(context.caller, context.tokens, rejectedAccessToken);

  if (result.status === 'ok') return result.accessToken;
  if (result.status === 'sign-in-required') throw signInRequired(context.caller);
  throw new MindbodyAuthError(`Mindbody token refresh failed for ${context.caller}: ${result.message}`);
}

export async function assertCallerCredential(): Promise<void> {
  if (!isPerUserAuthMode()) return;
  await perUserAccessToken();
}

function tokenExpiry(expires: IsoInstant | undefined): Date {
  if (!expires) return new Date(Date.now() + FALLBACK_TOKEN_LIFETIME_MS);
  return new Date(new Date(expires).getTime() - EXPIRY_SAFETY_MARGIN_MS);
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

  async getUserToken(options: { rejectedAccessToken?: string } = {}): Promise<string> {
    if (isPerUserAuthMode()) return perUserAccessToken(options.rejectedAccessToken);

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

  async getAuthHeaders(options: { rejectedAccessToken?: string } = {}): Promise<Record<string, string>> {
    const headers = this.getHeaders();
    headers['Authorization'] = `Bearer ${await this.getUserToken(options)}`;
    return headers;
  }
}

export const mindbodyAuth = new MindbodyAuth();
