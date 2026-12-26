import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { MindbodyAuth, MindbodyAuthError } from '../src/api/auth.js';
import { readLoginIdentity } from '../src/api/identity.js';
import { OAuthSignIn } from '../src/api/oauthSignIn.js';
import { InMemoryTokenStore } from '../src/api/tokenStore.js';
import { AUTH_SETUP_ENV, useSharedLogin } from './support/auth-setup.js';
import { STUB_FIXTURES } from './support/mindbody-stub.js';
import { speedUpAxiosTimeouts, startSilentServer, type SilentServer } from './support/silent-server.js';
import { CLIENT_ID, SITE, idTokenKeys, idpResponse } from './support/stub-identity-provider.js';

const TEST_LIMIT_MS = 5_000;
const CALLER = 'alice@example.com';
const MANAGED_ENV = [
  ...AUTH_SETUP_ENV,
  'MINDBODY_API_KEY',
  'MINDBODY_API_URL',
  'MINDBODY_SITE_ID',
  'MINDBODY_SOURCE_NAME',
  'MINDBODY_SOURCE_PASSWORD',
] as const;

describe('a credential request to a server that accepts the connection and never answers', () => {
  let silent: SilentServer;
  let restoreAxios: () => void;
  let savedEnv: Array<[string, string | undefined]>;

  beforeEach(async () => {
    savedEnv = MANAGED_ENV.map((key) => [key, process.env[key]]);
    silent = await startSilentServer();
    restoreAxios = speedUpAxiosTimeouts();
  });

  afterEach(() => {
    restoreAxios();
    silent.stop();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('B098: fails every waiting shared-login call, and the next call asks again', async () => {
    useSharedLogin();
    process.env.MINDBODY_API_KEY = STUB_FIXTURES.apiKey;
    process.env.MINDBODY_SITE_ID = SITE;
    process.env.MINDBODY_SOURCE_NAME = STUB_FIXTURES.sourceName;
    process.env.MINDBODY_SOURCE_PASSWORD = STUB_FIXTURES.sourcePassword;
    process.env.MINDBODY_API_URL = silent.url;
    const auth = new MindbodyAuth();

    const waiting = await Promise.allSettled([auth.getUserToken(), auth.getUserToken()]);
    for (const result of waiting) {
      expect(result.status).toBe('rejected');
      const { reason } = result as PromiseRejectedResult;
      expect(reason).toBeInstanceOf(MindbodyAuthError);
      expect(reason.message).toContain('timeout');
    }
    expect(silent.received()).toBe(1);

    silent.answerFromNowOn({ AccessToken: 'stub-token-after-recovery' });
    expect(await auth.getUserToken()).toBe('stub-token-after-recovery');
  }, TEST_LIMIT_MS);

  it('B099: fails the login identity lookup', async () => {
    const failure = await readLoginIdentity('stub-access-token', silent.url).catch((error: Error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/identity lookup failed.*timeout/);
    expect(silent.received()).toBe(1);
  }, TEST_LIMIT_MS);

  it('B103: answers the sign-in with "could not be reached" and stores nothing', async () => {
    const tokens = new InMemoryTokenStore();
    const signIn = new OAuthSignIn({
      siteId: SITE,
      clientId: CLIENT_ID,
      clientSecret: 'stub-web-secret',
      redirectUri: 'https://mcp.example.com/oauth/callback',
      tokens,
      identityUrl: silent.url,
      idTokenKeys,
    });
    const authorize = new URL(signIn.start(CALLER));
    const page = await signIn.callback(CALLER, await idpResponse(silent, authorize, 'code-1'));
    expect(page.status).toBe(400);
    expect(page.html).toContain('could not be reached');
    expect(tokens.get(CALLER)).toBeUndefined();
    expect(silent.received()).toBe(1);
  }, TEST_LIMIT_MS);
});
