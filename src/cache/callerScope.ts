import type { AuthSetup } from '../api/authMode.js';
import type { TokenStore } from '../api/tokenStore.js';
import type { CacheScope } from './scope.js';

export function cacheScopeForCaller(caller: string, tokens: TokenStore): CacheScope | undefined {
  const token = tokens.get(caller);
  return token ? { siteId: token.siteId, principal: token.subject } : undefined;
}

export function cacheScopeForAuthSetup(
  setup: AuthSetup,
  tokens: TokenStore | undefined
): ((caller: string) => CacheScope | undefined) | undefined {
  if (setup.credential !== 'oauth') return undefined;
  if (!tokens) return () => undefined;
  return (caller) => cacheScopeForCaller(caller, tokens);
}
