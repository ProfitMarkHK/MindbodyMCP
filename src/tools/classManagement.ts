import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { nonBooleanFlagRefusal } from '../utils/booleanFlags.js';
import { explicitDateRange } from '../utils/dates.js';
import { errorMessage } from '../utils/errors.js';
import { classLateCancelContext, lateCancelConfig, lateCancelConfigRefusal, lateCancelRefusalFor } from '../utils/lateCancel.js';
import {
  epochMsToSiteLocal,
  getSiteTimeZone,
  resolveReadTimeZone,
  siteDateStringPlusDays,
  siteLocalToEpochMs,
} from '../utils/siteTime.js';
import {
  GetClassesRequest,
  Class,
} from '../types/mindbody.js';
import { fetchClientSchedule } from './enrollmentManagement.js';
import { locationNames } from './lookups.js';
import { seatState } from './seatState.js';

const DEFAULT_CLASS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function staffNameFrom(staff: any): string {
  return staff?.Name || `${staff?.FirstName || ''} ${staff?.LastName || ''}`.trim() || '';
}

function optionalStaffName(staff: any): string | undefined {
  if (!staff) return undefined;
  return staff.Name || `${staff.FirstName ?? ''} ${staff.LastName ?? ''}`.trim() || undefined;
}

function staffDisplayName(staff: any): string {
  return staffNameFrom(staff) || staff?.DisplayName || '';
}

interface ClassSummary {
  id: number;
  name: string;
  description: string;
  instructor: string;
  startTime: string;
  endTime: string;
  location: string;
  spotsAvailable: number;
  totalSpots: number;
  isWaitlistAvailable: boolean;
  isCanceled: boolean;
  substitute: boolean;
  virtualStreamLink?: string;
}

function formattedClass(cls: Class): ClassSummary {
  return {
    id: cls.Id,
    name: cls.ClassDescription?.Name || '',
    description: cls.ClassDescription?.Description || '',
    instructor: staffNameFrom(cls.Staff),
    startTime: cls.StartDateTime,
    endTime: cls.EndDateTime,
    location: cls.Location?.Name || '',
    spotsAvailable: cls.MaxCapacity - cls.TotalBooked,
    totalSpots: cls.MaxCapacity,
    isWaitlistAvailable: cls.IsWaitlistAvailable,
    isCanceled: cls.IsCanceled,
    substitute: cls.Substitute,
    virtualStreamLink: (cls as any).VirtualStreamLink,
  };
}

async function classWindow(
  startDate: string | undefined,
  endDate: string | undefined,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<{ StartDateTime: string; EndDateTime: string }> {
  const explicit = explicitDateRange(startDate, endDate);
  if (explicit) {
    return { StartDateTime: `${explicit.start}T00:00:00`, EndDateTime: `${explicit.end}T23:59:59` };
  }
  const timeZone = await resolveReadTimeZone(client, cache);
  const nowMs = Date.now();
  return {
    StartDateTime: epochMsToSiteLocal(nowMs, timeZone),
    EndDateTime: epochMsToSiteLocal(nowMs + DEFAULT_CLASS_WINDOW_MS, timeZone),
  };
}

export async function getClassesTool(
  startDate?: string,
  endDate?: string,
  locationIds?: number[],
  classDescriptionIds?: number[],
  staffIds?: number[],
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  classes: ClassSummary[];
  summary: {
    totalClasses: number;
    totalAvailableSpots: number;
    byInstructor: Record<string, number>;
    byLocation: Record<string, number>;
    byClassType: Record<string, number>;
  };
}> {
  const cacheKey = `classes:${startDate}:${endDate}:${locationIds?.join(',')}:${classDescriptionIds?.join(',')}:${staffIds?.join(',')}`;
  let cached = cache.get<Class[]>(cacheKey);

  if (!cached) {
    const request: GetClassesRequest = {
      ...(await classWindow(startDate, endDate, client, cache)),
      LocationIds: locationIds,
      ClassDescriptionIds: classDescriptionIds,
      StaffIds: staffIds,
    };

    ({ items: cached } = await fetchAllPages<Class>(client, '/class/classes', { ...request }, 'Classes'));

    cache.set(cacheKey, cached);
  }

  const formattedClasses = cached.map(formattedClass);

  const summary = {
    totalClasses: formattedClasses.filter(c => !c.isCanceled).length,
    totalAvailableSpots: formattedClasses.reduce((sum, c) => sum + (c.isCanceled ? 0 : c.spotsAvailable), 0),
    byInstructor: {} as Record<string, number>,
    byLocation: {} as Record<string, number>,
    byClassType: {} as Record<string, number>,
  };

  formattedClasses.forEach((cls) => {
    if (!cls.isCanceled) {
      summary.byInstructor[cls.instructor] = (summary.byInstructor[cls.instructor] || 0) + 1;
      summary.byLocation[cls.location] = (summary.byLocation[cls.location] || 0) + 1;
      summary.byClassType[cls.name] = (summary.byClassType[cls.name] || 0) + 1;
    }
  });

  return { classes: formattedClasses, summary };
}

export async function getClassDescriptionsTool(
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  classTypes: Array<{
    id: number;
    name: string;
    description: string;
    imageUrl?: string;
    prerequisites?: string;
    level?: string;
  }>;
  totalTypes: number;
}> {
  const cacheKey = 'class-descriptions';
  let cached = cache.getSiteWide<any[]>(cacheKey);

  if (!cached) {
    ({ items: cached } = await fetchAllPages<any>(client, '/class/classdescriptions', {}, 'ClassDescriptions'));
    cache.setSiteWide(cacheKey, cached, 60);
  }

  const classTypes = cached.map((desc: any) => ({
    id: desc.Id,
    name: desc.Name,
    description: desc.Description || '',
    imageUrl: desc.ImageURL,
    prerequisites: desc.Prereq,
    level: desc.Level?.Name,
  }));

  return {
    classTypes,
    totalTypes: classTypes.length,
  };
}

function classBookingPayload(
  clientId: string,
  classId: number,
  requirePayment: boolean,
  waitlist: boolean,
  test?: boolean
) {
  return {
    ClientId: clientId,
    ClassId: classId,
    RequirePayment: requirePayment,
    Waitlist: waitlist,
    ...(test === true ? { Test: true } : {}),
  };
}

interface AddClientToClassResult {
  success: boolean;
  dryRun?: boolean;
  visitId?: number;
  serviceId?: number;
  message: string;
}

function bookedClassResult(response: any, waitlist: boolean): AddClientToClassResult {
  return {
    success: true,
    visitId: response.Visit?.Id,
    serviceId: response.Visit?.ServiceId ?? undefined,
    message: waitlist ? 'Successfully added to waitlist' : 'Successfully booked class',
  };
}

export async function addClientToClassTool(
  clientId: string,
  classId: number,
  requirePayment: boolean = true,
  waitlist: boolean = false,
  test?: boolean,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<AddClientToClassResult> {
  const flagRefusal = nonBooleanFlagRefusal({ test, requirePayment, waitlist });
  if (flagRefusal) return { success: false, message: flagRefusal };

  try {
    const response = await client.post<any>(
      '/class/addclienttoclass',
      classBookingPayload(clientId, classId, requirePayment, waitlist, test)
    );

    if (test === true) {
      return {
        success: true,
        dryRun: true,
        message: 'Dry run: Mindbody validated the booking and saved nothing. Repeat the call without test to book the class.',
      };
    }

    cache.clear();

    return bookedClassResult(response, waitlist);
  } catch (error: unknown) {
    return {
      success: false,
      message: errorMessage(error, 'Failed to book class'),
    };
  }
}

const CANCEL_LOOKUP_WINDOW_DAYS = 365 * 2;

type UpcomingClass = { cls: any; startMs: number; nowMs: number };

async function upcomingClass(
  classId: number,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<UpcomingClass | { refusal: string }> {
  let timeZone: string;
  try {
    timeZone = await getSiteTimeZone(client, cache);
  } catch (error: unknown) {
    return { refusal: `site timezone unavailable: ${errorMessage(error, 'unknown error')}` };
  }

  const nowMs = Date.now();
  let rows: any[];
  try {
    ({ items: rows } = await fetchAllPages<any>(
      client,
      '/class/classes',
      {
        ClassIds: [classId],
        StartDateTime: epochMsToSiteLocal(nowMs, timeZone),
        EndDateTime: `${siteDateStringPlusDays(new Date(nowMs), timeZone, CANCEL_LOOKUP_WINDOW_DAYS)}T23:59:59`,
      },
      'Classes'
    ));
  } catch (error: unknown) {
    return { refusal: `class lookup failed: ${errorMessage(error, 'unknown error')}` };
  }
  if (rows.length === 0) return { refusal: `class ${classId} was not found as an upcoming class` };
  if (rows.length > 1) return { refusal: `class ${classId} returned more than once by lookup; refusing ambiguous data` };

  const startMs = siteLocalToEpochMs(rows[0].StartDateTime, timeZone);
  if (Number.isNaN(startMs)) return { refusal: `class ${classId} start time could not be parsed` };
  if (startMs <= nowMs) return { refusal: `class ${classId} has already started or is in the past` };
  return { cls: rows[0], startMs, nowMs };
}

async function classVisits(client: IMindbodyClient, clientId: string, classId: number, cls: any): Promise<any[]> {
  const day = String(cls.StartDateTime).slice(0, 10);
  const visits = await fetchClientSchedule(client, clientId, day, day);
  return visits.filter(
    (v) => Number(v?.ClassId) === classId && (v?.ClientId == null || String(v.ClientId) === clientId)
  );
}

async function bookedSeat(
  clientId: string,
  classId: number,
  client: IMindbodyClient,
  cls: any
): Promise<{ visit: any } | { refusal: string }> {
  let visits: any[];
  try {
    visits = await classVisits(client, clientId, classId, cls);
  } catch (error: unknown) {
    return { refusal: `client schedule lookup failed: ${errorMessage(error, 'unknown error')}` };
  }
  if (visits.length === 0) return { refusal: `class ${classId} not found for this client` };
  if (visits.length > 1) return { refusal: `class ${classId} has more than one visit for this client; refusing ambiguous data` };

  const state = seatState(visits[0]);
  if (state === 'waitlisted') {
    return { refusal: `visit is a waitlist entry (${visits[0].WaitlistInfo.WaitlistId}), not a booked seat; remove it from the waitlist instead` };
  }
  if (state === 'late-cancelled') return { refusal: 'visit is already late-cancelled' };
  if (state === 'signed-in') return { refusal: 'visit is already signed in' };
  return { visit: visits[0] };
}

async function normalCancelRefusal(
  clientId: string,
  classId: number,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<string | null> {
  const found = await upcomingClass(classId, client, cache);
  if ('refusal' in found) return `cancel refused: ${found.refusal}`;
  const seat = await bookedSeat(clientId, classId, client, found.cls);
  return 'refusal' in seat ? `cancel refused: ${seat.refusal}` : null;
}

async function lateCancelRefusal(
  clientId: string,
  classId: number,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<string | null> {
  const loaded = lateCancelConfig();
  const configRefusal = lateCancelConfigRefusal(loaded);
  if (configRefusal || !('config' in loaded)) return configRefusal;
  const { config } = loaded;

  const found = await upcomingClass(classId, client, cache);
  if ('refusal' in found) return `late cancel refused: ${found.refusal}`;
  const seat = await bookedSeat(clientId, classId, client, found.cls);
  if ('refusal' in seat) return `late cancel refused: ${seat.refusal}`;
  return lateCancelRefusalFor(classLateCancelContext(found.cls, seat.visit), config, found.startMs, found.nowMs);
}

export async function removeClientFromClassTool(
  clientId: string,
  classId: number,
  lateCancel: boolean = false,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache,
  sendEmail: boolean = false
): Promise<{
  success: boolean;
  message: string;
}> {
  const flagRefusal = nonBooleanFlagRefusal({ lateCancel, sendEmail });
  if (flagRefusal) return { success: false, message: flagRefusal };

  const refusal = lateCancel
    ? await lateCancelRefusal(clientId, classId, client, cache)
    : await normalCancelRefusal(clientId, classId, client, cache);
  if (refusal) return { success: false, message: refusal };

  try {
    await client.post('/class/removeclientfromclass', {
      ClientId: clientId,
      ClassId: classId,
      LateCancel: lateCancel,
      SendEmail: sendEmail,
    });

    cache.clear();

    return {
      success: true,
      message: 'Successfully cancelled class booking',
    };
  } catch (error: unknown) {
    return {
      success: false,
      message: errorMessage(error, 'Failed to cancel class'),
    };
  }
}

const WAITLIST_FILTERS_ONE_REQUIRED = ['classScheduleIds', 'classIds', 'clientIds'] as const;

function clientDisplayName(clientObject: any): string | undefined {
  if (!(clientObject?.FirstName || clientObject?.LastName)) return undefined;
  return `${clientObject.FirstName ?? ''} ${clientObject.LastName ?? ''}`.trim();
}

interface WaitlistEntry {
  id: number;
  classId: number;
  className?: string;
  classDate?: string;
  classScheduleId?: number;
  clientId?: string;
  clientName?: string;
  enrollmentDateForward?: string;
  requestDatetime?: string;
  visitRefNo?: number;
  web?: boolean;
}

function waitlistEntry(entry: any): WaitlistEntry {
  const classDescription = entry.ClassSchedule?.ClassDescription;
  const clientObject = entry.Client;
  return {
    id: entry.Id,
    classId: entry.ClassId,
    className: classDescription?.Name,
    classDate: entry.ClassDate,
    classScheduleId: entry.ClassSchedule?.Id,
    clientId: clientObject?.Id,
    clientName: clientDisplayName(clientObject),
    enrollmentDateForward: entry.EnrollmentDateForward,
    requestDatetime: entry.RequestDateTime,
    visitRefNo: entry.VisitRefNo,
    web: entry.Web,
  };
}

export async function getWaitlistEntriesTool(
  classScheduleIds?: number[],
  classIds?: number[],
  clientIds?: string[],
  client: IMindbodyClient = mindbodyClient
): Promise<{
  entries: WaitlistEntry[];
  totalEntries: number;
}> {
  const filters: Record<string, unknown[]> = { classScheduleIds, classIds, clientIds };
  const supplied = WAITLIST_FILTERS_ONE_REQUIRED.filter((name) => {
    const value = filters[name];
    return Array.isArray(value) && value.length > 0;
  });
  if (supplied.length === 0) {
    throw new Error(
      `getWaitlistEntries needs at least one filter: pass one of ${WAITLIST_FILTERS_ONE_REQUIRED.join(', ')}. ` +
        'GET /class/waitlistentries rejects a request that carries none of ClassScheduleIds, ' +
        'ClientIds, WaitlistEntryIds or ClassIds.'
    );
  }

  const { items: entryRows } = await fetchAllPages<any>(
    client,
    '/class/waitlistentries',
    {
      ClassScheduleIds: classScheduleIds,
      ClassIds: classIds,
      ClientIds: clientIds,
    },
    'WaitlistEntries'
  );

  const entries = entryRows.map(waitlistEntry);

  return {
    entries,
    totalEntries: entries.length,
  };
}

interface SubstitutedClass {
  id: number;
  name: string;
  teacherId?: number;
  teacherName?: string;
  substitute?: boolean;
  startTime?: string;
}

function substitutedClass(updated: any): SubstitutedClass | undefined {
  if (!updated) return undefined;
  const staff = updated.Staff;
  return {
    id: updated.Id,
    name: updated.ClassDescription?.Name,
    teacherId: staff?.Id,
    teacherName: optionalStaffName(staff),
    substitute: updated.Substitute,
    startTime: updated.StartDateTime,
  };
}

export async function substituteClassTeacherTool(
  classId: number,
  substituteTeacherId: number,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  success: boolean;
  message: string;
  updatedClass?: SubstitutedClass;
}> {
  try {
    const response = await client.post<any>('/class/substituteclassteacher', {
      ClassId: classId,
      StaffId: substituteTeacherId,
    });

    cache.clear();

    return {
      success: true,
      message: 'Successfully substituted teacher',
      updatedClass: substitutedClass(response.Class),
    };
  } catch (error: unknown) {
    return {
      success: false,
      message: errorMessage(error, 'Failed to substitute teacher'),
    };
  }
}

const SCHEDULE_DAYS_IN_CLASS_SCHEDULE_FLAG_ORDER = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
] as const;

interface ClassScheduleSummary {
  id: number;
  className: string;
  instructor: string;
  location: string;
  days: string[];
  startTime: string;
  endTime: string;
  startDate: string;
  endDate?: string;
  isAvailable: boolean;
}

function classSchedule(schedule: any): ClassScheduleSummary {
  return {
    id: schedule.Id,
    className: schedule.ClassDescription?.Name || '',
    instructor: staffNameFrom(schedule.Staff),
    location: schedule.Location?.Name || '',
    days: SCHEDULE_DAYS_IN_CLASS_SCHEDULE_FLAG_ORDER.filter((day) => schedule[`Day${day}`] === true),
    startTime: schedule.StartTime,
    endTime: schedule.EndTime,
    startDate: schedule.StartDate,
    endDate: schedule.EndDate,
    isAvailable: schedule.IsAvailable,
  };
}

export async function getClassSchedulesTool(
  locationIds?: number[],
  sessionTypeIds?: number[],
  staffIds?: number[],
  programIds?: number[],
  client: IMindbodyClient = mindbodyClient
): Promise<{
  schedules: ClassScheduleSummary[];
  totalSchedules: number;
}> {
  const { items: scheduleRows } = await fetchAllPages<any>(
    client,
    '/class/classschedules',
    {
      LocationIds: locationIds,
      SessionTypeIds: sessionTypeIds,
      StaffIds: staffIds,
      ProgramIds: programIds,
    },
    'ClassSchedules'
  );

  const schedules = scheduleRows.map(classSchedule);

  return {
    schedules,
    totalSchedules: schedules.length,
  };
}

function classVisitTitle(response: any): string {
  return response.Class?.ClassDescription?.Name || '';
}

function classVisitLocation(response: any): string {
  return response.Class?.Location?.Name || '';
}

function classVisitInfo(response: any, classId: number) {
  return {
    id: response.Class?.Id || classId,
    name: classVisitTitle(response),
    instructor: staffDisplayName(response.Class?.Staff),
    startTime: response.Class?.StartDateTime,
    endTime: response.Class?.EndDateTime,
    location: classVisitLocation(response),
  };
}

interface ClassVisit {
  id: number;
  classId: number;
  clientId?: string;
  clientUniqueId?: number;
  staffId?: number;
  startDateTime: string;
  endDateTime: string;
  signedIn: boolean;
  webSignup: boolean;
  makeUp: boolean;
  lateCancel: boolean;
  serviceName?: string;
  serviceId?: number;
  locationId?: number;
  locationName?: string;
}

function serviceIdentity(visit: any): Pick<ClassVisit, 'serviceName' | 'serviceId'> {
  return {
    serviceName: visit.ServiceName ?? visit.Service?.Name,
    serviceId: visit.ServiceId ?? visit.Service?.Id,
  };
}

function classVisit(visit: any, classId: number, locations: Map<number, string>): ClassVisit {
  return {
    id: visit.Id,
    classId: visit.ClassId || classId,
    clientId: visit.ClientId,
    clientUniqueId: visit.ClientUniqueId,
    staffId: visit.StaffId,
    startDateTime: visit.StartDateTime,
    endDateTime: visit.EndDateTime,
    signedIn: visit.SignedIn || false,
    webSignup: visit.WebSignup || false,
    makeUp: visit.MakeUp || false,
    lateCancel: visit.LateCancelled || false,
    ...serviceIdentity(visit),
    locationId: visit.LocationId,
    locationName: locations.get(visit.LocationId as number),
  };
}

function visitSummary(visits: Array<{ signedIn: boolean; lateCancel: boolean; webSignup: boolean }>) {
  return {
    totalSignedIn: visits.filter((v) => v.signedIn).length,
    totalNotSignedIn: visits.filter((v) => !v.signedIn && !v.lateCancel).length,
    totalLateCancels: visits.filter((v) => v.lateCancel).length,
    totalWebSignups: visits.filter((v) => v.webSignup).length,
  };
}

export async function getClassVisitsTool(
  classId: number,
  lastModifiedDate?: string,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  classInfo: {
    id: number;
    name: string;
    instructor: string;
    startTime: string;
    endTime: string;
    location: string;
  };
  visits: ClassVisit[];
  totalVisits: number;
  summary: {
    totalSignedIn: number;
    totalNotSignedIn: number;
    totalLateCancels: number;
    totalWebSignups: number;
  };
}> {
  const response = await client.get<any>('/class/classvisits', {
    params: {
      ClassId: classId,
      LastModifiedDate: lastModifiedDate,
    },
  });

  const classInfo = classVisitInfo(response, classId);

  const rawVisits: any[] = response.Class?.Visits || [];
  const anyVisitHasLocationId = rawVisits.some((v: any) => typeof v?.LocationId === 'number');
  const locations = anyVisitHasLocationId
    ? await locationNames(client, cache)
    : new Map<number, string>();

  const visits = rawVisits.map((visit: any) => classVisit(visit, classId, locations));
  const summary = visitSummary(visits);

  return {
    classInfo,
    visits,
    totalVisits: visits.length,
    summary,
  };
}