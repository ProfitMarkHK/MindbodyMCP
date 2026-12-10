import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, teacherCache, SimpleCache } from '../cache/index.js';
import { fetchClientsByIds } from './clientBatch.js';

const NO_NAMES_BY_ID: ReadonlyMap<number, string> = new Map<number, string>();
const EMPTY_CLIENT_NAMES: ReadonlyMap<string, string> = new Map<string, string>();

export function staffDisplayName(staff: any): string {
  if (!staff) return '';
  const composed = [staff.FirstName, staff.LastName].filter(Boolean).join(' ').trim();
  return staff.Name || staff.DisplayName || composed || '';
}

type RefDeps = { client?: IMindbodyClient; cache?: SimpleCache };

async function cachedNameMap(
  cacheKey: string,
  cache: SimpleCache,
  cacheMinutes: number,
  siteWide: boolean,
  load: () => Promise<any[]>,
  nameOf: (row: any) => string | undefined
): Promise<ReadonlyMap<number, string>> {
  let cached = siteWide ? cache.getSiteWide<Array<[number, string]>>(cacheKey) : cache.get<Array<[number, string]>>(cacheKey);
  if (!cached) {
    cached = [];
    for (const row of await load()) {
      const id = Number(row?.Id);
      const name = nameOf(row);
      if (!Number.isInteger(id) || !name) continue;
      cached.push([id, name]);
    }
    if (siteWide) cache.setSiteWide(cacheKey, cached, cacheMinutes);
    else cache.set(cacheKey, cached, cacheMinutes);
  }
  return new Map(cached);
}

function clientNameEntries(items: any[]): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const row of items) {
    const id = row?.Id === undefined || row?.Id === null ? '' : String(row.Id);
    const name = [row?.FirstName, row?.LastName].filter(Boolean).join(' ').trim();
    if (!id || !name) continue;
    entries.push([id, name]);
  }
  return entries;
}

async function buildClientMap(
  cacheKey: string,
  clientIds: string[],
  deps: RefDeps
): Promise<ReadonlyMap<string, string>> {
  const client = deps.client ?? mindbodyClient;
  const cache = deps.cache ?? classCache;

  const cached = cache.get<Array<[string, string]>>(cacheKey);
  if (cached) return new Map(cached);

  const { items } = await fetchClientsByIds<any>(client, {}, clientIds);
  const entries = clientNameEntries(items);
  cache.set(cacheKey, entries, 5);
  return new Map(entries);
}

export async function getLocationNames(
  deps: RefDeps = {}
): Promise<ReadonlyMap<number, string>> {
  const cache = deps.cache ?? classCache;
  try {
    return await cachedNameMap('refdata:locations', cache, 60, true, async () => {
      const { items } = await fetchAllPages<any>(
        deps.client ?? mindbodyClient,
        '/site/locations',
        {},
        'Locations'
      );
      return items;
    }, (row) => row?.Name);
  } catch {
    cache.deleteSiteWide('refdata:locations');
    return NO_NAMES_BY_ID;
  }
}

export async function getSessionTypeNames(
  deps: RefDeps = {}
): Promise<ReadonlyMap<number, string>> {
  const cache = deps.cache ?? classCache;
  try {
    return await cachedNameMap('refdata:sessiontypes', cache, 60, true, async () => {
      const { items } = await fetchAllPages<any>(
        deps.client ?? mindbodyClient,
        '/site/sessiontypes',
        {},
        'SessionTypes'
      );
      return items;
    }, (row) => row?.Name);
  } catch {
    cache.deleteSiteWide('refdata:sessiontypes');
    return NO_NAMES_BY_ID;
  }
}

export async function getStaffNames(
  deps: RefDeps = {}
): Promise<ReadonlyMap<number, string>> {
  const cache = deps.cache ?? teacherCache;
  try {
    return await cachedNameMap('refdata:staff', cache, 60, false, async () => {
      const { items } = await fetchAllPages<any>(
        deps.client ?? mindbodyClient,
        '/staff/staff',
        {},
        'StaffMembers'
      );
      return items;
    }, staffDisplayName);
  } catch {
    cache.delete('refdata:staff');
    return NO_NAMES_BY_ID;
  }
}

export async function getClientNames(
  clientIds: string[],
  deps: RefDeps = {}
): Promise<ReadonlyMap<string, string>> {
  const ids = [...new Set(clientIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return EMPTY_CLIENT_NAMES;
  const client = deps.client ?? mindbodyClient;
  const cache = deps.cache ?? classCache;
  const key = `refdata:clients:${ids.slice().sort().join(',')}`;
  try {
    return await buildClientMap(key, ids, { ...deps, client, cache });
  } catch {
    cache.delete(key);
    return EMPTY_CLIENT_NAMES;
  }
}

export function nameFor(
  map: ReadonlyMap<number, string>,
  id: unknown
): string {
  if (id === undefined || id === null || id === '') return '';
  const key = typeof id === 'number' ? id : Number(id);
  const hit = map.get(key);
  return hit ?? String(id);
}

export function clientNameFor(
  map: ReadonlyMap<string, string>,
  id: unknown
): string {
  if (id === undefined || id === null || id === '') return '';
  return map.get(String(id)) ?? String(id);
}