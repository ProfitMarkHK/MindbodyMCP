import { cacheIsBypassed, currentCacheScope } from './scope.js';

export {
  runWithCacheScope,
  runWithCacheScopeOrBypass,
  runWithoutCache,
  cacheIsBypassed,
  currentCacheScope,
  sharedLoginScope,
  SOURCE_USER_PRINCIPAL,
  type CacheScope,
} from './scope.js';

interface CacheEntry<T> {
  data: T;
  expiresAt: Date;
}

const SITE_WIDE = '*';

function scopedKey(key: string, siteWide: boolean): string {
  const { siteId, principal } = currentCacheScope();
  return JSON.stringify([siteId, siteWide ? SITE_WIDE : principal, key]);
}

export class SimpleCache {
  private cache: Map<string, CacheEntry<unknown>> = new Map();
  private defaultTTL: number;

  constructor(defaultTTLMinutes: number = 5) {
    this.defaultTTL = defaultTTLMinutes * 60 * 1000;
  }

  set<T>(key: string, value: T, ttlMinutes?: number): void {
    if (cacheIsBypassed()) return;
    this.store(scopedKey(key, false), value, ttlMinutes);
  }

  get<T>(key: string): T | null {
    if (cacheIsBypassed()) return null;
    return this.lookup<T>(scopedKey(key, false));
  }

  has(key: string): boolean {
    return this.get(key) !== null;
  }

  delete(key: string): void {
    if (cacheIsBypassed()) return;
    this.cache.delete(scopedKey(key, false));
  }

  setSiteWide<T>(key: string, value: T, ttlMinutes?: number): void {
    if (cacheIsBypassed()) return;
    this.store(scopedKey(key, true), value, ttlMinutes);
  }

  getSiteWide<T>(key: string): T | null {
    if (cacheIsBypassed()) return null;
    return this.lookup<T>(scopedKey(key, true));
  }

  deleteSiteWide(key: string): void {
    if (cacheIsBypassed()) return;
    this.cache.delete(scopedKey(key, true));
  }

  clear(): void {
    if (cacheIsBypassed()) return;
    this.cache.clear();
  }

  cleanup(): void {
    const now = new Date();
    for (const [key, entry] of this.cache.entries()) {
      if (entry.expiresAt < now) {
        this.cache.delete(key);
      }
    }
  }

  private store<T>(fullKey: string, value: T, ttlMinutes?: number): void {
    const ttl = ttlMinutes ? ttlMinutes * 60 * 1000 : this.defaultTTL;
    this.cache.set(fullKey, { data: value, expiresAt: new Date(Date.now() + ttl) });
  }

  private lookup<T>(fullKey: string): T | null {
    const entry = this.cache.get(fullKey);
    if (!entry) return null;
    if (entry.expiresAt < new Date()) {
      this.cache.delete(fullKey);
      return null;
    }
    return entry.data as T;
  }
}

export const teacherCache = new SimpleCache(60);
export const classCache = new SimpleCache(5);
export const generalCache = new SimpleCache(10);

setInterval(() => {
  teacherCache.cleanup();
  classCache.cleanup();
  generalCache.cleanup();
}, 5 * 60 * 1000);
