export const AUTH_MODE_ENV = 'MINDBODY_AUTH_MODE';
export const SIGN_IN_PATH = '/oauth/start';
export const SIGN_IN_CALLBACK_PATH = '/oauth/callback';

export type AuthMode = 'shared' | 'per-user';

export function parseAuthMode(raw: string | undefined): AuthMode {
  const value = raw?.trim().toLowerCase();
  if (!value || value === 'shared') return 'shared';
  if (value === 'per-user') return 'per-user';
  throw new Error(`${AUTH_MODE_ENV} must be shared or per-user; got "${raw}"`);
}

export function currentAuthMode(): AuthMode {
  return parseAuthMode(process.env[AUTH_MODE_ENV]);
}

export function isPerUserAuthMode(): boolean {
  return currentAuthMode() === 'per-user';
}

export function assertAuthModeCombinations(input: {
  mode: AuthMode;
  transport: string;
  allowUnauthenticated: boolean;
}): void {
  if (input.mode !== 'per-user') return;
  if (input.transport !== 'http') {
    throw new Error(
      `${AUTH_MODE_ENV}=per-user requires the http transport; ${input.transport} has no verified caller`
    );
  }
  if (input.allowUnauthenticated) {
    throw new Error(
      `${AUTH_MODE_ENV}=per-user cannot be combined with MCP_ALLOW_UNAUTHENTICATED; per-user mode needs a verified caller`
    );
  }
}
