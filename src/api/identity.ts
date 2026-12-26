import axios from 'axios';
import { errorMessage } from '../utils/errors.js';
import { AUTH_REQUEST_TIMEOUT_MS } from './authRequest.js';
import { decodeTokenClaims, IDENTITY_BASE_URL } from './oauthSignIn.js';

export interface MindbodyLoginIdentity {
  email: string;
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function claimValue(claims: Record<string, unknown>, name: string): string | undefined {
  const key = Object.keys(claims).find((entry) => entry.toLowerCase() === name.toLowerCase());
  const value = key ? claims[key] : undefined;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function userTypeFromToken(accessToken: string): string | undefined {
  return claimValue(decodeTokenClaims(accessToken) ?? {}, 'UserType');
}

export async function readLoginIdentity(
  accessToken: string,
  identityUrl: string = IDENTITY_BASE_URL
): Promise<MindbodyLoginIdentity> {
  const url = `${identityUrl.replace(/\/+$/, '')}/connect/userinfo`;
  let status: number;
  let claims: Record<string, unknown>;
  try {
    const response = await axios.get(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      validateStatus: () => true,
      timeout: AUTH_REQUEST_TIMEOUT_MS,
    });
    status = response.status;
    claims = jsonObject(response.data);
  } catch (error) {
    throw new Error(`Mindbody identity lookup failed (no HTTP status): ${errorMessage(error)}`);
  }

  if (status < 200 || status >= 300) {
    throw new Error(`Mindbody identity lookup failed (HTTP ${status})`);
  }

  const email = claimValue(claims, 'email');
  if (!email) throw new Error('Mindbody identity lookup returned no email for the signed-in login');

  return { email };
}
