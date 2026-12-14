import type { AuthMode } from '../api/authMode.js';
import type { TokenStore } from '../api/tokenStore.js';
import type { CacheScope } from './scope.js';

export function cacheScopeForCaller(caller: string, tokens: TokenStore): CacheScope | undefined {
  const token = tokens.get(caller);
  return token ? { siteId: token.siteId, principal: token.subject } : undefined;
}

export function cacheScopeForAuthMode(
  mode: AuthMode,
  tokens: TokenStore | undefined
): ((caller: string) => CacheScope | undefined) | undefined {
  if (mode !== 'per-user') return undefined;
  if (!tokens) return () => undefined;
  return (caller) => cacheScopeForCaller(caller, tokens);
}
