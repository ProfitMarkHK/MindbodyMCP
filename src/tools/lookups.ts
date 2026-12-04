import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { errorMessage } from '../utils/errors.js';

const CATALOGUE_TTL_MINUTES = 60;

interface CatalogueRow {
  Id?: unknown;
  Name?: unknown;
  DisplayName?: unknown;
  FirstName?: unknown;
  LastName?: unknown;
}

function idFromNumberOrNumericString(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function firstNonEmptyString(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return undefined;
}

const warned = new Set<string>();

function warnOnce(key: string, error: unknown): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.error(
    `[lookups] GET ${key} failed (${errorMessage(error, 'unknown error')}); ` +
      'names for that catalogue will be omitted from tool output.'
  );
}

async function buildIndex<T>(
  cache: SimpleCache,
  cacheKey: string,
  rows: T[] | undefined,
  pick: (row: T) => { id: number | undefined; name: string | undefined },
  warnKey: string,
  fetchIt: () => Promise<T[]>,
  siteWide: boolean
): Promise<Map<number, string>> {
  let cached = siteWide ? cache.getSiteWide<Map<number, string>>(cacheKey) : cache.get<Map<number, string>>(cacheKey);
  if (cached) return cached;

  const index = new Map<number, string>();
  let source = rows;
  if (source === undefined) {
    try {
      source = await fetchIt();
    } catch (error) {
      warnOnce(warnKey, error);
      return index;
    }
  }
  for (const row of source) {
    const { id, name } = pick(row);
    if (id !== undefined && name !== undefined) index.set(id, name);
  }

  if (siteWide) cache.setSiteWide(cacheKey, index, CATALOGUE_TTL_MINUTES);
  else cache.set(cacheKey, index, CATALOGUE_TTL_MINUTES);
  return index;
}

export async function sessionTypeNames(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<Map<number, string>> {
  return buildIndex<CatalogueRow>(
    cache,
    'session-type-names',
    undefined,
    (row) => ({ id: idFromNumberOrNumericString(row?.Id), name: firstNonEmptyString(row?.Name) }),
    '/site/sessiontypes',
    async () => {
      const { items } = await fetchAllPages<CatalogueRow>(client, '/site/sessiontypes', {}, 'SessionTypes');
      return items;
    },
    true
  );
}

export async function locationNames(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<Map<number, string>> {
  return buildIndex<CatalogueRow>(
    cache,
    'location-names',
    undefined,
    (row) => ({ id: idFromNumberOrNumericString(row?.Id), name: firstNonEmptyString(row?.Name) }),
    '/site/locations',
    async () => {
      const { items } = await fetchAllPages<CatalogueRow>(client, '/site/locations', {}, 'Locations');
      return items;
    },
    true
  );
}

export async function staffNames(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<Map<number, string>> {
  return buildIndex<CatalogueRow>(
    cache,
    'staff-names',
    undefined,
    (row) => ({
      id: idFromNumberOrNumericString(row?.Id),
      name: firstNonEmptyString(
        row?.Name,
        row?.DisplayName,
        [row?.FirstName, row?.LastName].filter(Boolean).join(' ')
      ),
    }),
    '/staff/staff',
    async () => {
      const { items } = await fetchAllPages<CatalogueRow>(client, '/staff/staff', {}, 'StaffMembers');
      return items;
    },
    false
  );
}