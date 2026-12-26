import { secretStoreCommand, type SatContext, type SecretSlot } from "./op-sat.js";

export const OAUTH_STORE_SERVICE = "mindbody-oauth-token";

export const OAUTH_REFRESH_STORE_SERVICE = "mindbody-oauth-refresh-token";

export const EXPIRY_MARGIN_MS = 60_000;

export interface StoredToken {
  accessToken: string;
  siteId: string;
  expiresAt: string;
}

export interface StoredRefreshToken {
  refreshToken: string;
  siteId: string;
  clientId: string;
  issuedAt: string;
  signedInAt: string;
  expiresAt?: string;
  userType?: string;
  subscriberId?: string;
}

export type RefreshTokenProblem = { problem: string; discard: boolean };

export type TokenStoreContext = Pick<SatContext, "runner" | "platform" | "localAppData">;

function siteSlot(service: string, label: string, siteId: string): SecretSlot {
  if (!/^-?\d+$/.test(siteId)) throw new Error(`Bad site ID for the token store: ${siteId}`);
  return {
    macService: service,
    macAccount: `site-${siteId}`,
    label: `${label}, site ${siteId}`,
    linuxService: service,
    linuxAccount: `site-${siteId}`,
    windowsDir: service,
    windowsFile: `site-${siteId}.bin`,
  };
}

export function oauthTokenSlot(siteId: string): SecretSlot {
  return siteSlot(OAUTH_STORE_SERVICE, "Mindbody OAuth probe token", siteId);
}

export function oauthRefreshTokenSlot(siteId: string): SecretSlot {
  return siteSlot(OAUTH_REFRESH_STORE_SERVICE, "Mindbody OAuth probe refresh token", siteId);
}

export function encodeStoredToken(accessToken: string, siteId: string, expiresInSeconds: number, now: Date): string {
  const expiresAt = new Date(now.getTime() + expiresInSeconds * 1000).toISOString();
  return JSON.stringify({ accessToken, siteId, expiresAt } satisfies StoredToken);
}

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

export function decodeStoredRefreshToken(
  text: string,
  siteId: string,
  clientId: string,
  now: Date
): StoredRefreshToken | RefreshTokenProblem {
  let parsed: Partial<StoredRefreshToken>;
  try {
    parsed = JSON.parse(text) as Partial<StoredRefreshToken>;
  } catch {
    return { problem: "the stored refresh entry is not readable", discard: true };
  }
  const required = [parsed.refreshToken, parsed.siteId, parsed.clientId, parsed.issuedAt, parsed.signedInAt];
  if (required.some((value) => typeof value !== "string" || !value)) {
    return { problem: "the stored refresh entry is incomplete", discard: true };
  }
  if (parsed.siteId !== siteId) {
    return { problem: `the stored refresh token is for site ${String(parsed.siteId)}, not ${siteId}`, discard: false };
  }
  if (parsed.clientId !== clientId) {
    return { problem: "the stored refresh token was issued to another OAuth client (MB_OAUTH_CLIENT_ID differs)", discard: false };
  }
  if (parsed.expiresAt !== undefined) {
    const expiresAt = Date.parse(parsed.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) {
      return { problem: `the stored refresh token expired at ${parsed.expiresAt}`, discard: true };
    }
  }
  return parsed as StoredRefreshToken;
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
  if (result.exitCode !== 0) throw new Error(`Unable to store the OAuth token for site ${siteId} in the OS store`);
  return JSON.parse(input) as StoredToken;
}

export async function saveRefreshToken(entry: StoredRefreshToken, ctx: TokenStoreContext): Promise<void> {
  if (!entry.refreshToken) throw new Error("Refusing to store an empty refresh token");
  const input = JSON.stringify(entry);
  const result = await ctx.runner.run(secretStoreCommand("install", oauthRefreshTokenSlot(entry.siteId), ctx, { input }));
  if (result.exitCode !== 0) throw new Error(`Unable to store the OAuth refresh token for site ${entry.siteId} in the OS store`);
}

const MACOS_ITEM_NOT_FOUND_EXIT_CODE = 44;

async function deleteIfStored(slot: SecretSlot, ctx: TokenStoreContext): Promise<boolean> {
  const { exitCode } = await ctx.runner.run(secretStoreCommand("delete", slot, ctx));
  return exitCode === 0 || (ctx.platform === "darwin" && exitCode === MACOS_ITEM_NOT_FOUND_EXIT_CODE);
}

export async function forgetToken(siteId: string, ctx: TokenStoreContext): Promise<void> {
  if (!(await deleteIfStored(oauthTokenSlot(siteId), ctx))) throw new Error(`Unable to delete the OAuth token for site ${siteId} from the OS store`);
}

export async function forgetRefreshToken(siteId: string, ctx: TokenStoreContext): Promise<void> {
  if (!(await deleteIfStored(oauthRefreshTokenSlot(siteId), ctx))) throw new Error(`Unable to delete the OAuth refresh token for site ${siteId} from the OS store`);
}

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

export async function loadRefreshToken(
  siteId: string,
  clientId: string,
  ctx: TokenStoreContext,
  now: Date = new Date()
): Promise<StoredRefreshToken | RefreshTokenProblem> {
  const result = await ctx.runner.run(secretStoreCommand("read", oauthRefreshTokenSlot(siteId), ctx));
  if (result.exitCode !== 0 || !result.stdout.trim()) return { problem: `no stored refresh token for site ${siteId}`, discard: false };
  const decoded = decodeStoredRefreshToken(result.stdout.trim(), siteId, clientId, now);
  if ("problem" in decoded && decoded.discard) await forgetRefreshToken(siteId, ctx).catch(() => undefined);
  return decoded;
}
