import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { AxiosRequestConfig } from 'axios';
import type { IMindbodyClient } from '../src/api/client.js';
import { SimpleCache } from '../src/cache/index.js';
import {
  addClientToClassTool,
  getClassDescriptionsTool,
  getClassesTool,
  removeClientFromClassTool,
} from '../src/tools/classManagement.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const MINUTE = 60 * 1000;
const START = '2026-01-05';
const FUTURE_CLASS_ID = 501;
const CLIENT_WITH_ONE_BOOKED_VISIT = 'c1';
const END = '2026-01-11';

const restoreRealClock = () => setSystemTime();

const classRow = {
  Id: FUTURE_CLASS_ID,
  ClassDescription: { Name: 'Vinyasa Flow', Description: '' },
  Staff: { Name: 'Jane Doe' },
  StartDateTime: '2026-01-05T09:00:00',
  EndDateTime: '2026-01-05T10:00:00',
  Location: { Id: 1, Name: 'Main Studio' },
  MaxCapacity: 20,
  TotalBooked: 5,
  IsWaitlistAvailable: false,
  IsCanceled: false,
  Substitute: false,
};

class CountingClientWhoseCancelGuardsPass implements IMindbodyClient {
  readonly gets: Array<{ url: string; params: Record<string, unknown> }> = [];
  readonly posts: string[] = [];
  failPosts = false;

  async request<T>(): Promise<T> {
    throw new Error('request() is not used by these tools');
  }

  async get<T>(url: string, config?: AxiosRequestConfig): Promise<T> {
    this.gets.push({ url, params: { ...config?.params } });
    if (url === '/site/sites') return { Sites: [{ Id: -99, TimeZone: 'America/Los_Angeles' }], PaginationResponse: { TotalResults: 1 } } as T;
    if (url === '/client/clientschedule') {
      return { Visits: [{ Id: 9001, ClassId: FUTURE_CLASS_ID, ClientId: CLIENT_WITH_ONE_BOOKED_VISIT, SignedIn: false, LateCancelled: false }], PaginationResponse: { TotalResults: 1 } } as T;
    }
    const listKey = url === '/class/classdescriptions' ? 'ClassDescriptions' : 'Classes';
    const row = listKey === 'Classes' ? classRow : { Id: 10, Name: 'Hot Yoga' };
    return { [listKey]: [row], PaginationResponse: { TotalResults: 1 } } as T;
  }

  async post<T>(url: string): Promise<T> {
    this.posts.push(url);
    if (this.failPosts) throw new Error('upstream refused');
    return { Visit: { Id: 9001, ClassId: FUTURE_CLASS_ID, ClientId: CLIENT_WITH_ONE_BOOKED_VISIT } } as T;
  }

  getsTo(url: string): number {
    return this.gets.filter((g) => g.url === url).length;
  }
}

const classesGets = (client: CountingClientWhoseCancelGuardsPass) => client.getsTo('/class/classes');

const readClasses = (
  client: CountingClientWhoseCancelGuardsPass,
  cache: SimpleCache,
  filters: { locationIds?: number[]; staffIds?: number[]; classDescriptionIds?: number[] } = {}
) =>
  getClassesTool(START, END, filters.locationIds, filters.classDescriptionIds, filters.staffIds, client, cache);

describe('cache integration (issue #2): getClassesTool, always with explicit dates so no site-zone lookup is made', () => {
  let client: CountingClientWhoseCancelGuardsPass;
  let cache: SimpleCache;

  beforeEach(() => {
    setSystemTime(T0);
    client = new CountingClientWhoseCancelGuardsPass();
    cache = new SimpleCache(5);
  });

  afterEach(() => {
    restoreRealClock();
  });

  test('identical arguments twice: one client.get, same result', async () => {
    const first = await readClasses(client, cache, { locationIds: [1], staffIds: [7] });
    const second = await readClasses(client, cache, { locationIds: [1], staffIds: [7] });

    expect(classesGets(client)).toBe(1);
    expect(client.gets).toHaveLength(1);
    expect(second).toEqual(first);
  });

  test('each unique filter combination gets its own client.get, and each is then cached', async () => {
    const combos = [
      {},
      { locationIds: [1] },
      { locationIds: [2] },
      { locationIds: [1, 2] },
      { staffIds: [7] },
      { staffIds: [8] },
      { locationIds: [1], staffIds: [7] },
      { classDescriptionIds: [10] },
    ];

    for (const combo of combos) await readClasses(client, cache, combo);
    expect(classesGets(client)).toBe(combos.length);

    const sent = client.gets.map((g) => [g.params.LocationIds, g.params.StaffIds, g.params.ClassDescriptionIds]);
    expect(sent, 'the filters reached the API: each request carried its own combination').toEqual(combos.map((c) => [c.locationIds, c.staffIds, c.classDescriptionIds]));

    for (const combo of combos) await readClasses(client, cache, combo);
    expect(classesGets(client), 'a second pass over the same combinations is served entirely from cache').toBe(combos.length);
  });

  test('different date ranges are separate cache entries', async () => {
    await getClassesTool(START, END, undefined, undefined, undefined, client, cache);
    await getClassesTool(START, '2026-01-12', undefined, undefined, undefined, client, cache);
    expect(classesGets(client)).toBe(2);
  });

  test('addClientToClass invalidates the class read: next getClasses calls the API', async () => {
    await readClasses(client, cache, { locationIds: [1] });
    expect(classesGets(client)).toBe(1);

    const booked = await addClientToClassTool(CLIENT_WITH_ONE_BOOKED_VISIT, FUTURE_CLASS_ID, false, false, undefined, client, cache);
    expect(booked.success).toBe(true);
    expect(client.posts).toEqual(['/class/addclienttoclass']);

    await readClasses(client, cache, { locationIds: [1] });
    expect(classesGets(client)).toBe(2);
  });

  test('addClientToClass dry run leaves the cached class read in place', async () => {
    await readClasses(client, cache, { locationIds: [1] });
    expect(classesGets(client)).toBe(1);

    const dryRun = await addClientToClassTool(CLIENT_WITH_ONE_BOOKED_VISIT, FUTURE_CLASS_ID, false, false, true, client, cache);
    expect(dryRun).toMatchObject({ success: true, dryRun: true });
    expect('visitId' in dryRun).toBe(false);
    expect(client.posts).toEqual(['/class/addclienttoclass']);

    await readClasses(client, cache, { locationIds: [1] });
    expect(classesGets(client), 'nothing was saved, so the cache still stands').toBe(1);
  });

  test('removeClientFromClass invalidates the class read: next getClasses calls the API', async () => {
    await readClasses(client, cache, { locationIds: [1] });
    expect(classesGets(client)).toBe(1);

    const cancelled = await removeClientFromClassTool(CLIENT_WITH_ONE_BOOKED_VISIT, FUTURE_CLASS_ID, false, client, cache);
    expect(cancelled.success).toBe(true);
    expect(client.posts).toEqual(['/class/removeclientfromclass']);

    const readsIncludingTheCancelGuardsClassLookup = classesGets(client);
    await readClasses(client, cache, { locationIds: [1] });
    expect(classesGets(client)).toBe(readsIncludingTheCancelGuardsClassLookup + 1);
  });

  test('a write invalidates every cached filter combination, not just one', async () => {
    await readClasses(client, cache, { locationIds: [1] });
    await readClasses(client, cache, { staffIds: [7] });
    expect(classesGets(client)).toBe(2);

    await addClientToClassTool(CLIENT_WITH_ONE_BOOKED_VISIT, FUTURE_CLASS_ID, false, false, undefined, client, cache);

    await readClasses(client, cache, { locationIds: [1] });
    await readClasses(client, cache, { staffIds: [7] });
    expect(classesGets(client)).toBe(4);
  });

  test('a failed write leaves the cache in place', async () => {
    await readClasses(client, cache);
    client.failPosts = true;

    const booked = await addClientToClassTool(CLIENT_WITH_ONE_BOOKED_VISIT, FUTURE_CLASS_ID, false, false, undefined, client, cache);
    const cancelled = await removeClientFromClassTool(CLIENT_WITH_ONE_BOOKED_VISIT, FUTURE_CLASS_ID, false, client, cache);
    expect(booked.success).toBe(false);
    expect(cancelled.success).toBe(false);
    expect(client.posts).toEqual(['/class/addclienttoclass', '/class/removeclientfromclass']);

    const readsIncludingTheCancelGuardsClassLookup = classesGets(client);
    await readClasses(client, cache);
    expect(classesGets(client), 'the getClasses read is still a cache hit').toBe(readsIncludingTheCancelGuardsClassLookup);
  });

  test('a hit at exactly 5 minutes (expiresAt is not yet < now); a fresh client.get once expired; the refetch re-populates with a fresh TTL', async () => {
    await readClasses(client, cache);

    setSystemTime(new Date(T0.getTime() + 5 * MINUTE));
    await readClasses(client, cache);
    expect(classesGets(client)).toBe(1);

    setSystemTime(new Date(T0.getTime() + 5 * MINUTE + 1));
    await readClasses(client, cache);
    expect(classesGets(client)).toBe(2);

    await readClasses(client, cache);
    expect(classesGets(client)).toBe(2);
  });
});

describe('cache integration: getClassDescriptionsTool (60-minute TTL override)', () => {
  afterEach(() => {
    setSystemTime();
  });

  test('outlives the 5-minute cache default and expires after 60 minutes', async () => {
    setSystemTime(T0);
    const client = new CountingClientWhoseCancelGuardsPass();
    const cache = new SimpleCache(5);
    const descriptionGets = () => client.getsTo('/class/classdescriptions');

    await getClassDescriptionsTool(client, cache);
    await getClassDescriptionsTool(client, cache);
    expect(descriptionGets()).toBe(1);

    setSystemTime(new Date(T0.getTime() + 30 * MINUTE));
    await getClassDescriptionsTool(client, cache);
    expect(descriptionGets()).toBe(1);

    setSystemTime(new Date(T0.getTime() + 60 * MINUTE + 1));
    await getClassDescriptionsTool(client, cache);
    expect(descriptionGets()).toBe(2);
  });
});
