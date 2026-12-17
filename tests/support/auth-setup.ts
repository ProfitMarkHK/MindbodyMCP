import { LOGIN_ENV, DEPLOYMENT_ENV, REMOVED_AUTH_MODE_ENV } from '../../src/api/authMode.js';

export const AUTH_SETUP_ENV = [DEPLOYMENT_ENV, LOGIN_ENV, REMOVED_AUTH_MODE_ENV] as const;

export const REMOTE_OAUTH_ENV = { [DEPLOYMENT_ENV]: 'remote', [LOGIN_ENV]: 'oauth' } as const;

export const LOCAL_OAUTH_ENV = { [DEPLOYMENT_ENV]: 'local', [LOGIN_ENV]: 'oauth' } as const;

export function useRemoteOAuth(env: NodeJS.ProcessEnv = process.env): void {
  delete env[REMOVED_AUTH_MODE_ENV];
  Object.assign(env, REMOTE_OAUTH_ENV);
}

export function useLocalOAuth(env: NodeJS.ProcessEnv = process.env): void {
  delete env[REMOVED_AUTH_MODE_ENV];
  Object.assign(env, LOCAL_OAUTH_ENV);
}

export function useSharedLogin(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of AUTH_SETUP_ENV) delete env[key];
}

export const REMOTE_SERVER_ENV = {
  ...REMOTE_OAUTH_ENV,
  CF_ACCESS_TEAM_DOMAIN: 'stub-team.cloudflareaccess.com',
  CF_ACCESS_AUD: 'stub-access-aud',
} as const;
