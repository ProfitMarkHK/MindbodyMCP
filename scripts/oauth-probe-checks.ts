import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PAGED_GET_PATHS, SINGLE_GET_PATHS } from '../src/api/specPaths.ts';

export const KEY_ONLY_PAGE_LIMIT = 5;

const PAGED: ReadonlySet<string> = new Set(PAGED_GET_PATHS);
const GET_PATHS: readonly string[] = [...PAGED_GET_PATHS, ...SINGLE_GET_PATHS];

export function serverGetPaths(sources: string[]): string[] {
  const literals = new Set(sources.flatMap((text) => [...text.matchAll(/(['"`])(\/[\w/{}$.-]+)\1/g)].map((m) => m[2].toLowerCase())));
  return GET_PATHS.filter((path) => literals.has(path)).sort();
}

export function readServerSources(srcDir: string): string[] {
  return readdirSync(srcDir, { recursive: true, encoding: 'utf-8' })
    .filter((file) => /\.tsx?$/.test(file) && !file.endsWith('specPaths.ts'))
    .map((file) => readFileSync(join(srcDir, file), 'utf-8'));
}

export type IdKey = 'locationId' | 'appointmentSessionTypeId' | 'classId' | 'clientId';

export interface HarvestedId {
  value: string;
  source: string;
}

export interface PlanContext {
  ids: Partial<Record<IdKey, HarvestedId>>;
  today: string;
  siteId: string;
}

export type PlannedParams = { params: Record<string, string> } | { skip: string };

export interface PathPlan {
  path: string;
  params: (ctx: PlanContext) => PlannedParams;
  harvest?: (body: Record<string, unknown>) => Partial<Record<IdKey, string>>;
}

export function shiftDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const rowsOf = (body: Record<string, unknown>, key: string): Record<string, unknown>[] =>
  Array.isArray(body[key]) ? (body[key] as unknown[]).filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object') : [];

const idValue = (value: unknown): string | undefined =>
  (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value.trim() !== '') ? String(value) : undefined;

function firstId(body: Record<string, unknown>, listKey: string, field: string, keep: (row: Record<string, unknown>) => boolean = () => true): string | undefined {
  for (const row of rowsOf(body, listKey)) {
    const value = idValue(row[field]);
    if (value !== undefined && keep(row)) return value;
  }
  return undefined;
}

const fixed = (params: Record<string, string> = {}) => () => ({ params });

function needs(key: IdKey, build: (id: string, ctx: PlanContext) => Record<string, string>): (ctx: PlanContext) => PlannedParams {
  return (ctx) => {
    const id = ctx.ids[key];
    return id ? { params: build(id.value, ctx) } : { skip: `no ${key} from an earlier response in this run` };
  };
}

const harvestOne = (key: IdKey, listKey: string, field: string, keep?: (row: Record<string, unknown>) => boolean) =>
  (body: Record<string, unknown>): Partial<Record<IdKey, string>> => {
    const value = firstId(body, listKey, field, keep);
    return value === undefined ? {} : { [key]: value };
  };

export const KEY_ONLY_PLANS: readonly PathPlan[] = [
  { path: '/site/sites', params: (ctx) => ({ params: { SiteIds: ctx.siteId } }) },
  { path: '/site/locations', params: fixed(), harvest: harvestOne('locationId', 'Locations', 'Id') },
  { path: '/site/programs', params: fixed() },
  {
    path: '/site/sessiontypes',
    params: fixed(),
    harvest: harvestOne('appointmentSessionTypeId', 'SessionTypes', 'Id', (row) => row.Type === 'Appointment'),
  },
  { path: '/site/resources', params: fixed() },
  { path: '/site/activationcode', params: fixed() },
  { path: '/staff/staff', params: fixed() },
  { path: '/class/classdescriptions', params: fixed() },
  {
    path: '/class/classes',
    params: (ctx) => ({ params: { StartDateTime: `${ctx.today}T00:00:00`, EndDateTime: `${shiftDays(ctx.today, 7)}T23:59:59` } }),
    harvest: harvestOne('classId', 'Classes', 'Id'),
  },
  { path: '/class/classschedules', params: fixed() },
  { path: '/class/classvisits', params: needs('classId', (id) => ({ ClassID: id })) },
  { path: '/class/waitlistentries', params: needs('classId', (id) => ({ ClassIds: id })) },
  { path: '/enrollment/enrollments', params: (ctx) => ({ params: { StartDate: ctx.today, EndDate: shiftDays(ctx.today, 365) } }) },
  {
    path: '/appointment/staffappointments',
    params: (ctx) => ({ params: { StartDate: shiftDays(ctx.today, -30), EndDate: shiftDays(ctx.today, 30) } }),
    harvest: (body) => ({ ...harvestOne('clientId', 'Appointments', 'ClientId')(body), ...harvestOne('appointmentSessionTypeId', 'Appointments', 'SessionTypeId')(body) }),
  },
  { path: '/appointment/scheduleitems', params: (ctx) => ({ params: { StartDate: ctx.today, EndDate: shiftDays(ctx.today, 7) } }) },
  { path: '/appointment/activesessiontimes', params: fixed({ ScheduleType: 'All' }) },
  {
    path: '/appointment/bookableitems',
    params: needs('appointmentSessionTypeId', (id, ctx) => ({ SessionTypeIds: id, StartDate: ctx.today, EndDate: shiftDays(ctx.today, 7) })),
  },
  {
    path: '/sale/sales',
    params: (ctx) => ({ params: { StartSaleDateTime: `${shiftDays(ctx.today, -30)}T00:00:00`, EndSaleDateTime: `${ctx.today}T23:59:59` } }),
    harvest: harvestOne('clientId', 'Sales', 'ClientId'),
  },
  { path: '/sale/services', params: fixed() },
  { path: '/sale/packages', params: fixed() },
  { path: '/sale/products', params: fixed() },
  { path: '/sale/contracts', params: needs('locationId', (id) => ({ LocationId: id })) },
  { path: '/sale/custompaymentmethods', params: fixed() },
  { path: '/client/clients', params: fixed(), harvest: harvestOne('clientId', 'Clients', 'Id') },
  { path: '/client/clientcompleteinfo', params: needs('clientId', (id) => ({ ClientId: id })) },
  { path: '/client/activeclientmemberships', params: needs('clientId', (id) => ({ ClientId: id })) },
  { path: '/client/clientaccountbalances', params: needs('clientId', (id) => ({ ClientIds: id })) },
  { path: '/client/clientcontracts', params: needs('clientId', (id) => ({ ClientId: id })) },
  { path: '/client/clientformulanotes', params: needs('clientId', (id) => ({ ClientId: id })) },
  {
    path: '/client/contactlogs',
    params: needs('clientId', (id) => ({ ClientId: id, StartDate: '2000-01-01', EndDate: '2100-12-31' })),
  },
  {
    path: '/client/clientpurchases',
    params: needs('clientId', (id, ctx) => ({ ClientId: id, StartDate: shiftDays(ctx.today, -365), EndDate: ctx.today })),
  },
  {
    path: '/client/clientschedule',
    params: needs('clientId', (id, ctx) => ({ ClientId: id, StartDate: shiftDays(ctx.today, -30), EndDate: shiftDays(ctx.today, 30) })),
  },
  {
    path: '/client/clientvisits',
    params: needs('clientId', (id, ctx) => ({ ClientId: id, StartDate: shiftDays(ctx.today, -365), EndDate: ctx.today })),
  },
];

export interface OrderedPath {
  path: string;
  plan?: PathPlan;
}

export function orderPaths(paths: string[], plans: readonly PathPlan[] = KEY_ONLY_PLANS): OrderedPath[] {
  const wanted = new Set(paths);
  const planned = plans.filter((plan) => wanted.has(plan.path)).map((plan) => ({ path: plan.path, plan }));
  const unplanned = paths.filter((path) => !plans.some((plan) => plan.path === path)).map((path) => ({ path }));
  return [...planned, ...unplanned];
}

export function requestQuery(path: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params);
  if (PAGED.has(path)) {
    query.set('Limit', String(KEY_ONLY_PAGE_LIMIT));
    query.set('Offset', '0');
  }
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

export function harvestIds(plan: PathPlan, ctx: PlanContext, bodies: (Record<string, unknown> | undefined)[]): void {
  if (!plan.harvest) return;
  for (const body of bodies) {
    if (!body) continue;
    for (const [key, value] of Object.entries(plan.harvest(body)) as [IdKey, string][]) {
      if (!ctx.ids[key]) ctx.ids[key] = { value, source: plan.path };
    }
  }
}

export interface ResponseShape {
  status: number;
  errorCode?: string;
  totalResults?: number;
  arrays: Record<string, number>;
  filledKeys: number;
  bodyHash: string;
}

const isFilled = (value: unknown) =>
  value !== null &&
  value !== undefined &&
  value !== '' &&
  !(Array.isArray(value) && value.length === 0) &&
  !(typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === 0);

export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function responseShape(status: number, text: string): ResponseShape {
  const bodyHash = createHash('sha256').update(text).digest('hex');
  const body = parseJsonObject(text);
  const shape: ResponseShape = { status, arrays: {}, filledKeys: 0, bodyHash };
  if (!body) return shape;
  const error = body.Error as Record<string, unknown> | undefined;
  if (error && typeof error === 'object' && error.Code !== undefined) shape.errorCode = String(error.Code);
  const pagination = body.PaginationResponse as Record<string, unknown> | undefined;
  if (pagination && typeof pagination.TotalResults === 'number') shape.totalResults = pagination.TotalResults;
  for (const [key, value] of Object.entries(body)) {
    if (key === 'PaginationResponse' || key === 'Error') continue;
    if (isFilled(value)) shape.filledKeys++;
    if (Array.isArray(value)) shape.arrays[key] = value.length;
    else if (value && typeof value === 'object') {
      for (const [inner, innerValue] of Object.entries(value as Record<string, unknown>)) {
        if (Array.isArray(innerValue)) shape.arrays[`${key}.${inner}`] = innerValue.length;
      }
    }
  }
  return shape;
}

export function formatShape(shape: ResponseShape): string {
  const parts = [`HTTP ${shape.status}`];
  if (shape.errorCode) parts.push(`error ${shape.errorCode}`);
  parts.push(`TotalResults ${shape.totalResults ?? '-'}`);
  const arrays = Object.entries(shape.arrays).map(([key, count]) => `${key}[${count}]`);
  parts.push(arrays.length ? arrays.join(' ') : 'no lists');
  parts.push(`filled keys ${shape.filledKeys}`);
  return parts.join(', ');
}

export interface ShapeComparison {
  countsMatch: boolean;
  sameBody: boolean;
}

export function compareShapes(keyOnly: ResponseShape, token: ResponseShape): ShapeComparison {
  const { bodyHash: keyHash, ...keyCounts } = keyOnly;
  const { bodyHash: tokenHash, ...tokenCounts } = token;
  return { countsMatch: JSON.stringify(keyCounts) === JSON.stringify(tokenCounts), sameBody: keyHash === tokenHash };
}

export const yesNo = (value: boolean) => (value ? 'yes' : 'no');

export function formatComparisonRow(path: string, keyOnly: ResponseShape, token: ResponseShape | { unmeasured: string }): string {
  if ('unmeasured' in token) return `${path} | key only: ${formatShape(keyOnly)} | token: unmeasured (${token.unmeasured})`;
  const cmp = compareShapes(keyOnly, token);
  return `${path} | key only: ${formatShape(keyOnly)} | token: ${formatShape(token)} | counts match: ${yesNo(cmp.countsMatch)}, same body: ${yesNo(cmp.sameBody)}`;
}

export interface LoginClaim {
  site: string;
  staffId: string;
  loginName: string;
}

export function parseUniqueSubscriberClaim(claims: Record<string, unknown> | undefined): LoginClaim | undefined {
  if (!claims) return undefined;
  const key = Object.keys(claims).find((k) => /UniqueSubscriberClaim$/i.test(k));
  const raw = key ? claims[key] : undefined;
  const values = Array.isArray(raw) ? raw : [raw];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const match = /^MindbodyStaffLogin:(-?\d+):([^:]+):(.+)$/.exec(value);
    if (match) return { site: match[1], staffId: match[2], loginName: match[3] };
  }
  return undefined;
}

export interface EmailFacts {
  emailPresent: boolean;
  emailVerifiedPresent: boolean;
  emailVerifiedTrue: boolean;
  loginNamePresent: boolean;
  emailEqualsLoginName?: boolean;
  emailEqualsLoginNameIgnoringCase?: boolean;
}

export function emailFacts(claims: Record<string, unknown> | undefined, login: LoginClaim | undefined): EmailFacts {
  const email = claims?.email;
  const verified = claims?.email_verified;
  const facts: EmailFacts = {
    emailPresent: typeof email === 'string' && email !== '',
    emailVerifiedPresent: verified !== undefined,
    emailVerifiedTrue: verified === true || verified === 'true',
    loginNamePresent: login !== undefined,
  };
  if (facts.emailPresent && login) {
    facts.emailEqualsLoginName = email === login.loginName;
    facts.emailEqualsLoginNameIgnoringCase = (email as string).toLowerCase() === login.loginName.toLowerCase();
  }
  return facts;
}

export function formatEmailFacts(source: string, facts: EmailFacts): string {
  const parts = [
    `email claim present: ${yesNo(facts.emailPresent)}`,
    `email_verified present: ${yesNo(facts.emailVerifiedPresent)}`,
    `email_verified true: ${yesNo(facts.emailVerifiedTrue)}`,
    `login name in UniqueSubscriberClaim: ${yesNo(facts.loginNamePresent)}`,
  ];
  if (facts.emailEqualsLoginName !== undefined) {
    parts.push(`email equals login name: ${yesNo(facts.emailEqualsLoginName)} (ignoring case: ${yesNo(Boolean(facts.emailEqualsLoginNameIgnoringCase))})`);
  }
  return `Q6 ${source}: ${parts.join(' | ')}`;
}

export function routingClaim(claims: Record<string, unknown> | undefined, name: string): string | undefined {
  if (!claims) return undefined;
  const key = Object.keys(claims).find((k) => k.toLowerCase() === name.toLowerCase());
  const value = key ? claims[key] : undefined;
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

export function formatClaimComparison(label: string, before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined): string {
  const parts = ['UserType', 'SubscriberId'].map((name) => {
    const was = routingClaim(before, name);
    const now = routingClaim(after, name);
    return `${name} same: ${yesNo(was !== undefined && was === now)} (${was ?? '(absent)'} -> ${now ?? '(absent)'})`;
  });
  const subBefore = routingClaim(before, 'sub');
  const subAfter = routingClaim(after, 'sub');
  const subSame = subBefore === undefined || subAfter === undefined ? 'unmeasured' : yesNo(subBefore === subAfter);
  parts.push(`sub same: ${subSame}`);
  return `Q4 ${label}: ${parts.join(' | ')}`;
}

export function statedLifetimes(body: Record<string, unknown>): string {
  const entries = Object.entries(body).filter(([key, value]) => /expires|lifetime/i.test(key) && (typeof value === 'number' || /^\d+$/.test(String(value))));
  return entries.length ? entries.map(([key, value]) => `${key}=${String(value)}`).join(', ') : '(none stated)';
}

export function tokenErrorCode(body: Record<string, unknown>): string {
  return typeof body.error === 'string' ? body.error : '(no error code)';
}

export function hoursBetween(fromIso: string, to: Date): string {
  const from = Date.parse(fromIso);
  return Number.isFinite(from) ? ((to.getTime() - from) / 3_600_000).toFixed(1) : '?';
}

const DISCOVERY_FIELDS = [
  'issuer',
  'authorization_endpoint',
  'token_endpoint',
  'userinfo_endpoint',
  'revocation_endpoint',
  'introspection_endpoint',
  'end_session_endpoint',
] as const;

const DISCOVERY_LISTS = [
  'token_endpoint_auth_methods_supported',
  'revocation_endpoint_auth_methods_supported',
  'grant_types_supported',
  'response_types_supported',
  'response_modes_supported',
  'code_challenge_methods_supported',
  'claims_supported',
] as const;

export function summariseDiscovery(doc: Record<string, unknown>): string[] {
  const list = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
  const lines = DISCOVERY_FIELDS.map((field) => `${field}: ${typeof doc[field] === 'string' ? String(doc[field]) : '(absent)'}`);
  for (const field of DISCOVERY_LISTS) lines.push(`${field}: ${list(doc[field]).join(', ') || '(absent)'}`);
  const scopes = list(doc.scopes_supported);
  lines.push(`scopes_supported: ${scopes.length} listed | offline_access: ${yesNo(scopes.includes('offline_access'))} | Mindbody.Api.Public.v6: ${yesNo(scopes.includes('Mindbody.Api.Public.v6'))}`);
  lines.push(`dpop_signing_alg_values_supported: ${list(doc.dpop_signing_alg_values_supported).length ? 'listed' : '(absent)'}`);
  return lines;
}
