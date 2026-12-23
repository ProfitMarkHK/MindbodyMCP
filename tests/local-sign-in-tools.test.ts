import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { COMPLETE_SIGN_IN_TOOL, LOCAL_CALLER, SIGN_OUT_TOOL, START_SIGN_IN_TOOL } from '../src/api/authMode.js';
import { OAuthSignIn, PASTE_SIGN_IN_RESPONSE_MODE } from '../src/api/oauthSignIn.js';
import type { StoredMindbodyToken, TokenStore } from '../src/api/tokenStore.js';
import { localSignInHandlers } from '../src/tools/localSignIn.js';
import {
  CLIENT_ID,
  SITE,
  idTokenKeys,
  idpResponse,
  staffClaims,
  startIdentityProvider,
  tokenAnswer,
  type IdTokenOptions,
  type StubIdentityProvider,
} from './support/stub-identity-provider.js';

const REDIRECT_URI = 'https://127.0.0.1:8787/callback';
const CODE = 'stub-code-pasted-in-chat';

const textOf = (result: CallToolResult): string => result.content.map((block) => ('text' in block ? block.text : '')).join('');

describe('signing in from the chat', () => {
  let idp: StubIdentityProvider;
  let stored: Map<string, StoredMindbodyToken>;
  let handlers: ReturnType<typeof localSignInHandlers>;
  let opened: string[];
  let browserOpens: boolean;

  beforeAll(async () => {
    idp = await startIdentityProvider();
  });

  afterAll(async () => {
    await idp.stop();
  });

  beforeEach(() => {
    idp.tokenRequests.length = 0;
    idp.respond(() => tokenAnswer(staffClaims()));
    stored = new Map();
    opened = [];
    browserOpens = true;
    const tokens: TokenStore = {
      get: (caller) => stored.get(caller),
      set: (caller, token) => void stored.set(caller, token),
      delete: (caller) => stored.delete(caller),
    };
    const signIn = new OAuthSignIn({
      siteId: SITE,
      clientId: CLIENT_ID,
      clientSecret: 'stub-web-secret',
      redirectUri: REDIRECT_URI,
      tokens,
      identityUrl: idp.url,
      idTokenKeys,
      responseMode: PASTE_SIGN_IN_RESPONSE_MODE,
      restartInstruction: `Start again with the ${START_SIGN_IN_TOOL} tool.`,
    });
    handlers = localSignInHandlers(signIn, tokens, async (url) => {
      opened.push(url);
      return browserOpens;
    });
  });

  async function redirectParams(options: IdTokenOptions = {}): Promise<URLSearchParams> {
    const started = textOf(await handlers[START_SIGN_IN_TOOL]({}));
    const link = started.split('\n').find((line) => line.startsWith(idp.url));
    return idpResponse(idp, new URL(link!), CODE, options);
  }

  const complete = (address?: unknown) => handlers[COMPLETE_SIGN_IN_TOOL]({ address });

  it('opens the sign-in link in the browser and always returns the same link', async () => {
    for (const outcome of [true, false]) {
      opened.length = 0;
      browserOpens = outcome;
      const started = textOf(await handlers[START_SIGN_IN_TOOL]({}));
      expect(opened).toHaveLength(1);
      expect(opened[0]).toStartWith(idp.url);
      expect(started.split('\n')).toContain(opened[0]);
      expect(started.includes('could not be opened')).toBe(!outcome);
    }
  });

  it('stores the token for a valid pasted address without repeating it, and signs out again', async () => {
    const params = await redirectParams();
    const result = await complete(`${REDIRECT_URI}#${params}`);
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(result)).toContain('Mindbody sign-in complete');
    for (const name of ['code', 'id_token', 'state']) expect(textOf(result)).not.toContain(params.get(name)!);
    expect(stored.get(LOCAL_CALLER)).toMatchObject({ subject: 'staff-sub-1', siteId: SITE });

    expect(textOf(await handlers[SIGN_OUT_TOOL]({}))).toContain('Signed out');
    expect(textOf(await handlers[SIGN_OUT_TOOL]({}))).toBe('No Mindbody sign-in was stored.');
  });

  it('stores nothing for a wrong state, a wrong nonce, another origin, or no address', async () => {
    const wrongState = await redirectParams();
    wrongState.set('state', 'not-the-state');
    const attempts = [
      await complete(`${REDIRECT_URI}#${wrongState}`),
      await complete(`${REDIRECT_URI}#${await redirectParams({ claims: { nonce: 'another-nonce' } })}`),
      await complete(`https://example.com/callback#${await redirectParams()}`),
      await complete('   '),
      await complete(),
    ];
    for (const result of attempts) {
      expect(result.isError).toBe(true);
      expect(textOf(result)).not.toContain(CODE);
    }
    expect(textOf(attempts[0])).toContain(START_SIGN_IN_TOOL);
    expect(stored.size).toBe(0);
    expect(idp.tokenRequests).toHaveLength(0);
  });
});
