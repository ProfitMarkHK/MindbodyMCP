import { afterEach, describe, expect, it } from 'bun:test';
import {
  SimpleCache,
  currentCacheScope,
  runWithCacheScope,
  runWithCacheScopeOrBypass,
  runWithoutCache,
  cacheIsBypassed,
  SOURCE_USER_PRINCIPAL,
} from '../src/cache/index.js';
import { cacheScopeForAuthSetup, cacheScopeForCaller } from '../src/cache/callerScope.js';
import { InMemoryTokenStore, type StoredMindbodyToken } from '../src/api/tokenStore.js';
import type { IMindbodyClient } from '../src/api/client.js';
import { getLocationNames, getStaffNames } from '../src/utils/referenceData.js';

const ALICE = { siteId: '100', principal: 'staff-1' };
const BOB = { siteId: '100', principal: 'staff-2' };
const OTHER_SITE = { siteId: '200', principal: 'staff-1' };

const originalSiteId = process.env.MINDBODY_SITE_ID;
afterEach(() => {
  if (originalSiteId === undefined) delete process.env.MINDBODY_SITE_ID;
  else process.env.MINDBODY_SITE_ID = originalSiteId;
});

describe('cache scope', () => {
  it('defaults to the configured site and the source user', () => {
    process.env.MINDBODY_SITE_ID = '-99';
    expect(currentCacheScope()).toEqual({ siteId: '-99', principal: SOURCE_USER_PRINCIPAL });
    delete process.env.MINDBODY_SITE_ID;
    expect(currentCacheScope().siteId).toBe('unpinned');
  });

  it('refuses a scope without a site or a principal', () => {
    expect(() => runWithCacheScope({ siteId: '', principal: 'x' }, () => 1)).toThrow(/site and a principal/);
    expect(() => runWithCacheScope({ siteId: '1', principal: '' }, () => 1)).toThrow(/site and a principal/);
  });

  it('keeps the scope across awaits', async () => {
    const seen = await runWithCacheScope(ALICE, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return currentCacheScope();
    });
    expect(seen).toEqual(ALICE);
  });
});

describe('scoped entries', () => {
  it('never serves one principal an entry another principal cached', () => {
    const cache = new SimpleCache(5);
    runWithCacheScope(ALICE, () => cache.set('classes', ['alice view']));
    expect(runWithCacheScope(BOB, () => cache.get('classes'))).toBeNull();
    expect(runWithCacheScope(ALICE, () => cache.get('classes'))).toEqual(['alice view']);
  });

  it('shares a site-wide entry across principals of one site, never across sites', () => {
    const cache = new SimpleCache(5);
    runWithCacheScope(ALICE, () => cache.setSiteWide('site-info', 'site 100'));
    expect(runWithCacheScope(BOB, () => cache.getSiteWide('site-info'))).toBe('site 100');
    expect(runWithCacheScope(OTHER_SITE, () => cache.getSiteWide('site-info'))).toBeNull();
    expect(runWithCacheScope(ALICE, () => cache.get('site-info'))).toBeNull();
  });

  it('deletes only within the scope, and clear removes every scope', () => {
    const cache = new SimpleCache(5);
    runWithCacheScope(ALICE, () => cache.set('k', 'a'));
    runWithCacheScope(BOB, () => cache.set('k', 'b'));
    runWithCacheScope(BOB, () => cache.delete('k'));
    expect(runWithCacheScope(ALICE, () => cache.get('k'))).toBe('a');
    runWithCacheScope(ALICE, () => cache.setSiteWide('s', 1));
    cache.clear();
    expect(runWithCacheScope(ALICE, () => cache.get('k'))).toBeNull();
    expect(runWithCacheScope(ALICE, () => cache.getSiteWide('s'))).toBeNull();
  });
});

describe('caller scopes', () => {
  function storedToken(overrides: Partial<StoredMindbodyToken> = {}): StoredMindbodyToken {
    return {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      subject: 'mindbody-login-1',
      siteId: '-99',
      clientId: 'oauth-client',
      ...overrides,
    };
  }

  it('keys a caller by the stored token site and subject', () => {
    const store = new InMemoryTokenStore();
    store.set('alice@example.com', storedToken({ siteId: '-99', subject: 'mindbody-login-a' }));

    expect(cacheScopeForCaller('alice@example.com', store)).toEqual({ siteId: '-99', principal: 'mindbody-login-a' });
  });

  it('has no scope for a caller with no stored token', () => {
    const store = new InMemoryTokenStore();
    store.set('alice@example.com', storedToken());

    expect(cacheScopeForCaller('nobody@example.com', store)).toBeUndefined();
  });

  it('shares one key between callers signed in with the same Mindbody login and separates different ones', () => {
    const store = new InMemoryTokenStore();
    store.set('alice@example.com', storedToken({ subject: 'mindbody-login-a', accessToken: 'alice-token' }));
    store.set('carol@example.com', storedToken({ subject: 'mindbody-login-a', accessToken: 'carol-token' }));
    store.set('bob@example.com', storedToken({ subject: 'mindbody-login-b', accessToken: 'bob-token' }));

    const alice = cacheScopeForCaller('alice@example.com', store);
    expect(cacheScopeForCaller('carol@example.com', store)).toEqual(alice);
    expect(cacheScopeForCaller('bob@example.com', store)).not.toEqual(alice);
  });

  it('keeps the key when the access token is refreshed', () => {
    const store = new InMemoryTokenStore();
    store.set('alice@example.com', storedToken({ subject: 'mindbody-login-a', accessToken: 'access-1' }));
    const before = cacheScopeForCaller('alice@example.com', store);

    store.set('alice@example.com', storedToken({ subject: 'mindbody-login-a', accessToken: 'access-2' }));

    expect(cacheScopeForCaller('alice@example.com', store)).toEqual(before);
  });

  it('maps callers only in per-user mode', () => {
    const store = new InMemoryTokenStore();
    store.set('alice@example.com', storedToken({ subject: 'mindbody-login-a' }));

    expect(cacheScopeForAuthSetup({ deployment: 'local', credential: 'shared' }, store)).toBeUndefined();
    const perUser = cacheScopeForAuthSetup({ deployment: 'remote', credential: 'oauth' }, store);
    expect(perUser?.('alice@example.com')).toEqual({ siteId: '-99', principal: 'mindbody-login-a' });
    expect(perUser?.('nobody@example.com')).toBeUndefined();
  });

  it('runs uncached in per-user mode without a token store', () => {
    expect(cacheScopeForAuthSetup({ deployment: 'remote', credential: 'oauth' }, undefined)?.('alice@example.com')).toBeUndefined();
  });
});

describe('bypassed cache', () => {
  it('serves nothing, stores nothing, and ignores deletes and clears', () => {
    const cache = new SimpleCache(5);
    runWithCacheScope(ALICE, () => {
      cache.set('classes', ['alice view']);
      cache.setSiteWide('site-info', 'site 100');
    });

    runWithoutCache(() => {
      expect(cache.get('classes')).toBeNull();
      expect(cache.getSiteWide('site-info')).toBeNull();
      cache.set('classes', ['bypassed write']);
      cache.setSiteWide('site-info', 'bypassed write');
      cache.delete('classes');
      cache.deleteSiteWide('site-info');
      cache.clear();
    });

    expect(runWithCacheScope(ALICE, () => cache.get('classes'))).toEqual(['alice view']);
    expect(runWithCacheScope(ALICE, () => cache.getSiteWide('site-info'))).toBe('site 100');
  });

  it('bypasses only when no scope is available', () => {
    expect(runWithCacheScopeOrBypass(undefined, () => cacheIsBypassed())).toBe(true);
    expect(runWithCacheScopeOrBypass(ALICE, () => cacheIsBypassed())).toBe(false);
  });
});

describe('reference data under two principals', () => {
  function answeringClient(names: Record<string, string>) {
    const calls: string[] = [];
    const client = {
      async get(url: string) {
        calls.push(url);
        const name = names[url];
        const listKey = url === '/staff/staff' ? 'StaffMembers' : 'Locations';
        return { PaginationResponse: { TotalResults: 1 }, [listKey]: [{ Id: 1, Name: name, FirstName: name, LastName: '' }] };
      },
      async post() {
        throw new Error('no writes');
      },
    } as unknown as IMindbodyClient;
    return { client, calls };
  }

  it('fetches staff per principal and locations once per site', async () => {
    const cache = new SimpleCache(5);
    const alice = answeringClient({ '/staff/staff': 'Seen by Alice', '/site/locations': 'Main' });
    const bob = answeringClient({ '/staff/staff': 'Seen by Bob', '/site/locations': 'Main' });

    const aliceStaff = await runWithCacheScope(ALICE, () => getStaffNames({ client: alice.client, cache }));
    const bobStaff = await runWithCacheScope(BOB, () => getStaffNames({ client: bob.client, cache }));
    expect(aliceStaff.get(1)).toContain('Alice');
    expect(bobStaff.get(1)).toContain('Bob');

    await runWithCacheScope(ALICE, () => getLocationNames({ client: alice.client, cache }));
    const bobLocations = await runWithCacheScope(BOB, () => getLocationNames({ client: bob.client, cache }));
    expect(bobLocations.get(1)).toBe('Main');
    expect(bob.calls).toEqual(['/staff/staff']);
  });
});
