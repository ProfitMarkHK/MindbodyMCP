import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { nonBooleanFlagRefusal } from '../utils/booleanFlags.js';
import { errorMessage } from '../utils/errors.js';
import { classLateCancelContext, lateCancelConfig, lateCancelConfigRefusal, lateCancelRefusalFor, type LateCancelConfig } from '../utils/lateCancel.js';
import { isSiteLocalDate, isSiteLocalDateTime, padToSeconds } from '../utils/siteLocalDateTime.js';
import {
  getSiteTimeZone,
  siteDateString,
  siteDateStringPlusDays,
  siteLocalToEpochMs,
  defaultDateRange,
  withDefaultDates,
} from '../utils/siteTime.js';
import { seatState } from './seatState.js';

export const ENROLLMENT_SCHEDULE_TYPE = 'Enrollment';

export const DEFAULT_ENROLLMENT_WINDOW_DAYS = 365;

const CLASS_IDS_PER_REQUEST = 50;

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

function staffName(staff: any): string {
  if (!staff) return '';
  return staff.Name || `${staff.FirstName || ''} ${staff.LastName || ''}`.trim();
}

function scheduledDays(schedule: any): string[] {
  return DAY_NAMES.filter((day) => schedule?.[`Day${day}`] === true);
}

export function isEnrollmentClass(cls: any): boolean {
  return cls?.ClassDescription?.Program?.ScheduleType === ENROLLMENT_SCHEDULE_TYPE;
}

export async function lookupClasses(
  client: IMindbodyClient,
  classIds: number[],
  startDateTime: string,
  endDateTime: string
): Promise<Map<number, any>> {
  const byId = new Map<number, any>();
  const unique = [...new Set(classIds)];
  for (let i = 0; i < unique.length; i += CLASS_IDS_PER_REQUEST) {
    const { items } = await fetchAllPages<any>(
      client,
      '/class/classes',
      {
        ClassIds: unique.slice(i, i + CLASS_IDS_PER_REQUEST),
        StartDateTime: startDateTime,
        EndDateTime: endDateTime,
        HideCanceledClasses: false,
      },
      'Classes'
    );
    for (const cls of items) byId.set(Number(cls.Id), cls);
  }
  return byId;
}

export async function fetchClientSchedule(
  client: IMindbodyClient,
  clientId: string,
  startDate: string,
  endDate: string
): Promise<any[]> {
  const { items } = await fetchAllPages<any>(
    client,
    '/client/clientschedule',
    { ClientId: clientId, StartDate: startDate, EndDate: endDate, IncludeWaitlistEntries: true },
    'Visits'
  );
  return items;
}

export interface EnrollmentSummary {
  id: number;
  name: string;
  description?: string;
  courseId?: number;
  courseName?: string;
  programId?: number;
  programName?: string;
  sessionTypeId?: number;
  sessionTypeName?: string;
  staffId?: number;
  staffName: string;
  locationId?: number;
  locationName: string;
  semesterId?: number;
  startDate: string;
  endDate: string;
  startTime: string;
  endTime: string;
  days: string[];
  allowOpenEnrollment: boolean;
  allowDateForwardEnrollment: boolean;
  isAvailable: boolean;
}

export async function getEnrollmentsTool(
  locationIds?: number[],
  classScheduleIds?: number[],
  staffIds?: number[],
  programIds?: number[],
  sessionTypeIds?: number[],
  startDate?: string,
  endDate?: string,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{ enrollments: EnrollmentSummary[]; totalEnrollments: number }> {
  const dates = await withDefaultDates(startDate, endDate, DEFAULT_ENROLLMENT_WINDOW_DAYS, client, cache);
  const { items: rows, totalResults } = await fetchAllPages<any>(
    client,
    '/enrollment/enrollments',
    {
      LocationIds: locationIds,
      ClassScheduleIds: classScheduleIds,
      StaffIds: staffIds,
      ProgramIds: programIds,
      SessionTypeIds: sessionTypeIds,
      StartDate: dates.start,
      EndDate: dates.end,
    },
    'Enrollments'
  );

  const enrollments = rows.map(mapEnrollment);
  return { enrollments, totalEnrollments: totalResults || enrollments.length };
}

function enrollmentName(description: any): { name: string; description?: string } {
  return { name: description?.Name ?? '', description: description?.Description ?? undefined };
}

function courseFields(course: any): { courseId?: number; courseName?: string } {
  return { courseId: course?.Id ?? undefined, courseName: course?.Name ?? undefined };
}

function programFields(program: any): { programId?: number; programName?: string } {
  return { programId: program?.Id ?? undefined, programName: program?.Name ?? undefined };
}

function sessionTypeFields(sessionType: any): { sessionTypeId?: number; sessionTypeName?: string } {
  return { sessionTypeId: sessionType?.Id ?? undefined, sessionTypeName: sessionType?.Name ?? undefined };
}

function staffFields(staff: any): { staffId?: number; staffName: string } {
  return { staffId: staff?.Id ?? undefined, staffName: staffName(staff) };
}

function locationFields(location: any): { locationId?: number; locationName: string } {
  return { locationId: location?.Id ?? undefined, locationName: location?.Name ?? '' };
}

function mapEnrollment(schedule: any): EnrollmentSummary {
  const description = schedule.ClassDescription;
  return {
    id: Number(schedule.Id),
    ...enrollmentName(description),
    ...courseFields(schedule.Course),
    ...programFields(description?.Program),
    ...sessionTypeFields(description?.SessionType),
    ...staffFields(schedule.Staff),
    ...locationFields(schedule.Location),
    semesterId: schedule.SemesterId ?? undefined,
    startDate: schedule.StartDate,
    endDate: schedule.EndDate,
    startTime: schedule.StartTime,
    endTime: schedule.EndTime,
    days: scheduledDays(schedule),
    allowOpenEnrollment: Boolean(schedule.AllowOpenEnrollment),
    allowDateForwardEnrollment: Boolean(schedule.AllowDateForwardEnrollment),
    isAvailable: Boolean(schedule.IsAvailable),
  };
}

export interface AddClientToEnrollmentResult {
  success: boolean;
  classScheduleId: number;
  name?: string;
  sessions: Array<{ classId: number; startDateTime: string; endDateTime: string; totalBooked?: number }>;
  message: string;
}

function heldSessionsResult(
  clientId: string,
  classScheduleId: number,
  held: ClientEnrollmentSession[]
): AddClientToEnrollmentResult {
  return {
    success: false,
    classScheduleId,
    sessions: held.map((s) => ({ classId: s.classId, startDateTime: s.startDateTime, endDateTime: s.endDateTime })),
    message:
      `Client ${clientId} already holds ${held.length} of the requested session(s) in enrollment ${classScheduleId} ` +
      `(visit ids ${held.map((s) => s.visitId).join(', ')}); nothing was booked. To re-book a future session, cancel it with cancelEnrollmentVisits first. ` +
      'A session that has started or is signed in cannot be cancelled: leave it out by booking the others with enrollDateForward or enrollOpenDates, where the enrollment allows them.',
  };
}

async function heldSessionsRefusal(
  client: IMindbodyClient,
  cache: SimpleCache,
  clientId: string,
  classScheduleId: number,
  enrollDateForward?: string,
  enrollOpenDates?: string[]
): Promise<AddClientToEnrollmentResult | null> {
  let held: ClientEnrollmentSession[];
  try {
    held = await sessionsAlreadyHeld(client, cache, clientId, classScheduleId, enrollDateForward, enrollOpenDates);
  } catch (error: unknown) {
    return {
      success: false,
      classScheduleId,
      sessions: [],
      message: `Could not check the client's existing sessions; nothing was booked: ${errorMessage(error, 'unknown error')}`,
    };
  }
  return held.length > 0 ? heldSessionsResult(clientId, classScheduleId, held) : null;
}

function responseId(response: any, fallback: number): number {
  return Number(response?.Id ?? fallback);
}

function responseName(response: any): string | undefined {
  return response?.ClassDescription?.Name ?? undefined;
}

function enrollmentResponseSessions(response: any): AddClientToEnrollmentResult['sessions'] {
  const classes = Array.isArray(response?.Classes) ? response.Classes : [];
  return classes.map((cls: any) => ({
    classId: Number(cls.Id),
    startDateTime: cls.StartDateTime,
    endDateTime: cls.EndDateTime,
    totalBooked: cls.TotalBooked ?? undefined,
  }));
}

function enrollmentSuccess(
  clientId: string,
  classScheduleId: number,
  waitlist: boolean,
  test: boolean,
  response: any
): AddClientToEnrollmentResult {
  const sessions = enrollmentResponseSessions(response);
  const what = waitlist ? 'waitlisted for' : 'enrolled in';
  return {
    success: true,
    classScheduleId: responseId(response, classScheduleId),
    name: responseName(response),
    sessions,
    message: `${test ? '[test] ' : ''}Client ${clientId} ${what} enrollment ${classScheduleId} (${sessions.length} session(s) on the schedule)`,
  };
}

export async function addClientToEnrollmentTool(
  clientId: string,
  classScheduleId: number,
  enrollDateForward?: string,
  enrollOpenDates?: string[],
  waitlist: boolean = false,
  sendEmail: boolean = false,
  test: boolean = false,
  waitlistEntryId?: number,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<AddClientToEnrollmentResult> {
  const shapeRefusal = enrollmentShapeRefusal(classScheduleId);
  if (shapeRefusal) return shapeRefusal;

  const flagRefusal = nonBooleanFlagRefusal({ test, sendEmail, waitlist });
  if (flagRefusal) return { success: false, classScheduleId, sessions: [], message: flagRefusal };

  const dateRefusal = enrollmentDatesRefusal(enrollDateForward, enrollOpenDates);
  if (dateRefusal) return { success: false, classScheduleId, sessions: [], message: dateRefusal };

  const heldRefusal = await existingSessionsRefusal(
    waitlist,
    client,
    cache,
    clientId,
    classScheduleId,
    enrollDateForward,
    enrollOpenDates
  );
  if (heldRefusal) return heldRefusal;

  return addEnrollmentRequest(
    client,
    cache,
    clientId,
    classScheduleId,
    enrollDateForward,
    enrollOpenDates,
    waitlist,
    waitlistEntryId,
    sendEmail,
    test
  );
}

function enrollmentShapeRefusal(classScheduleId: number): AddClientToEnrollmentResult | null {
  if (Number.isInteger(classScheduleId) && classScheduleId > 0) return null;
  return {
    success: false,
    classScheduleId,
    sessions: [],
    message: 'classScheduleId must be a positive integer (the enrollment id from getEnrollments)',
  };
}

function enrollmentDatesRefusal(enrollDateForward: unknown, enrollOpenDates: unknown): string | null {
  const forward = enrollDateForward ?? undefined;
  if (forward !== undefined && !isSiteLocalDate(forward) && !isSiteLocalDateTime(forward)) {
    return `enrollDateForward ${JSON.stringify(forward)} must be site-local YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS] with no offset; nothing was booked`;
  }
  const open = enrollOpenDates ?? [];
  if (!Array.isArray(open)) return 'enrollOpenDates must be an array of session date-times; nothing was booked';
  const invalid = open.filter((date) => !isSiteLocalDateTime(date));
  if (invalid.length === 0) return null;
  return `enrollOpenDates ${invalid.map((date) => JSON.stringify(date)).join(', ')} must be site-local YYYY-MM-DDTHH:MM[:SS] with no offset; nothing was booked`;
}

async function existingSessionsRefusal(
  waitlist: boolean,
  client: IMindbodyClient,
  cache: SimpleCache,
  clientId: string,
  classScheduleId: number,
  enrollDateForward?: string,
  enrollOpenDates?: string[]
): Promise<AddClientToEnrollmentResult | null> {
  if (waitlist) return null;
  return heldSessionsRefusal(client, cache, clientId, classScheduleId, enrollDateForward, enrollOpenDates);
}

async function addEnrollmentRequest(
  client: IMindbodyClient,
  cache: SimpleCache,
  clientId: string,
  classScheduleId: number,
  enrollDateForward: string | undefined,
  enrollOpenDates: string[] | undefined,
  waitlist: boolean,
  waitlistEntryId: number | undefined,
  sendEmail: boolean,
  test: boolean
): Promise<AddClientToEnrollmentResult> {
  try {
    const response = await client.post<any>('/enrollment/addclienttoenrollment', {
      ClientId: clientId,
      ClassScheduleId: classScheduleId,
      EnrollDateForward: enrollDateForward,
      EnrollOpen: enrollOpenDates,
      Waitlist: waitlist,
      WaitlistEntryId: waitlistEntryId,
      SendEmail: sendEmail,
      Test: test,
    });
    if (!test) cache.clear();
    return enrollmentSuccess(clientId, classScheduleId, waitlist, test, response);
  } catch (error: unknown) {
    return {
      success: false,
      classScheduleId,
      sessions: [],
      message: errorMessage(error, 'Failed to add client to enrollment'),
    };
  }
}

async function sessionsAlreadyHeld(
  client: IMindbodyClient,
  cache: SimpleCache,
  clientId: string,
  classScheduleId: number,
  enrollDateForward?: string,
  enrollOpenDates?: string[]
): Promise<ClientEnrollmentSession[]> {
  const { items: schedules } = await fetchAllPages<any>(
    client,
    '/enrollment/enrollments',
    { ClassScheduleIds: [classScheduleId], StartDate: '2000-01-01', EndDate: '2100-12-31' },
    'Enrollments'
  );
  const schedule = schedules.find((row: any) => Number(row?.Id) === classScheduleId);
  if (!schedule?.StartDate || !schedule?.EndDate) return [];

  const { enrollments } = await getClientEnrollmentsTool(
    clientId,
    String(schedule.StartDate).slice(0, 10),
    String(schedule.EndDate).slice(0, 10),
    client,
    cache
  );
  const mine = enrollments.find((entry) => entry.classScheduleId === classScheduleId);
  if (!mine) return [];

  const openStarts = new Set((enrollOpenDates ?? []).map(padToSeconds));
  const wanted = (session: ClientEnrollmentSession): boolean => {
    if (enrollDateForward) return session.startDateTime >= enrollDateForward;
    if (openStarts.size > 0) return openStarts.has(padToSeconds(session.startDateTime));
    return true;
  };
  return mine.sessions.filter((session) => !session.lateCancelled && !session.isWaitlisted && wanted(session));
}

export interface ClientEnrollmentSession {
  visitId: number;
  classId: number;
  startDateTime: string;
  endDateTime: string;
  signedIn: boolean;
  lateCancelled: boolean;
  missed: boolean;
  makeUp: boolean;
  isWaitlisted: boolean;
  waitlistEntryId?: number;
}

export interface ClientEnrollment {
  classScheduleId: number;
  name: string;
  programId?: number;
  programName?: string;
  staffId?: number;
  staffName: string;
  locationId?: number;
  locationName: string;
  semesterId?: number;
  sessions: ClientEnrollmentSession[];
  totals: { sessions: number; attended: number; missed: number; lateCancelled: number; waitlisted: number };
}

function className(cls: any, visit: any): string {
  return cls.ClassDescription?.Name ?? visit.Name ?? '';
}

function classProgram(cls: any): { programId?: number; programName?: string } {
  const program = cls.ClassDescription?.Program;
  return { programId: program?.Id ?? undefined, programName: program?.Name ?? undefined };
}

function classStaffId(cls: any, visit: any): number | undefined {
  return cls.Staff?.Id ?? visit.StaffId ?? undefined;
}

function classLocationId(cls: any, visit: any): number | undefined {
  return cls.Location?.Id ?? visit.LocationId ?? undefined;
}

function classLocationName(cls: any): string {
  return cls.Location?.Name ?? '';
}

function enrollmentEntry(cls: any, visit: any): ClientEnrollment {
  return {
    classScheduleId: Number(cls.ClassScheduleId),
    name: className(cls, visit),
    ...classProgram(cls),
    staffId: classStaffId(cls, visit),
    staffName: staffName(cls.Staff),
    locationId: classLocationId(cls, visit),
    locationName: classLocationName(cls),
    semesterId: cls.SemesterId ?? undefined,
    sessions: [],
    totals: { sessions: 0, attended: 0, missed: 0, lateCancelled: 0, waitlisted: 0 },
  };
}

function sessionFromVisit(visit: any): ClientEnrollmentSession {
  const waitlistEntryId = visit.WaitlistInfo?.WaitlistId ?? undefined;
  return {
    visitId: Number(visit.Id),
    classId: Number(visit.ClassId),
    startDateTime: visit.StartDateTime,
    endDateTime: visit.EndDateTime,
    signedIn: Boolean(visit.SignedIn),
    lateCancelled: Boolean(visit.LateCancelled),
    missed: Boolean(visit.Missed),
    makeUp: Boolean(visit.MakeUp),
    isWaitlisted: waitlistEntryId != null,
    waitlistEntryId,
  };
}

function tallySession(totals: ClientEnrollment['totals'], session: ClientEnrollmentSession): void {
  totals.sessions += 1;
  if (session.signedIn) totals.attended += 1;
  if (session.missed) totals.missed += 1;
  if (session.lateCancelled) totals.lateCancelled += 1;
  if (session.isWaitlisted) totals.waitlisted += 1;
}

function enrollmentForVisit(grouped: Map<number, ClientEnrollment>, cls: any, visit: any): ClientEnrollment {
  const scheduleId = Number(cls.ClassScheduleId);
  const existing = grouped.get(scheduleId);
  if (existing) return existing;
  const entry = enrollmentEntry(cls, visit);
  grouped.set(scheduleId, entry);
  return entry;
}

function groupEnrollmentVisits(classVisits: any[], classes: Map<number, any>): Map<number, ClientEnrollment> {
  const grouped = new Map<number, ClientEnrollment>();
  for (const visit of classVisits) {
    const cls = classes.get(Number(visit.ClassId));
    if (!cls || !isEnrollmentClass(cls)) continue;
    const entry = enrollmentForVisit(grouped, cls, visit);
    const session = sessionFromVisit(visit);
    entry.sessions.push(session);
    tallySession(entry.totals, session);
  }
  return grouped;
}

function sortedEnrollments(grouped: Map<number, ClientEnrollment>): ClientEnrollment[] {
  const enrollments = [...grouped.values()];
  for (const entry of enrollments) {
    entry.sessions.sort((a, b) => a.startDateTime.localeCompare(b.startDateTime));
  }
  enrollments.sort((a, b) => a.sessions[0].startDateTime.localeCompare(b.sessions[0].startDateTime));
  return enrollments;
}

async function clientEnrollmentDates(
  startDate: string | undefined,
  endDate: string | undefined,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<{ start: string; end: string }> {
  if (startDate && endDate) return { start: startDate, end: endDate };
  const defaults = await defaultDateRange(DEFAULT_ENROLLMENT_WINDOW_DAYS, client, cache);
  return { start: startDate || defaults.start, end: endDate || defaults.end };
}

export async function getClientEnrollmentsTool(
  clientId: string,
  startDate?: string,
  endDate?: string,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{ enrollments: ClientEnrollment[]; totalEnrollments: number; totalSessions: number }> {
  const dates = await clientEnrollmentDates(startDate, endDate, client, cache);
  const visits = await fetchClientSchedule(client, clientId, dates.start, dates.end);

  const classVisits = visits.filter((visit: any) => Number(visit?.ClassId) > 0);
  if (classVisits.length === 0) return { enrollments: [], totalEnrollments: 0, totalSessions: 0 };

  const classes = await lookupClasses(
    client,
    classVisits.map((visit: any) => Number(visit.ClassId)),
    `${dates.start}T00:00:00`,
    `${dates.end}T23:59:59`
  );

  const enrollments = sortedEnrollments(groupEnrollmentVisits(classVisits, classes));

  return {
    enrollments,
    totalEnrollments: enrollments.length,
    totalSessions: enrollments.reduce((sum, entry) => sum + entry.totals.sessions, 0),
  };
}

export const MAX_ENROLLMENT_CANCELLATIONS_PER_REQUEST = 3;

const CANCELLATION_LOOKUP_WINDOW_DAYS = 365 * 2;

const NOT_FOUND_FOR_CLIENT = 'not found for this client';

export interface CancelEnrollmentVisitsResult {
  success: boolean;
  cancelled: Array<{ visitId: number; classId: number; classScheduleId: number; startDateTime: string }>;
  rejected: Array<{ visitId: number; reason: string }>;
  message: string;
}

function validateCancellationRequest(
  clientId: unknown,
  visitIds: unknown,
  flags: { lateCancel?: unknown; sendEmail?: unknown }
): Array<{ visitId: number; reason: string }> {
  const flagRefusal = nonBooleanFlagRefusal(flags);
  if (flagRefusal) return [{ visitId: -1, reason: flagRefusal }];
  if (typeof clientId !== 'string' || clientId.trim() === '') {
    return [{ visitId: -1, reason: 'clientId must be a non-empty string' }];
  }
  if (!Array.isArray(visitIds) || visitIds.length === 0) {
    return [{ visitId: -1, reason: 'visitIds must be a non-empty array' }];
  }
  if (visitIds.length > MAX_ENROLLMENT_CANCELLATIONS_PER_REQUEST) {
    return [{
      visitId: -1,
      reason: `at most ${MAX_ENROLLMENT_CANCELLATIONS_PER_REQUEST} visits may be cancelled per request (got ${visitIds.length}); nothing was cancelled`,
    }];
  }
  const rejected: Array<{ visitId: number; reason: string }> = [];
  const seen = new Set<number>();
  for (const id of visitIds) {
    const rejection = visitIdRejection(id, seen);
    if (rejection) rejected.push(rejection);
  }
  return rejected;
}

function visitIdRejection(id: unknown, seen: Set<number>): { visitId: number; reason: string } | null {
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    return {
      visitId: typeof id === 'number' && Number.isFinite(id) ? id : -1,
      reason: `visit id ${JSON.stringify(id)} is not a positive integer`,
    };
  }
  if (seen.has(id)) return { visitId: id, reason: 'duplicate visit id in request' };
  seen.add(id);
  return null;
}

function belongsToAnotherClient(row: any, clientId: string): boolean {
  return row.ClientId != null && String(row.ClientId) !== clientId;
}

function rowIdentityReason(rows: any[], clientId: string): string | null {
  if (rows.length === 0) return NOT_FOUND_FOR_CLIENT;
  if (rows.length > 1) return 'visit returned more than once by lookup; refusing ambiguous data';
  if (belongsToAnotherClient(rows[0], clientId)) return NOT_FOUND_FOR_CLIENT;
  return null;
}

function classResolutionReason(row: any, classes: Map<number, any>): string | null {
  if (!(Number(row.ClassId) > 0)) return 'visit is an appointment, not an enrollment session';
  const cls = classes.get(Number(row.ClassId));
  if (!cls) return `class ${row.ClassId} could not be resolved`;
  if (!isEnrollmentClass(cls)) return 'visit is a drop-in class, not an enrollment session; use removeClientFromClass';
  return null;
}

function visitTimingReason(row: any, nowMs: number, timeZone: string, state: string): string | null {
  const startMs = siteLocalToEpochMs(row.StartDateTime, timeZone);
  if (Number.isNaN(startMs)) return 'visit start time could not be parsed';
  if (startMs <= nowMs) return 'session has already started or is in the past';
  if (state === 'late-cancelled') return 'visit is already late-cancelled';
  if (state === 'signed-in') return 'visit is already signed in';
  return null;
}

function lateCancelReason(
  row: any,
  classes: Map<number, any>,
  nowMs: number,
  timeZone: string,
  lateConfig: LateCancelConfig
): string | null {
  const startMs = siteLocalToEpochMs(row.StartDateTime, timeZone);
  return lateCancelRefusalFor(classLateCancelContext(classes.get(Number(row.ClassId)), row), lateConfig, startMs, nowMs);
}

function visitRejectionReason(
  rows: any[],
  clientId: string,
  classes: Map<number, any>,
  nowMs: number,
  timeZone: string,
  lateConfig?: LateCancelConfig
): string | null {
  const identity = rowIdentityReason(rows, clientId);
  if (identity) return identity;

  const row = rows[0];
  const state = seatState(row);
  if (state === 'waitlisted') {
    return `visit is a waitlist entry (${row.WaitlistInfo.WaitlistId}), not a booked session; remove it from the waitlist instead`;
  }

  const classReason = classResolutionReason(row, classes);
  if (classReason) return classReason;

  const timing = visitTimingReason(row, nowMs, timeZone, state);
  if (timing) return timing;

  return lateConfig ? lateCancelReason(row, classes, nowMs, timeZone, lateConfig) : null;
}

function lateCancelSetup(lateCancel?: boolean): { refusal?: string; config?: LateCancelConfig } {
  if (!lateCancel) return {};
  const loaded = lateCancelConfig();
  const refusal = lateCancelConfigRefusal(loaded);
  return { refusal: refusal ?? undefined, config: 'config' in loaded ? loaded.config : undefined };
}

async function siteTimeZoneOrRefusal(
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<{ timeZone: string } | { refusal: CancelEnrollmentVisitsResult }> {
  try {
    return { timeZone: await getSiteTimeZone(client, cache) };
  } catch (error: unknown) {
    return {
      refusal: {
        success: false,
        cancelled: [],
        rejected: [{ visitId: -1, reason: `site timezone unavailable: ${errorMessage(error, 'unknown error')}` }],
        message: 'Could not determine the site timezone; no visits were cancelled.',
      },
    };
  }
}

async function readCancellationRows(
  client: IMindbodyClient,
  cache: SimpleCache,
  clientId: string,
  visitIds: number[],
  start: string,
  end: string
): Promise<{ rows: any[]; classes: Map<number, any> } | { refusal: CancelEnrollmentVisitsResult }> {
  try {
    const rows = await fetchClientSchedule(client, clientId, start, end);
    const wanted = rows.filter((row) => visitIds.includes(Number(row?.Id)) && Number(row?.ClassId) > 0);
    const classes = await lookupClasses(
      client,
      wanted.map((row) => Number(row.ClassId)),
      `${start}T00:00:00`,
      `${end}T23:59:59`
    );
    return { rows, classes };
  } catch (error: unknown) {
    return {
      refusal: {
        success: false,
        cancelled: [],
        rejected: [{ visitId: -1, reason: `visit lookup failed: ${errorMessage(error, 'unknown error')}` }],
        message: 'Could not verify the visits; no visits were cancelled.',
      },
    };
  }
}

function verifyVisits(
  visitIds: number[],
  rows: any[],
  clientId: string,
  classes: Map<number, any>,
  timeZone: string,
  lateConfig?: LateCancelConfig
): { rejected: CancelEnrollmentVisitsResult['rejected']; verified: Map<number, any> } {
  const rejected: CancelEnrollmentVisitsResult['rejected'] = [];
  const verified = new Map<number, any>();
  const nowMs = Date.now();
  for (const id of visitIds) {
    const matches = rows.filter((row) => Number(row?.Id) === id);
    const reason = visitRejectionReason(matches, clientId, classes, nowMs, timeZone, lateConfig);
    if (reason) rejected.push({ visitId: id, reason });
    else verified.set(id, matches[0]);
  }
  return { rejected, verified };
}

function cancelledVisit(id: number, row: any, classes: Map<number, any>): CancelEnrollmentVisitsResult['cancelled'][number] {
  return {
    visitId: id,
    classId: Number(row.ClassId),
    classScheduleId: Number(classes.get(Number(row.ClassId))?.ClassScheduleId),
    startDateTime: row.StartDateTime,
  };
}

async function executeVisitCancellations(
  client: IMindbodyClient,
  cache: SimpleCache,
  clientId: string,
  visitIds: number[],
  verified: Map<number, any>,
  classes: Map<number, any>,
  lateCancel?: boolean,
  sendEmail?: boolean
): Promise<{ cancelled: CancelEnrollmentVisitsResult['cancelled'] } | { failure: CancelEnrollmentVisitsResult }> {
  const cancelled: CancelEnrollmentVisitsResult['cancelled'] = [];
  for (const id of visitIds) {
    const row = verified.get(id);
    try {
      await client.post<any>('/class/removeclientfromclass', {
        ClientId: clientId,
        ClassId: Number(row.ClassId),
        VisitId: id,
        LateCancel: lateCancel ?? false,
        SendEmail: sendEmail ?? false,
        Test: false,
      });
      cancelled.push(cancelledVisit(id, row, classes));
    } catch (error: unknown) {
      const notAttempted = visitIds.slice(cancelled.length + 1);
      cache.clear();
      return {
        failure: {
          success: false,
          cancelled,
          rejected: [{ visitId: id, reason: errorMessage(error, 'cancellation failed') }],
          message:
            `Cancelled ${cancelled.length} of ${visitIds.length} before visit ${id} failed; stopped.` +
            (notAttempted.length > 0 ? ` Not attempted: ${notAttempted.join(', ')}.` : ''),
        },
      };
    }
  }
  return { cancelled };
}

export async function cancelEnrollmentVisitsTool(
  clientId: string,
  visitIds: number[],
  lateCancel?: boolean,
  sendEmail?: boolean,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<CancelEnrollmentVisitsResult> {
  const shapeErrors = validateCancellationRequest(clientId, visitIds, { lateCancel, sendEmail });
  if (shapeErrors.length > 0) {
    return { success: false, cancelled: [], rejected: shapeErrors, message: 'Request rejected; no visits were cancelled.' };
  }

  const setup = lateCancelSetup(lateCancel);
  if (setup.refusal) {
    return {
      success: false,
      cancelled: [],
      rejected: [{ visitId: -1, reason: setup.refusal }],
      message: 'Late-cancel window unknown; no visits were cancelled.',
    };
  }

  const zone = await siteTimeZoneOrRefusal(client, cache);
  if ('refusal' in zone) return zone.refusal;

  const now = new Date();
  const start = siteDateString(now, zone.timeZone);
  const end = siteDateStringPlusDays(now, zone.timeZone, CANCELLATION_LOOKUP_WINDOW_DAYS);

  const read = await readCancellationRows(client, cache, clientId, visitIds, start, end);
  if ('refusal' in read) return read.refusal;

  const { rejected, verified } = verifyVisits(visitIds, read.rows, clientId, read.classes, zone.timeZone, setup.config);
  if (rejected.length > 0) {
    return {
      success: false,
      cancelled: [],
      rejected,
      message: `${rejected.length} of ${visitIds.length} visit(s) failed verification; none were cancelled (all-or-nothing).`,
    };
  }

  const execution = await executeVisitCancellations(client, cache, clientId, visitIds, verified, read.classes, lateCancel, sendEmail);
  if ('failure' in execution) return execution.failure;

  cache.clear();
  return {
    success: true,
    cancelled: execution.cancelled,
    rejected: [],
    message: `Cancelled ${execution.cancelled.length} enrollment session(s)${lateCancel ? ' as late cancellations' : ''}.`,
  };
}
