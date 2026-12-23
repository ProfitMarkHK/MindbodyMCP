export const DEPLOYMENT_ENV = 'MINDBODY_DEPLOYMENT';
export const LOGIN_ENV = 'MINDBODY_CREDENTIAL';
export const REMOVED_AUTH_MODE_ENV = 'MINDBODY_AUTH_MODE';
export const SIGN_IN_PATH = '/oauth/start';
export const SIGN_IN_CALLBACK_PATH = '/oauth/callback';
export const LOCAL_SIGN_IN_COMMAND = 'bun run signin';
export const LOCAL_SIGN_OUT_COMMAND = 'bun run signout';
export const START_SIGN_IN_TOOL = 'startMindbodySignIn';
export const COMPLETE_SIGN_IN_TOOL = 'completeMindbodySignIn';
export const SIGN_OUT_TOOL = 'signOutOfMindbody';
export const LOCAL_CALLER = 'local-user';

export type Deployment = 'local' | 'remote';
export type Credential = 'shared' | 'oauth';

export type AuthSetup =
  | { deployment: 'local'; credential: 'shared' }
  | { deployment: 'local'; credential: 'oauth' }
  | { deployment: 'remote'; credential: 'oauth' };

export const ALLOWED_AUTH_SETUPS = 'local + shared, local + oauth, or remote + oauth';

const DEPLOYMENTS: readonly Deployment[] = ['local', 'remote'];
const CREDENTIALS: readonly Credential[] = ['shared', 'oauth'];
const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function choice<T extends string>(env: NodeJS.ProcessEnv, name: string, allowed: readonly T[], fallback: T): T {
  const raw = env[name];
  const value = raw?.trim().toLowerCase();
  if (!value) return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`${name} must be ${allowed.join(' or ')}; got "${raw}"`);
}

export function parseAuthSetup(env: NodeJS.ProcessEnv): AuthSetup {
  if (env[REMOVED_AUTH_MODE_ENV]?.trim()) {
    throw new Error(
      `${REMOVED_AUTH_MODE_ENV} was removed; unset it and set ${DEPLOYMENT_ENV}=local|remote and ` +
      `${LOGIN_ENV}=shared|oauth instead (allowed: ${ALLOWED_AUTH_SETUPS})`
    );
  }
  const deployment = choice(env, DEPLOYMENT_ENV, DEPLOYMENTS, 'local');
  const credential = choice(env, LOGIN_ENV, CREDENTIALS, 'shared');
  if (deployment === 'remote' && credential === 'shared') {
    throw new Error(
      `${DEPLOYMENT_ENV}=remote needs ${LOGIN_ENV}=oauth: a remote server never uses the shared login ` +
      `(allowed: ${ALLOWED_AUTH_SETUPS})`
    );
  }
  return deployment === 'remote' ? { deployment, credential: 'oauth' } : { deployment, credential };
}

export function currentAuthSetup(): AuthSetup {
  return parseAuthSetup(process.env);
}

export function usesCallerTokens(): boolean {
  return currentAuthSetup().credential === 'oauth';
}

export function isLocalOAuth(setup: AuthSetup): boolean {
  return setup.deployment === 'local' && setup.credential === 'oauth';
}

export function signInInstruction(setup: AuthSetup = currentAuthSetup()): string {
  return setup.deployment === 'local'
    ? `call the ${START_SIGN_IN_TOOL} tool, or run \`${LOCAL_SIGN_IN_COMMAND}\` where this server is installed`
    : `sign in at ${SIGN_IN_PATH}`;
}

export interface TransportChoice {
  transport: string;
  host: string | undefined;
  allowUnauthenticated: boolean;
  accessConfigured: boolean;
}

export function effectiveHttpHost(choice: Pick<TransportChoice, 'host' | 'allowUnauthenticated'>): string {
  return choice.host || (choice.allowUnauthenticated ? '127.0.0.1' : '0.0.0.0');
}

function assertRemoteTransport(choice: TransportChoice): void {
  if (choice.transport !== 'http') {
    throw new Error(`${DEPLOYMENT_ENV}=remote requires the http transport; ${choice.transport} has no verified caller`);
  }
  if (choice.allowUnauthenticated) {
    throw new Error(`${DEPLOYMENT_ENV}=remote cannot be combined with MCP_ALLOW_UNAUTHENTICATED; it needs a verified caller`);
  }
  if (!choice.accessConfigured) {
    throw new Error(`${DEPLOYMENT_ENV}=remote requires Cloudflare Access: set CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD`);
  }
}

function assertLocalHttp(credential: Credential, choice: TransportChoice): void {
  const host = effectiveHttpHost(choice);
  if (!LOOPBACK_BIND_HOSTS.has(host)) {
    throw new Error(
      `${DEPLOYMENT_ENV}=local serves http on a loopback host only (got ${host}); ` +
      `an internet-facing server needs ${DEPLOYMENT_ENV}=remote with ${LOGIN_ENV}=oauth`
    );
  }
  if (credential === 'oauth' && !choice.allowUnauthenticated) {
    throw new Error(
      `${DEPLOYMENT_ENV}=local with ${LOGIN_ENV}=oauth serves http with MCP_ALLOW_UNAUTHENTICATED=true only; ` +
      'the one local user is the caller'
    );
  }
}

export function assertTransportAllowed(setup: AuthSetup, choice: TransportChoice): void {
  if (setup.deployment === 'remote') return assertRemoteTransport(choice);
  if (setup.credential === 'oauth' && choice.transport === 'sse') {
    throw new Error(`${LOGIN_ENV}=oauth is not supported over sse; use stdio, or http on loopback`);
  }
  if (choice.transport === 'http') assertLocalHttp(setup.credential, choice);
}
