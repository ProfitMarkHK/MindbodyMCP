import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { errorMessage } from './errors.js';
import { SITE_RESTRICT_ENV } from './siteEnv.js';

export const SITE_INFO_CACHE_KEY = 'site-info';
const SITE_INFO_TTL_MINUTES = 60;

export const SITE_TIMEZONE_ENV = 'MINDBODY_SITE_TIMEZONE';

const DAY_MS = 24 * 60 * 60 * 1000;
const UTC_DAY_OFFSETS_EARLIEST_FIRST = [-1, 0, 1];

function assertSiteNotRestricted(
  siteId: string | number | undefined,
  wanted: string | undefined,
  configured: string | undefined
): void {
  if (siteId === undefined || configured === undefined) return;
  if (process.env[SITE_RESTRICT_ENV] !== 'true') return;
  if (wanted === configured) return;
  throw new SiteSelectionError(
    `this server is pinned to site ${configured}; refusing explicit siteId ${wanted} ` +
      `(${SITE_RESTRICT_ENV} is set)`,
    []
  );
}

export async function fetchSiteInfo(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache,
  siteId?: string | number
): Promise<{ Sites: any[] }> {
  const wanted = siteId !== undefined ? String(siteId) : configuredSiteId();
  assertSiteNotRestricted(siteId, wanted, configuredSiteId());
  const cacheKey = wanted === undefined ? SITE_INFO_CACHE_KEY : `${SITE_INFO_CACHE_KEY}:${wanted}`;
  let cached = cache.getSiteWide<{ Sites: any[] }>(cacheKey);
  if (!cached) {
    const params = wanted === undefined ? {} : { SiteIds: [wanted] };
    const { items: sites } = await fetchAllPages<any>(client, '/site/sites', params, 'Sites');
    cached = { Sites: sites };
    cache.setSiteWide(cacheKey, cached, SITE_INFO_TTL_MINUTES);
  }
  return cached;
}

export const SITE_ID_ENV = 'MINDBODY_SITE_ID';

export { SITE_RESTRICT_ENV };

export function configuredSiteId(): string | undefined {
  const value = process.env[SITE_ID_ENV]?.trim();
  return value ? value : undefined;
}

export interface SiteSummary {
  id: number;
  name: string;
}

export class SiteSelectionError extends Error {
  readonly availableSites: SiteSummary[];
  constructor(message: string, availableSites: SiteSummary[]) {
    super(message);
    this.name = 'SiteSelectionError';
    this.availableSites = availableSites;
  }
}

function summarise(sites: any[]): SiteSummary[] {
  return sites.map((s) => ({ id: Number(s?.Id), name: String(s?.Name ?? '') }));
}

export function selectSite(sites: unknown, requestedSiteId?: string | number): any {
  const list = Array.isArray(sites) ? sites : [];
  const available = summarise(list);
  if (list.length === 0) {
    throw new SiteSelectionError('GET /site/sites returned no site for this API key', available);
  }

  const wanted = requestedSiteId !== undefined ? String(requestedSiteId) : configuredSiteId();
  if (wanted !== undefined) {
    const matches = list.filter((s) => String(s?.Id) === wanted);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new SiteSelectionError(
        `GET /site/sites returned site ${wanted} ${matches.length} times; refusing ambiguous data`,
        available
      );
    }
    throw new SiteSelectionError(
      `site ${wanted} is not among the ${list.length} site(s) this API key can reach ` +
        `(${available.map((s) => s.id).join(', ')}); check ${SITE_ID_ENV} or pass siteId`,
      available
    );
  }

  if (list.length === 1) return list[0];
  throw new SiteSelectionError(
    `this API key reaches ${list.length} sites (${available.map((s) => s.id).join(', ')}) and no site ` +
      `was specified; set ${SITE_ID_ENV} or pass siteId explicitly`,
    available
  );
}

export async function getSelectedSite(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache,
  siteId?: string | number
): Promise<any> {
  const info = await fetchSiteInfo(client, cache, siteId);
  return selectSite(info.Sites, siteId);
}

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions();
    return true;
  } catch {
    return false;
  }
}

export function assertTimeZone(timeZone: unknown): asserts timeZone is string {
  if (!isValidTimeZone(timeZone)) {
    throw new RangeError(`Invalid IANA time zone: ${JSON.stringify(timeZone)}`);
  }
}

async function zoneFromApi(
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<{ zone?: string; problem?: string; unreachable?: boolean }> {
  try {
    const site = await getSelectedSite(client, cache);
    const zone = site?.TimeZone;
    if (isValidTimeZone(zone)) return { zone };
    return { problem: `site record has no usable TimeZone (got ${JSON.stringify(zone)})` };
  } catch (error: unknown) {
    return { problem: `site lookup failed: ${errorMessage(error, 'unknown error')}`, unreachable: true };
  }
}

async function resolveSiteTimeZone(
  client: IMindbodyClient,
  cache: SimpleCache,
  { refuseDisagreeingOverride }: { refuseDisagreeingOverride: boolean }
): Promise<string> {
  const { zone, problem, unreachable } = await zoneFromApi(client, cache);
  const override = process.env[SITE_TIMEZONE_ENV];
  const hasOverride = override !== undefined && override !== '';

  if (zone) {
    if (refuseDisagreeingOverride && hasOverride && override.toLowerCase() !== zone.toLowerCase()) {
      throw new Error(
        `Refusing to proceed: ${SITE_TIMEZONE_ENV}=${JSON.stringify(override)} disagrees with the site record's TimeZone ${JSON.stringify(zone)}; fix or unset ${SITE_TIMEZONE_ENV}`
      );
    }
    return zone;
  }
  if (unreachable) throw new Error(`Cannot determine the site timezone: ${problem}`);

  if (hasOverride) {
    if (isValidTimeZone(override)) return override;
    throw new Error(
      `Cannot determine the site timezone: ${problem}, and ${SITE_TIMEZONE_ENV}=${JSON.stringify(override)} is not a valid IANA zone`
    );
  }
  throw new Error(`Cannot determine the site timezone: ${problem}, and ${SITE_TIMEZONE_ENV} is not set`);
}

export async function getSiteTimeZone(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<string> {
  return resolveSiteTimeZone(client, cache, { refuseDisagreeingOverride: true });
}

let warnedUtcFallback = false;

export function resetSiteTimeWarningForTests(): void {
  warnedUtcFallback = false;
}

export async function resolveReadTimeZone(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<string> {
  try {
    return await resolveSiteTimeZone(client, cache, { refuseDisagreeingOverride: false });
  } catch (error: unknown) {
    if (!warnedUtcFallback) {
      warnedUtcFallback = true;
      console.error(`[siteTime] ${errorMessage(error)}; using UTC for default date ranges.`);
    }
    return 'UTC';
  }
}

function saleStampToSiteLocal(stamp: string, timeZone: string): string {
  if (!stamp.endsWith('Z')) return stamp;
  const ms = siteLocalToEpochMs(stamp, timeZone);
  if (Number.isNaN(ms)) return stamp;
  const date = stamp.slice(0, 10);
  const localOnSaleDate = UTC_DAY_OFFSETS_EARLIEST_FIRST
    .map((days) => epochMsToSiteLocal(ms + days * DAY_MS, timeZone))
    .find((local) => local.startsWith(date));
  const timeMissingFromShortDstDay = `${date}${epochMsToSiteLocal(ms, timeZone).slice(10)}`;
  return localOnSaleDate ?? timeMissingFromShortDstDay;
}

export async function saleStampConverter(
  stamps: ReadonlyArray<string | undefined>,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<(stamp: string | undefined) => string | undefined> {
  if (!stamps.some((s) => s?.endsWith('Z'))) return (stamp) => stamp ?? undefined;
  const timeZone = await resolveSiteTimeZone(client, cache, { refuseDisagreeingOverride: false });
  return (stamp) => (stamp == null ? undefined : saleStampToSiteLocal(stamp, timeZone));
}

export async function defaultDateRange(
  days: number,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache,
  now: Date = new Date()
): Promise<{ start: string; end: string }> {
  const timeZone = await resolveReadTimeZone(client, cache);
  const today = siteDateString(now, timeZone);
  const other = siteDateStringPlusDays(now, timeZone, days);
  return days >= 0 ? { start: today, end: other } : { start: other, end: today };
}

export async function withDefaultDates(
  startDate: string | undefined,
  endDate: string | undefined,
  days: number,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{ start: string; end: string }> {
  if (startDate && endDate) return { start: startDate, end: endDate };
  const defaults = await defaultDateRange(days, client, cache);
  return { start: startDate || defaults.start, end: endDate || defaults.end };
}

interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    assertTimeZone(timeZone);
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function wallTimeAt(ms: number, timeZone: string): WallTime {
  const fields: Record<string, number> = {};
  for (const part of formatterFor(timeZone).formatToParts(ms)) {
    if (part.type !== 'literal') fields[part.type] = Number(part.value);
  }
  return {
    year: fields.year,
    month: fields.month,
    day: fields.day,
    hour: midnightAsZero(fields.hour),
    minute: fields.minute,
    second: fields.second,
  };
}

function midnightAsZero(hour: number): number {
  return hour === 24 ? 0 : hour;
}

function wallAsUtcMs(wall: WallTime): number {
  const ms = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return wall.year < 100 ? undoDateUtcTwoDigitYearMapping(ms, wall.year) : ms;
}

function undoDateUtcTwoDigitYearMapping(ms: number, year: number): number {
  return new Date(ms).setUTCFullYear(year);
}

function offsetAt(ms: number, timeZone: string): number {
  const wholeSecond = Math.floor(ms / 1000) * 1000;
  return wallAsUtcMs(wallTimeAt(wholeSecond, timeZone)) - wholeSecond;
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0');
}

export function epochMsToSiteLocal(ms: number, timeZone: string): string {
  assertTimeZone(timeZone);
  if (!Number.isFinite(ms)) throw new RangeError(`Invalid epoch milliseconds: ${ms}`);
  const w = wallTimeAt(ms, timeZone);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}:${pad(w.second)}`;
}

export function siteDateString(now: Date, timeZone: string): string {
  return epochMsToSiteLocal(now.getTime(), timeZone).slice(0, 10);
}

export function siteDateStringPlusDays(now: Date, timeZone: string, days: number): string {
  if (!Number.isInteger(days)) throw new RangeError(`days must be an integer (got ${days})`);
  const [year, month, day] = siteDateString(now, timeZone).split('-').map(Number);
  const shifted = new Date(wallAsUtcMs({ year, month, day, hour: 0, minute: 0, second: 0 }) + days * DAY_MS);
  return `${pad(shifted.getUTCFullYear(), 4)}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

const LOCAL_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/i;

interface ParsedLocal {
  wall: WallTime;
  fractionMs: number;
  explicitOffsetMs?: number;
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function daysInMonth(year: number, month: number): number {
  return month === 2 && isLeap(year) ? 29 : DAYS_IN_MONTH[month - 1];
}

function isLeap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function parseOffset(token: string | undefined): number | undefined {
  if (token === undefined) return undefined;
  if (token.toUpperCase() === 'Z') return 0;
  const digits = token.slice(1).replace(':', '');
  const hours = Number(digits.slice(0, 2));
  const minutes = Number(digits.slice(2, 4));
  if (hours > 23 || minutes > 59) return Number.NaN;
  return (token[0] === '-' ? -1 : 1) * (hours * 60 + minutes) * 60 * 1000;
}

function wallFromMatch(y: string, mo: string, d: string, h: string, mi: string, s: string | undefined): WallTime {
  return {
    year: Number(y), month: Number(mo), day: Number(d),
    hour: Number(h), minute: Number(mi), second: s === undefined ? 0 : Number(s),
  };
}

function dateInRange(wall: WallTime): boolean {
  return (
    wall.month >= 1 && wall.month <= 12 &&
    wall.day >= 1 && wall.day <= daysInMonth(wall.year, wall.month)
  );
}

function timeInRange(wall: WallTime): boolean {
  return wall.hour <= 23 && wall.minute <= 59 && wall.second <= 59;
}

function fractionMsOf(frac: string | undefined): number {
  return frac === undefined ? 0 : Math.floor(Number(`0.${frac}`) * 1000);
}

function parseLocal(input: string): ParsedLocal | null {
  const match = LOCAL_DATE_TIME.exec(input.trim());
  if (!match) return null;
  const [, y, mo, d, h, mi, s, frac, offset] = match;
  const wall = wallFromMatch(y, mo, d, h, mi, s);
  const explicitOffsetMs = parseOffset(offset);
  if (!dateInRange(wall) || !timeInRange(wall) || Number.isNaN(explicitOffsetMs)) return null;
  return { wall, fractionMs: fractionMsOf(frac), explicitOffsetMs };
}

function resolveWallTime(naiveMs: number, timeZone: string): number {
  const before = offsetAt(naiveMs - DAY_MS, timeZone);
  const after = offsetAt(naiveMs + DAY_MS, timeZone);
  const instantsShowingThisWallTime = [before, after]
    .map((offset) => naiveMs - offset)
    .filter((candidate) => naiveMs - offsetAt(candidate, timeZone) === candidate);
  if (instantsShowingThisWallTime.length > 0) return Math.min(...instantsShowingThisWallTime);
  const gapShiftedForwardByPreTransitionOffset = naiveMs - before;
  return gapShiftedForwardByPreTransitionOffset;
}

export function siteLocalToEpochMs(localDateTime: string, timeZone: string): number {
  assertTimeZone(timeZone);
  if (typeof localDateTime !== 'string') return Number.NaN;
  const parsed = parseLocal(localDateTime);
  if (!parsed) return Number.NaN;
  const naiveMs = wallAsUtcMs(parsed.wall);
  const instant =
    parsed.explicitOffsetMs !== undefined
      ? naiveMs - parsed.explicitOffsetMs
      : resolveWallTime(naiveMs, timeZone);
  return instant + parsed.fractionMs;
}
