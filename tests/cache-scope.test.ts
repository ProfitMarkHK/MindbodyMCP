import { afterEach, describe, expect, it } from 'bun:test';
import { SimpleCache, currentCacheScope, runWithCacheScope, SOURCE_USER_PRINCIPAL } from '../src/cache/index.js';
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
