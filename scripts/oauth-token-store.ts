/**
 * The OAuth probe's access token in the OS secret store, so one browser sign-in serves several
 * probe runs until the token expires (an hour; a native client gets no refresh token).
 *
 * Same stores and same rules as the 1Password SAT (scripts/op-sat.ts): the token goes in on stdin,
 * never in argv, and is read back on stdout of a child process. One slot per site; a new sign-in
 * for the same site replaces it. An expired token is deleted when it is found.
 */
import { secretStoreCommand, type SatContext, type SecretSlot } from "./op-sat.js";

export const OAUTH_STORE_SERVICE = "mindbody-oauth-token";

/** Refuse a token this close to expiry, so a run does not fail halfway through. */
export const EXPIRY_MARGIN_MS = 60_000;

export interface StoredToken {
  accessToken: string;
  siteId: string;
  expiresAt: string;
}

export type TokenStoreContext = Pick<SatContext, "runner" | "platform" | "localAppData">;

export function oauthTokenSlot(siteId: string): SecretSlot {
  if (!/^-?\d+$/.test(siteId)) throw new Error(`Bad site ID for the token store: ${siteId}`);
  return {
    macService: OAUTH_STORE_SERVICE,
    macAccount: `site-${siteId}`,
    label: `Mindbody OAuth probe token, site ${siteId}`,
    linuxService: OAUTH_STORE_SERVICE,
    linuxAccount: `site-${siteId}`,
    windowsDir: OAUTH_STORE_SERVICE,
    windowsFile: `site-${siteId}.bin`,
  };
}

export function encodeStoredToken(accessToken: string, siteId: string, expiresInSeconds: number, now: Date): string {
  const expiresAt = new Date(now.getTime() + expiresInSeconds * 1000).toISOString();
  return JSON.stringify({ accessToken, siteId, expiresAt } satisfies StoredToken);
}

/** The stored token when it is for `siteId` and still usable at `now`, else the reason it is not. */
export function decodeStoredToken(text: string, siteId: string, now: Date): StoredToken | { problem: string } {
  let parsed: Partial<StoredToken>;
  try {
    parsed = JSON.parse(text) as Partial<StoredToken>;
  } catch {
    return { problem: "the stored entry is not readable" };
  }
  if (typeof parsed.accessToken !== "string" || !parsed.accessToken || typeof parsed.expiresAt !== "string") {
    return { problem: "the stored entry is incomplete" };
  }
  if (parsed.siteId !== siteId) return { problem: `the stored token is for site ${String(parsed.siteId)}, not ${siteId}` };
  const expiresAt = Date.parse(parsed.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt - EXPIRY_MARGIN_MS <= now.getTime()) {
    return { problem: `the stored token expired at ${parsed.expiresAt}` };
  }
  return { accessToken: parsed.accessToken, siteId, expiresAt: parsed.expiresAt };
}

export async function saveToken(
  accessToken: string,
  siteId: string,
  expiresInSeconds: number,
  ctx: TokenStoreContext,
  now: Date = new Date()
): Promise<StoredToken> {
  if (!Number.isFinite(expiresInSeconds) || expiresInSeconds <= 0) throw new Error(`Bad expires_in: ${expiresInSeconds}`);
  const input = encodeStoredToken(accessToken, siteId, expiresInSeconds, now);
  const result = await ctx.runner.run(secretStoreCommand("install", oauthTokenSlot(siteId), ctx, { input }));
  // stdout and stderr are never shown: either could carry the token.
  if (result.exitCode !== 0) throw new Error(`Unable to store the OAuth token for site ${siteId} in the OS store`);
  return JSON.parse(input) as StoredToken;
}

export async function forgetToken(siteId: string, ctx: TokenStoreContext): Promise<void> {
  const result = await ctx.runner.run(secretStoreCommand("delete", oauthTokenSlot(siteId), ctx));
  if (result.exitCode !== 0) throw new Error(`Unable to delete the OAuth token for site ${siteId} from the OS store`);
}

/** The usable token for `siteId`; an expired or mismatched one is deleted and reported. */
export async function loadToken(
  siteId: string,
  ctx: TokenStoreContext,
  now: Date = new Date()
): Promise<StoredToken | { problem: string }> {
  const result = await ctx.runner.run(secretStoreCommand("read", oauthTokenSlot(siteId), ctx));
  if (result.exitCode !== 0 || !result.stdout.trim()) return { problem: `no stored token for site ${siteId}` };
  const decoded = decodeStoredToken(result.stdout.trim(), siteId, now);
  if ("problem" in decoded) await forgetToken(siteId, ctx).catch(() => undefined);
  return decoded;
}
