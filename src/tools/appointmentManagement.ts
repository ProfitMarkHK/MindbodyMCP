import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { errorMessage } from '../utils/errors.js';
import { locationNames, sessionTypeNames } from './lookups.js';
import { appointmentRefusal, type AppointmentAction } from './appointmentStatus.js';
import {
  getSiteTimeZone,
  siteDateStringPlusDays,
  siteLocalToEpochMs,
  withDefaultDates,
} from '../utils/siteTime.js';
import { lateCancelConfig, lateCancelConfigRefusal, lateCancelRefusalFor, positiveIdOrUndefined, type LateCancelConfig } from '../utils/lateCancel.js';

function appointmentStaffName(staff: any): string | undefined {
  const displayName = typeof staff?.DisplayName === 'string' ? staff.DisplayName.trim() : '';
  if (displayName !== '') return displayName;
  const first = typeof staff?.FirstName === 'string' ? staff.FirstName.trim() : '';
  const last = typeof staff?.LastName === 'string' ? staff.LastName.trim() : '';
  const joined = `${first} ${last}`.trim();
  return joined === '' ? undefined : joined;
}

function isPresentButNotBoolean(value: unknown): boolean {
  return value !== undefined && typeof value !== 'boolean';
}

async function namesIfAnyRowHasId(
  rows: any[],
  idField: string,
  load: () => Promise<Map<number, string>>
): Promise<Map<number, string>> {
  const needed = rows.some((row) => {
    const id = row?.[idField];
    return typeof id === 'number' && Number.isFinite(id);
  });
  return needed ? load() : new Map<number, string>();
}

export async function getStaffAppointmentsTool(
  staffIds: number[],
  locationIds?: number[],
  startDate?: string,
  endDate?: string,
  appointmentIds?: number[],
  clientId?: string,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  appointments: Array<{
    id: number;
    status: string;
    staffId: number;
    staffName?: string;
    sessionTypeId: number;
    sessionTypeName?: string;
    locationId: number;
    locationName?: string;
    startDateTime: string;
    endDateTime: string;
    clientId?: string;
    notes?: string;
    staffRequested: boolean;
    providerId?: string;
    duration: number;
    confirmed: boolean;
    firstAppointment: boolean;
    resources?: Array<{ id: number; name: string }>;
  }>;
  totalAppointments: number;
}> {
  const dates = await withDefaultDates(startDate, endDate, 7, client, cache);
  const { items: appointmentRows, totalResults } = await fetchAllPages<any>(
    client,
    '/appointment/staffappointments',
    {
      StaffIds: staffIds,
      LocationIds: locationIds,
      StartDate: dates.start,
      EndDate: dates.end,
      AppointmentIds: appointmentIds,
      ClientId: clientId,
    },
    'Appointments'
  );

  const [sessionTypes, locations] = await Promise.all([
    namesIfAnyRowHasId(appointmentRows, 'SessionTypeId', () => sessionTypeNames(client, cache)),
    namesIfAnyRowHasId(appointmentRows, 'LocationId', () => locationNames(client, cache)),
  ]);

  const appointments = appointmentRows.map((apt: any) => ({
    id: apt.Id,
    status: apt.Status,
    staffId: apt.StaffId ?? apt.Staff?.Id,
    staffName: appointmentStaffName(apt.Staff),
    sessionTypeId: apt.SessionTypeId,
    sessionTypeName: sessionTypes.get(apt.SessionTypeId),
    locationId: apt.LocationId,
    locationName: locations.get(apt.LocationId),
    startDateTime: apt.StartDateTime,
    endDateTime: apt.EndDateTime,
    clientId: apt.ClientId,
    notes: apt.Notes,
    staffRequested: apt.StaffRequested,
    providerId: apt.ProviderId,
    duration: apt.Duration,
    confirmed: apt.Status === 'Confirmed',
    firstAppointment: apt.FirstAppointment,
    resources: apt.Resources?.map((r: any) => ({ id: r.Id, name: r.Name })),
  }));

  return {
    appointments,
    totalAppointments: totalResults || appointments.length,
  };
}

export async function addAppointmentTool(
  clientId: string,
  staffId: number,
  locationId: number,
  sessionTypeId: number,
  startDateTime: string,
  resourceIds?: number[],
  notes?: string,
  staffRequested?: boolean,
  _ignoredExecutePayment?: boolean,
  sendEmail?: boolean,
  applyPayment?: boolean,
  test?: boolean,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  success: boolean;
  dryRun?: boolean;
  appointment?: {
    id: number;
    status: string;
    startDateTime: string;
    endDateTime: string;
    duration: number;
    staffName?: string;
    sessionTypeId: number;
    locationId: number;
  };
  message: string;
}> {
  if (isPresentButNotBoolean(test)) {
    return { success: false, message: `test ${JSON.stringify(test)} is not a boolean` };
  }
  if (test === true && sendEmail === true) {
    return { success: false, message: 'test cannot be combined with sendEmail: a dry run must not email a client' };
  }
  if (test === true && applyPayment === true) {
    return { success: false, message: 'test cannot be combined with applyPayment: a dry run must not apply a payment' };
  }

  try {
    const response = await client.post<any>('/appointment/addappointment', {
      ClientId: clientId,
      StaffId: staffId,
      LocationId: locationId,
      SessionTypeId: sessionTypeId,
      StartDateTime: startDateTime,
      ResourceIds: resourceIds,
      Notes: notes,
      StaffRequested: staffRequested,
      SendEmail: sendEmail,
      ApplyPayment: applyPayment,
      ...(test === true ? { Test: true } : {}),
    });

    if (test === true) {
      return {
        success: true,
        dryRun: true,
        message: 'Dry run: Mindbody validated the appointment and saved nothing. Repeat the call without test to book it.',
      };
    }

    return {
      success: true,
      appointment: {
        id: response.Appointment.Id,
        status: response.Appointment.Status,
        startDateTime: response.Appointment.StartDateTime,
        endDateTime: response.Appointment.EndDateTime,
        duration: response.Appointment.Duration,
        staffName: appointmentStaffName(response.Appointment.Staff),
        sessionTypeId: response.Appointment.SessionTypeId,
        locationId: response.Appointment.LocationId,
      },
      message: response.Message || 'Appointment booked successfully',
    };
  } catch (error: unknown) {
    return {
      success: false,
      message: errorMessage(error, 'Failed to book appointment'),
    };
  }
}

export const OWNERSHIP_LOOKBACK_DAYS = 365;
const OWNERSHIP_LOOKAHEAD_DAYS = 365 * 2;

const NOT_FOUND_FOR_CLIENT = 'not found for this client';
const AMBIGUOUS_LOOKUP = 'appointment returned more than once by lookup; refusing ambiguous data';

interface OwnershipLookup {
  ok: boolean;
  timeZone?: string;
  rows?: any[];
  kind?: 'site timezone' | 'lookup';
  reason?: string;
}

export async function lookupAppointmentsForClient(
  client: IMindbodyClient,
  cache: SimpleCache,
  clientId: string,
  appointmentIds: number[],
  lookbackDays: number
): Promise<OwnershipLookup> {
  let timeZone: string;
  try {
    timeZone = await getSiteTimeZone(client, cache);
  } catch (error: unknown) {
    return {
      ok: false,
      kind: 'site timezone',
      reason: `site timezone unavailable: ${errorMessage(error, 'unknown error')}`,
    };
  }

  const now = new Date();
  try {
    const { items: rows } = await fetchAllPages<any>(
      client,
      '/appointment/staffappointments',
      {
        AppointmentIds: appointmentIds,
        ClientId: clientId,
        StartDate: siteDateStringPlusDays(now, timeZone, -lookbackDays),
        EndDate: siteDateStringPlusDays(now, timeZone, OWNERSHIP_LOOKAHEAD_DAYS),
      },
      'Appointments'
    );
    return { ok: true, timeZone, rows };
  } catch (error: unknown) {
    return {
      ok: false,
      kind: 'lookup',
      reason: `appointment lookup failed: ${errorMessage(error, 'unknown error')}`,
    };
  }
}

export function ownedAppointmentRow(
  rows: any[],
  appointmentId: number,
  clientId: string
): { row: any } | { reason: string } {
  const matches = rows.filter((row) => Number(row?.Id) === appointmentId);
  if (matches.length === 0) return { reason: NOT_FOUND_FOR_CLIENT };
  if (matches.length > 1) return { reason: AMBIGUOUS_LOOKUP };

  const row = matches[0];
  const rowClientId = row.ClientId ?? row.Client?.Id;
  if (rowClientId === undefined || rowClientId === null || String(rowClientId) !== clientId) {
    return { reason: NOT_FOUND_FOR_CLIENT };
  }
  return { row };
}

export const UPDATE_APPOINTMENT_EXECUTE_VALUES = [
  'confirm',
  'unconfirm',
  'arrive',
  'unarrive',
  'complete',
] as const;

export type UpdateAppointmentExecute = (typeof UPDATE_APPOINTMENT_EXECUTE_VALUES)[number];

const EXECUTIONS_NEEDING_A_STARTED_APPOINTMENT = new Set<UpdateAppointmentExecute>(['complete']);

const UPDATE_LOOKBACK_DAYS = 365;

export interface UpdateAppointmentResult {
  success: boolean;
  appointment?: {
    id: number;
    status: string;
    startDateTime: string;
    endDateTime: string;
    staffName: string;
    sessionTypeId?: number;
  };
  rejected: Array<{ id: number; reason: string }>;
  message: string;
  dryRun?: true;
}

function updateRefusal(id: number, reason: string): UpdateAppointmentResult {
  return {
    success: false,
    rejected: [{ id, reason }],
    message: `Rejected: ${reason}. The appointment was not updated.`,
  };
}

function updateRejectionReason(
  row: any,
  request: {
    execute?: UpdateAppointmentExecute;
    applyPayment: boolean;
    reschedule: boolean;
    sessionTypeChange: boolean;
  },
  nowMs: number,
  timeZone: string
): string | null {
  const actions: AppointmentAction[] = ['details'];
  if (request.execute !== undefined) actions.push(request.execute);
  if (request.applyPayment) actions.push('applyPayment');
  if (request.reschedule) actions.push('reschedule');
  if (request.sessionTypeChange) actions.push('sessionType');
  for (const action of actions) {
    const refusal = appointmentRefusal(row?.Status, action);
    if (refusal) return refusal;
  }

  if (request.execute !== undefined && EXECUTIONS_NEEDING_A_STARTED_APPOINTMENT.has(request.execute)) {
    const startMs = siteLocalToEpochMs(row.StartDateTime, timeZone);
    if (Number.isNaN(startMs)) return 'appointment start time could not be parsed';
    if (startMs > nowMs) {
      return `execute ${request.execute} needs the appointment to have started; it starts at ${row.StartDateTime} site time`;
    }
  }
  return null;
}

export async function updateAppointmentTool(
  clientId: string,
  appointmentId: number,
  staffId?: number,
  startDateTime?: string,
  endDateTime?: string,
  resourceIds?: number[],
  notes?: string,
  _ignoredExecutePayment?: boolean,
  sendEmail?: boolean,
  applyPayment?: boolean,
  execute?: UpdateAppointmentExecute,
  sessionTypeId?: number,
  test?: boolean,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<UpdateAppointmentResult> {
  if (typeof clientId !== 'string' || clientId.trim() === '') {
    return updateRefusal(-1, 'clientId must be a non-empty string');
  }
  if (typeof appointmentId !== 'number' || !Number.isInteger(appointmentId) || appointmentId <= 0) {
    return updateRefusal(-1, `appointment id ${JSON.stringify(appointmentId)} is not a positive integer`);
  }

  if (
    execute !== undefined &&
    !(UPDATE_APPOINTMENT_EXECUTE_VALUES as readonly string[]).includes(execute)
  ) {
    const value = String(execute);
    const isCancel = value.toLowerCase() === 'cancel' || value.toLowerCase() === 'latecancel';
    return updateRefusal(
      -1,
      isCancel
        ? 'updateAppointment does not cancel appointments. Use cancelAppointments, which verifies the client, timing and status before cancelling.'
        : `Unsupported execute value "${value}". Allowed: ${UPDATE_APPOINTMENT_EXECUTE_VALUES.join(', ')}. To cancel, use cancelAppointments.`
    );
  }

  const reschedule = startDateTime !== undefined || endDateTime !== undefined;
  if (applyPayment === true && reschedule) {
    return updateRefusal(
      -1,
      'applyPayment cannot be combined with a reschedule; move the appointment first, then apply the payment in a second call'
    );
  }

  if (
    sessionTypeId !== undefined &&
    (typeof sessionTypeId !== 'number' || !Number.isInteger(sessionTypeId) || sessionTypeId <= 0)
  ) {
    return updateRefusal(-1, `sessionTypeId ${JSON.stringify(sessionTypeId)} is not a positive integer`);
  }

  if (isPresentButNotBoolean(test)) {
    return updateRefusal(-1, `test ${JSON.stringify(test)} is not a boolean`);
  }

  const lookup = await lookupAppointmentsForClient(
    client,
    cache,
    clientId,
    [appointmentId],
    UPDATE_LOOKBACK_DAYS
  );
  if (!lookup.ok) return updateRefusal(-1, lookup.reason);

  const owned = ownedAppointmentRow(lookup.rows, appointmentId, clientId);
  if ('reason' in owned) return updateRefusal(appointmentId, owned.reason);

  const reason = updateRejectionReason(
    owned.row,
    { execute, applyPayment: applyPayment === true, reschedule, sessionTypeChange: sessionTypeId !== undefined },
    Date.now(),
    lookup.timeZone
  );
  if (reason) return updateRefusal(appointmentId, reason);

  try {
    const response = await client.post<any>('/appointment/updateappointment', {
      AppointmentId: appointmentId,
      StaffId: staffId,
      SessionTypeId: sessionTypeId,
      StartDateTime: startDateTime,
      EndDateTime: endDateTime,
      ResourceIds: resourceIds,
      Notes: notes,
      Execute: execute,
      SendEmail: sendEmail,
      ApplyPayment: applyPayment,
      Test: test,
    });

    if (test === true) {
      return {
        success: true,
        dryRun: true,
        rejected: [],
        message: 'Dry run: Mindbody validated the update and saved nothing. Repeat the call without test to apply it.',
      };
    }

    return {
      success: true,
      appointment: {
        id: response.Appointment.Id,
        status: response.Appointment.Status,
        startDateTime: response.Appointment.StartDateTime,
        endDateTime: response.Appointment.EndDateTime,
        staffName: response.Appointment.Staff?.Name || `${response.Appointment.Staff?.FirstName || ''} ${response.Appointment.Staff?.LastName || ''}`.trim() || '',
        sessionTypeId: response.Appointment.SessionTypeId,
      },
      rejected: [],
      message: 'Appointment updated successfully',
    };
  } catch (error: unknown) {
    return {
      success: false,
      rejected: [],
      message: errorMessage(error, 'Failed to update appointment'),
    };
  }
}

export const MAX_CANCELLATIONS_PER_REQUEST = 3;

export interface CancelAppointmentsResult {
  success: boolean;
  dryRun?: boolean;
  cancelled: Array<{ id: number; status: string; startDateTime: string }>;
  rejected: Array<{ id: number; reason: string }>;
  message: string;
}

function validateCancellationRequest(
  clientId: unknown,
  appointmentIds: unknown
): Array<{ id: number; reason: string }> {
  if (typeof clientId !== 'string' || clientId.trim() === '') {
    return [{ id: -1, reason: 'clientId must be a non-empty string' }];
  }
  if (!Array.isArray(appointmentIds) || appointmentIds.length === 0) {
    return [{ id: -1, reason: 'appointmentIds must be a non-empty array' }];
  }
  if (appointmentIds.length > MAX_CANCELLATIONS_PER_REQUEST) {
    return [{
      id: -1,
      reason: `at most ${MAX_CANCELLATIONS_PER_REQUEST} appointments may be cancelled per request (got ${appointmentIds.length}); nothing was cancelled`,
    }];
  }

  const rejected: Array<{ id: number; reason: string }> = [];
  const seen = new Set<number>();
  for (const id of appointmentIds) {
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
      rejected.push({
        id: typeof id === 'number' && Number.isFinite(id) ? id : -1,
        reason: `appointment id ${JSON.stringify(id)} is not a positive integer`,
      });
    } else if (seen.has(id)) {
      rejected.push({ id, reason: 'duplicate appointment id in request' });
    } else {
      seen.add(id);
    }
  }
  return rejected;
}

function appointmentLateCancelContext(row: any): { programId?: number; sessionTypeId?: number } {
  return { programId: positiveIdOrUndefined(row.ProgramId), sessionTypeId: positiveIdOrUndefined(row.SessionTypeId) };
}

function cancellationRejectionReason(
  row: any,
  nowMs: number,
  timeZone: string,
  lateConfig?: LateCancelConfig
): string | null {
  const startMs = siteLocalToEpochMs(row.StartDateTime, timeZone);
  if (Number.isNaN(startMs)) return 'appointment start time could not be parsed';
  if (startMs <= nowMs) return 'appointment has already started or is in the past';

  const statusRefusal = appointmentRefusal(row.Status, 'cancel');
  if (statusRefusal) return statusRefusal;
  if (!lateConfig) return null;
  return lateCancelRefusalFor(appointmentLateCancelContext(row), lateConfig, startMs, nowMs);
}

export async function cancelAppointmentsTool(
  clientId: string,
  appointmentIds: number[],
  lateCancel?: boolean,
  sendEmail?: boolean,
  test?: boolean,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<CancelAppointmentsResult> {
  const shapeErrors = validateCancellationRequest(clientId, appointmentIds);
  if (shapeErrors.length > 0) {
    return {
      success: false,
      cancelled: [],
      rejected: shapeErrors,
      message: 'Request rejected; no appointments were cancelled.',
    };
  }

  if (isPresentButNotBoolean(test)) {
    return {
      success: false,
      cancelled: [],
      rejected: [{ id: -1, reason: `test ${JSON.stringify(test)} is not a boolean` }],
      message: 'Request rejected; no appointments were cancelled.',
    };
  }
  if (test === true && lateCancel === true) {
    return {
      success: false,
      cancelled: [],
      rejected: [{ id: -1, reason: 'test cannot be combined with lateCancel: a dry run must not forfeit a service' }],
      message: 'Request rejected; no appointments were cancelled.',
    };
  }
  if (test === true && sendEmail === true) {
    return {
      success: false,
      cancelled: [],
      rejected: [{ id: -1, reason: 'test cannot be combined with sendEmail: a dry run must not email a client' }],
      message: 'Request rejected; no appointments were cancelled.',
    };
  }

  const loaded = lateCancel ? lateCancelConfig() : undefined;
  const configRefusal = loaded ? lateCancelConfigRefusal(loaded) : null;
  const lateConfig = loaded && 'config' in loaded ? loaded.config : undefined;
  if (configRefusal) {
    return {
      success: false,
      cancelled: [],
      rejected: [{ id: -1, reason: configRefusal }],
      message: 'Late-cancel window unknown; no appointments were cancelled.',
    };
  }

  const lookup = await lookupAppointmentsForClient(client, cache, clientId, appointmentIds, 0);
  if (!lookup.ok) {
    return {
      success: false,
      cancelled: [],
      rejected: [{ id: -1, reason: lookup.reason }],
      message: lookup.kind === 'site timezone'
        ? 'Could not determine the site timezone; no appointments were cancelled.'
        : 'Could not verify the appointments; no appointments were cancelled.',
    };
  }

  const { timeZone, rows } = lookup;
  const rejected: Array<{ id: number; reason: string }> = [];
  const verified = new Map<number, any>();
  for (const id of appointmentIds) {
    const owned = ownedAppointmentRow(rows, id, clientId);
    if ('reason' in owned) {
      rejected.push({ id, reason: owned.reason });
      continue;
    }
    const reason = cancellationRejectionReason(owned.row, Date.now(), timeZone, lateConfig);
    if (reason) {
      rejected.push({ id, reason });
    } else {
      verified.set(id, owned.row);
    }
  }

  if (rejected.length > 0) {
    return {
      success: false,
      cancelled: [],
      rejected,
      message: `${rejected.length} of ${appointmentIds.length} appointment(s) failed verification; none were cancelled (all-or-nothing).`,
    };
  }

  const execute = lateCancel ? 'latecancel' : 'cancel';
  const cancelled: CancelAppointmentsResult['cancelled'] = [];
  for (const id of appointmentIds) {
    try {
      await client.post<any>('/appointment/updateappointment', {
        AppointmentId: id,
        Execute: execute,
        SendEmail: sendEmail ?? false,
        ...(test === true ? { Test: true } : {}),
      });
      const row = verified.get(id);
      cancelled.push({
        id,
        status: lateCancel ? 'LateCancelled' : 'Cancelled',
        startDateTime: row.StartDateTime,
      });
    } catch (error: unknown) {
      const notAttempted = appointmentIds.slice(cancelled.length + 1);
      return {
        success: false,
        cancelled: test === true ? [] : cancelled,
        rejected: [{ id, reason: errorMessage(error, 'cancellation failed') }],
        message: test === true
          ? `Dry run validated ${cancelled.length} of ${appointmentIds.length} before appointment ${id} failed; nothing was saved.` +
            (notAttempted.length > 0 ? ` Not attempted: ${notAttempted.join(', ')}.` : '')
          : `Cancelled ${cancelled.length} of ${appointmentIds.length} before appointment ${id} failed; stopped.` +
            (notAttempted.length > 0 ? ` Not attempted: ${notAttempted.join(', ')}.` : ''),
      };
    }
  }

  if (test === true) {
    return {
      success: true,
      dryRun: true,
      cancelled: [],
      rejected: [],
      message: 'Dry run: Mindbody validated the cancellation(s) and saved nothing. Repeat the call without test to cancel.',
    };
  }

  return {
    success: true,
    cancelled,
    rejected: [],
    message: `Cancelled ${cancelled.length} appointment(s)${lateCancel ? ' as late cancellations' : ''}.`,
  };
}

export async function getBookableItemsTool(
  sessionTypeIds: number[],
  locationIds?: number[],
  staffIds?: number[],
  startDate?: string,
  endDate?: string,
  appointmentId?: number,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  bookableItems: Array<{
    scheduledItemId: number;
    staffId: number;
    staffName: string;
    sessionTypeId: number;
    sessionTypeName: string;
    locationId: number;
    locationName: string;
    startDateTime: string;
    endDateTime: string;
    isAvailable: boolean;
    isSingleSessionBookable?: boolean;
  }>;
  totalItems: number;
}> {
  const dates = await withDefaultDates(startDate, endDate, 7, client, cache);
  const { items: bookableRaw, totalResults } = await fetchAllPages<any>(
    client,
    '/appointment/bookableitems',
    {
      SessionTypeIds: sessionTypeIds,
      LocationIds: locationIds,
      StaffIds: staffIds,
      StartDate: dates.start,
      EndDate: dates.end,
      AppointmentId: appointmentId,
    },
    'Availabilities'
  );

  const bookableItems = bookableRaw.map((item: any) => ({
    scheduledItemId: item.ScheduledItemId ?? item.Id ?? item.ScheduledId,
    staffId: item.StaffId ?? item.Staff?.Id,
    staffName: item.Staff?.Name || `${item.Staff?.FirstName || ''} ${item.Staff?.LastName || ''}`.trim() || '',
    sessionTypeId: item.SessionTypeId ?? item.SessionType?.Id,
    sessionTypeName: item.SessionType?.Name || item.SessionTypeName || '',
    locationId: item.LocationId ?? item.Location?.Id,
    locationName: item.Location?.Name || item.LocationName || '',
    startDateTime: item.StartDateTime ?? item.StartTime,
    endDateTime: item.EndDateTime ?? item.EndTime,
    isAvailable: item.IsAvailable ?? true,
    isSingleSessionBookable: item.IsSingleSessionBookable,
  }));

  return {
    bookableItems,
    totalItems: totalResults,
  };
}

export async function getActiveSessionTimesTool(
  scheduleType?: 'All' | 'Class' | 'Enrollment' | 'Appointment',
  sessionTypeIds?: number[],
  startTime?: string,
  endTime?: string,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  activeTimes: string[];
  bySessionType: Array<{ sessionTypeId: number; activeTimes: string[] }>;
  totalActiveTimes: number;
}> {
  const merged = new Map<unknown, Set<string>>();
  const { items: timeRows } = await fetchAllPages<unknown>(
    client,
    '/appointment/activesessiontimes',
    {
      ScheduleType: scheduleType || 'All',
      SessionTypeIds: sessionTypeIds,
      StartTime: startTime,
      EndTime: endTime,
    },
    'ActiveSessionTimes',
    undefined,
    {
      onPage: (page) => mergeSessionTypeTimes(merged, page),
    }
  );

  const activeTimes = toTimeStrings(timeRows);
  const bySessionType = [...merged].map(([sessionTypeId, times]) => ({
    sessionTypeId: sessionTypeId as number,
    activeTimes: [...times],
  }));

  return {
    activeTimes,
    bySessionType,
    totalActiveTimes: activeTimes.length,
  };
}

function mergeSessionTypeTimes(merged: Map<unknown, Set<string>>, page: any): void {
  const groups = Array.isArray(page?.SessionTypeActiveSessionTimes) ? page.SessionTypeActiveSessionTimes : [];
  for (const entry of groups) {
    const times = merged.get(entry?.SessionTypeId) ?? new Set<string>();
    for (const time of toTimeStrings(entry?.ActiveSessionTimes)) times.add(time);
    merged.set(entry?.SessionTypeId, times);
  }
}

function toTimeStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((time): time is string => typeof time === 'string') : [];
}

export async function getScheduleItemsTool(
  locationIds?: number[],
  staffIds?: number[],
  startDate?: string,
  endDate?: string,
  ignorePrepFinishTimes: boolean = false,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  appointments: Array<{
    id: number;
    status: string;
    staffId: number;
    staffName?: string;
    sessionTypeId: number;
    sessionTypeName?: string;
    locationId: number;
    locationName?: string;
    startDateTime: string;
    endDateTime: string;
  }>;
  availabilities: Array<{
    id: number;
    staffId: number;
    staffName?: string;
    startDateTime: string;
    endDateTime: string;
    bookableEndDateTime: string;
    prepTime: number;
    finishTime: number;
    isMasked: boolean;
    showPublic: boolean;
  }>;
  unavailabilities: Array<{
    id: number;
    staffId: number;
    staffName?: string;
    startDateTime: string;
    endDateTime: string;
    description: string;
  }>;
  totalItems: number;
}> {
  const dates = await withDefaultDates(startDate, endDate, 7, client, cache);
  const { items: scheduleRows, totalResults } = await fetchAllPages<any>(
    client,
    '/appointment/scheduleitems',
    {
      LocationIds: locationIds,
      StaffIds: staffIds,
      StartDate: dates.start,
      EndDate: dates.end,
      IgnorePrepFinishTimes: ignorePrepFinishTimes,
    },
    'StaffMembers'
  );

  const nestedAppointments = scheduleRows.flatMap((member: any) => member.Appointments ?? []);
  const [sessionTypes, locations] = await Promise.all([
    namesIfAnyRowHasId(nestedAppointments, 'SessionTypeId', () => sessionTypeNames(client, cache)),
    namesIfAnyRowHasId(nestedAppointments, 'LocationId', () => locationNames(client, cache)),
  ]);

  const appointments = scheduleRows.flatMap((member: any) =>
    (member.Appointments ?? []).map((apt: any) => ({
      id: apt.Id,
      status: apt.Status,
      staffId: member.Id,
      staffName: member.Name,
      sessionTypeId: apt.SessionTypeId,
      sessionTypeName: sessionTypes.get(apt.SessionTypeId),
      locationId: apt.LocationId,
      locationName: locations.get(apt.LocationId),
      startDateTime: apt.StartDateTime,
      endDateTime: apt.EndDateTime,
    }))
  );

  const availabilities = scheduleRows.flatMap((member: any) =>
    (member.Availabilities ?? []).map((slot: any) => ({
      id: slot.Id,
      staffId: member.Id,
      staffName: member.Name,
      startDateTime: slot.StartDateTime,
      endDateTime: slot.EndDateTime,
      bookableEndDateTime: slot.BookableEndDateTime,
      prepTime: slot.PrepTime,
      finishTime: slot.FinishTime,
      isMasked: slot.IsMasked,
      showPublic: slot.ShowPublic,
    }))
  );

  const unavailabilities = scheduleRows.flatMap((member: any) =>
    (member.Unavailabilities ?? []).map((block: any) => ({
      id: block.Id,
      staffId: member.Id,
      staffName: member.Name,
      startDateTime: block.StartDateTime,
      endDateTime: block.EndDateTime,
      description: block.Description,
    }))
  );

  return {
    appointments,
    availabilities,
    unavailabilities,
    totalItems: totalResults || appointments.length,
  };
}