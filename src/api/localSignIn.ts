import type { JWTVerifyGetKey } from 'jose';
import { errorMessage } from '../utils/errors.js';
import {
  ALLOWED_AUTH_SETUPS,
  LOGIN_ENV,
  DEPLOYMENT_ENV,
  isLocalOAuth,
  LOCAL_CALLER,
  parseAuthSetup,
} from './authMode.js';
import { EncryptedFileTokenStore, resolveLocalTokenStoreSettings } from './fileTokenStore.js';
import { OAuthSignIn, resolveOAuthSignInSettings } from './oauthSignIn.js';

export interface LocalSignInIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  readPastedAddress: () => Promise<string | undefined>;
  identityUrl?: string;
  idTokenKeys?: JWTVerifyGetKey;
  now?: () => number;
}

export interface LocalSignOutIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
}

function localStore(env: NodeJS.ProcessEnv): EncryptedFileTokenStore {
  const setup = parseAuthSetup(env);
  if (!isLocalOAuth(setup)) {
    throw new Error(
      `Local sign-in needs ${DEPLOYMENT_ENV}=local and ${LOGIN_ENV}=oauth; ` +
      `this environment is ${setup.deployment} + ${setup.credential} (allowed: ${ALLOWED_AUTH_SETUPS})`
    );
  }
  return new EncryptedFileTokenStore(resolveLocalTokenStoreSettings(env));
}

export async function runLocalSignIn(io: LocalSignInIo): Promise<number> {
  let signIn: OAuthSignIn;
  try {
    const tokens = localStore(io.env);
    const settings = resolveOAuthSignInSettings(io.env, tokens, parseAuthSetup(io.env));
    signIn = new OAuthSignIn({
      ...settings,
      ...(io.identityUrl ? { identityUrl: io.identityUrl } : {}),
      ...(io.idTokenKeys ? { idTokenKeys: io.idTokenKeys } : {}),
      ...(io.now ? { now: io.now } : {}),
    });
  } catch (error) {
    io.out(errorMessage(error));
    return 2;
  }
  const authorizeUrl = signIn.start(LOCAL_CALLER);
  io.out('1. Open this address in your browser and sign in with your Mindbody staff login:');
  io.out('');
  io.out(authorizeUrl);
  io.out('');
  io.out('2. The browser then shows an error such as "can\'t reach this page". That is expected.');
  io.out('   Copy the whole address from the address bar, including everything after #.');
  io.out('3. Paste it below within 5 minutes and press Enter.');
  const pasted = await io.readPastedAddress();
  if (!pasted?.trim()) {
    io.out('Nothing was pasted, so nothing was stored.');
    return 1;
  }
  let result;
  try {
    result = await signIn.completeFromPastedAddress(LOCAL_CALLER, pasted);
  } catch {
    io.out('Mindbody sign-in failed: the sign-in could not be completed. Nothing was stored.');
    return 1;
  }
  io.out(`${result.title}. ${result.detail}`);
  return result.status === 200 ? 0 : 1;
}

export function runLocalSignOut(io: LocalSignOutIo): number {
  try {
    const removed = localStore(io.env).delete(LOCAL_CALLER);
    io.out(removed ? 'Signed out: the stored Mindbody token was removed.' : 'No Mindbody sign-in was stored.');
    return 0;
  } catch (error) {
    io.out(errorMessage(error));
    return 2;
  }
}
