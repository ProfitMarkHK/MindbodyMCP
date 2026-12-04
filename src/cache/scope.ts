import { AsyncLocalStorage } from 'node:async_hooks';

export interface CacheScope {
  siteId: string;
  principal: string;
}

export const SOURCE_USER_PRINCIPAL = 'source-user';
export const UNPINNED_SITE = 'unpinned';

const scopeStorage = new AsyncLocalStorage<CacheScope>();

export function sharedLoginScope(): CacheScope {
  return {
    siteId: process.env.MINDBODY_SITE_ID?.trim() || UNPINNED_SITE,
    principal: SOURCE_USER_PRINCIPAL,
  };
}

export function runWithCacheScope<T>(scope: CacheScope, work: () => T): T {
  if (!scope.siteId || !scope.principal) throw new Error('A cache scope needs a site and a principal');
  return scopeStorage.run(scope, work);
}

export function currentCacheScope(): CacheScope {
  return scopeStorage.getStore() ?? sharedLoginScope();
}
