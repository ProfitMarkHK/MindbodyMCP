import { DEFAULT_PAGE_SIZE, LONG_READ_PAGES_AHEAD, fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { nonBooleanFlagRefusal } from '../utils/booleanFlags.js';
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

function joinedName(first?: string, last?: string): string {
  return `${first || ''} ${last || ''}`.trim();
}

function appointmentStaffName(staff: any): string | undefined {
  const displayName = typeof staff?.DisplayName === 'string' ? staff.DisplayName.trim() : '';
  if (displayName !== '') return displayName;
  const first = typeof staff?.FirstName === 'string' ? staff.FirstName.trim() : '';
  const last = typeof staff?.LastName === 'string' ? staff.LastName.trim() : '';
  const joined = joinedName(first, last);
  return joined === '' ? undefined : joined;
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
    clientServiceId?: number;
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
    'Appointments',
    DEFAULT_PAGE_SIZE,
    { pagesAhead: LONG_READ_PAGES_AHEAD }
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
    clientServiceId: apt.ClientServiceId || undefined,
    resources: apt.Resources?.map((r: any) => ({ id: r.Id, name: r.Name })),
  }));

  return {
    appointments,
    totalAppointments: totalResults || appointments.length,
  };
}

export interface StaffAppointmentCount {
  staffId: number;
  staffName?: string;
  total: number;
  byStatus: Record<string, number>;
}

export async function getStaffAppointmentCountsTool(
  ...args: Parameters<typeof getStaffAppointmentsTool>
): Promise<{ totalAppointments: number; byStaff: StaffAppointmentCount[] }> {
  const { appointments } = await getStaffAppointmentsTool(...args);
  const byStaff = new Map<number, StaffAppointmentCount>();
  for (const { staffId, staffName, status } of appointments) {
    const row = byStaff.get(staffId) ?? { staffId, staffName, total: 0, byStatus: {} };
    row.total += 1;
    row.byStatus[status] = (row.byStatus[status] ?? 0) + 1;
    byStaff.set(staffId, row);
  }
  return {
    totalAppointments: appointments.length,
    byStaff: [...byStaff.values()].sort((a, b) => b.total - a.total || a.staffId - b.staffId),
  };
}

function appointmentFlagRefusal(test?: boolean, sendEmail?: boolean, applyPayment?: boolean): string | null {
  return nonBooleanFlagRefusal({ test, sendEmail, applyPayment }) ?? dryRunOptionRefusal(test, sendEmail, applyPayment);
}

function dryRunOptionRefusal(test?: boolean, sendEmail?: boolean, applyPayment?: boolean): string | null {
  if (test === true && sendEmail === true) return 'test cannot be combined with sendEmail: a dry run must not email a client';
  if (test === true && applyPayment === true) return 'test cannot be combined with applyPayment: a dry run must not apply a payment';
  return null;
}

function hasAppointmentDetails(appointment: any): boolean {
  return Number.isInteger(appointment?.Id) && appointment.Id > 0;
}

const BOOKED_WITHOUT_DETAILS_MESSAGE =
  'Mindbody accepted the booking request but sent no appointment details. ' +
  'Do not repeat the booking yet: that could book the client twice. ' +
  'First look the appointment up with getStaffAppointments, using the clientId and the booking date as startDate and endDate.';

function bookedAppointmentSummary(appointment: any): {
  id: number;
  status: string;
  startDateTime: string;
  endDateTime: string;
  duration: number;
  staffName?: string;
  sessionTypeId: number;
  locationId: number;
} {
  return {
    id: appointment.Id,
    status: appointment.Status,
    startDateTime: appointment.StartDateTime,
    endDateTime: appointment.EndDateTime,
    duration: appointment.Duration,
    staffName: appointmentStaffName(appointment.Staff),
    sessionTypeId: appointment.SessionTypeId,
    locationId: appointment.LocationId,
  };
}

function bookingResult(response: any): {
  success: true;
  appointment?: ReturnType<typeof bookedAppointmentSummary>;
  message: string;
} {
  const appointment = response?.Appointment;
  if (!hasAppointmentDetails(appointment)) {
    return { success: true, message: BOOKED_WITHOUT_DETAILS_MESSAGE };
  }
  return {
    success: true,
    appointment: bookedAppointmentSummary(appointment),
    message: response.Message || 'Appointment booked successfully',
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
  const flagRefusal = nonBooleanFlagRefusal({ staffRequested }) ?? appointmentFlagRefusal(test, sendEmail, applyPayment);
  if (flagRefusal) return { success: false, message: flagRefusal };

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

    return bookingResult(response);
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

interface UpdateIntent {
  execute?: UpdateAppointmentExecute;
  applyPayment: boolean;
  reschedule: boolean;
  sessionTypeChange: boolean;
}

function requestedAppointmentActions(request: UpdateIntent): AppointmentAction[] {
  const actions: AppointmentAction[] = ['details'];
  if (request.execute !== undefined) actions.push(request.execute);
  if (request.applyPayment) actions.push('applyPayment');
  if (request.reschedule) actions.push('reschedule');
  if (request.sessionTypeChange) actions.push('sessionType');
  return actions;
}

function startedAppointmentRefusal(row: any, request: UpdateIntent, nowMs: number, timeZone: string): string | null {
  if (request.execute === undefined || !EXECUTIONS_NEEDING_A_STARTED_APPOINTMENT.has(request.execute)) return null;
  const startMs = siteLocalToEpochMs(row.StartDateTime, timeZone);
  if (Number.isNaN(startMs)) return 'appointment start time could not be parsed';
  if (startMs > nowMs) {
    return `execute ${request.execute} needs the appointment to have started; it starts at ${row.StartDateTime} site time`;
  }
  return null;
}

function updateRejectionReason(row: any, request: UpdateIntent, nowMs: number, timeZone: string): string | null {
  for (const action of requestedAppointmentActions(request)) {
    const refusal = appointmentRefusal(row?.Status, action);
    if (refusal) return refusal;
  }
  return startedAppointmentRefusal(row, request, nowMs, timeZone);
}

function updateIdentityRefusal(clientId: unknown, appointmentId: unknown): UpdateAppointmentResult | null {
  if (typeof clientId !== 'string' || clientId.trim() === '') {
    return updateRefusal(-1, 'clientId must be a non-empty string');
  }
  if (typeof appointmentId !== 'number' || !Number.isInteger(appointmentId) || appointmentId <= 0) {
    return updateRefusal(-1, `appointment id ${JSON.stringify(appointmentId)} is not a positive integer`);
  }
  return null;
}

function executeValueRefusal(execute?: UpdateAppointmentExecute): UpdateAppointmentResult | null {
  if (execute === undefined || (UPDATE_APPOINTMENT_EXECUTE_VALUES as readonly string[]).includes(execute)) return null;
  const value = String(execute);
  const isCancel = value.toLowerCase() === 'cancel' || value.toLowerCase() === 'latecancel';
  return updateRefusal(
    -1,
    isCancel
      ? 'updateAppointment does not cancel appointments. Use cancelAppointments, which verifies the client, timing and status before cancelling.'
      : `Unsupported execute value "${value}". Allowed: ${UPDATE_APPOINTMENT_EXECUTE_VALUES.join(', ')}. To cancel, use cancelAppointments.`
  );
}

function sessionTypeIdRefusal(sessionTypeId?: number): UpdateAppointmentResult | null {
  if (sessionTypeId === undefined) return null;
  if (typeof sessionTypeId !== 'number' || !Number.isInteger(sessionTypeId) || sessionTypeId <= 0) {
    return updateRefusal(-1, `sessionTypeId ${JSON.stringify(sessionTypeId)} is not a positive integer`);
  }
  return null;
}

function updateOptionRefusal(
  applyPayment: boolean | undefined,
  reschedule: boolean,
  sessionTypeId?: number,
  test?: boolean,
  sendEmail?: boolean
): UpdateAppointmentResult | null {
  const flagRefusal = nonBooleanFlagRefusal({ test, sendEmail, applyPayment });
  if (flagRefusal) return updateRefusal(-1, flagRefusal);
  if (applyPayment === true && reschedule) {
    return updateRefusal(
      -1,
      'applyPayment cannot be combined with a reschedule; move the appointment first, then apply the payment in a second call'
    );
  }
  const dryRunRefusal = dryRunOptionRefusal(test, sendEmail, applyPayment);
  if (dryRunRefusal) return updateRefusal(-1, dryRunRefusal);
  const sessionRefusal = sessionTypeIdRefusal(sessionTypeId);
  if (sessionRefusal) return sessionRefusal;
  return null;
}

async function verifiedUpdateRow(
  client: IMindbodyClient,
  cache: SimpleCache,
  clientId: string,
  appointmentId: number,
  intent: UpdateIntent
): Promise<{ row: any } | { refusal: UpdateAppointmentResult }> {
  const lookup = await lookupAppointmentsForClient(client, cache, clientId, [appointmentId], UPDATE_LOOKBACK_DAYS);
  if (!lookup.ok) return { refusal: updateRefusal(-1, lookup.reason) };

  const owned = ownedAppointmentRow(lookup.rows, appointmentId, clientId);
  if ('reason' in owned) return { refusal: updateRefusal(appointmentId, owned.reason) };

  const reason = updateRejectionReason(owned.row, intent, Date.now(), lookup.timeZone);
  if (reason) return { refusal: updateRefusal(appointmentId, reason) };
  return { row: owned.row };
}

function updatedStaffName(staff: any): string {
  return staff?.Name || joinedName(staff?.FirstName, staff?.LastName) || '';
}

function updatedAppointmentSummary(appointment: any): NonNullable<UpdateAppointmentResult['appointment']> {
  return {
    id: appointment.Id,
    status: appointment.Status,
    startDateTime: appointment.StartDateTime,
    endDateTime: appointment.EndDateTime,
    staffName: updatedStaffName(appointment.Staff),
    sessionTypeId: appointment.SessionTypeId,
  };
}

const UPDATED_WITHOUT_DETAILS_MESSAGE =
  'Mindbody accepted the update request but sent no appointment details. ' +
  'Do not repeat the update yet: it may already be applied. ' +
  'First look the appointment up with getStaffAppointments, using the clientId, the appointmentId in appointmentIds, ' +
  'and a startDate and endDate that cover its date before and after the update.';

function updateResult(response: any): UpdateAppointmentResult {
  const appointment = response?.Appointment;
  if (!hasAppointmentDetails(appointment)) {
    return { success: true, rejected: [], message: UPDATED_WITHOUT_DETAILS_MESSAGE };
  }
  return {
    success: true,
    appointment: updatedAppointmentSummary(appointment),
    rejected: [],
    message: 'Appointment updated successfully',
  };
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
  const identityRefusal = updateIdentityRefusal(clientId, appointmentId);
  if (identityRefusal) return identityRefusal;

  const executeRefusal = executeValueRefusal(execute);
  if (executeRefusal) return executeRefusal;

  const reschedule = startDateTime !== undefined || endDateTime !== undefined;
  const optionRefusal = updateOptionRefusal(applyPayment, reschedule, sessionTypeId, test, sendEmail);
  if (optionRefusal) return optionRefusal;

  const intent: UpdateIntent = {
    execute,
    applyPayment: applyPayment === true,
    reschedule,
    sessionTypeChange: sessionTypeId !== undefined,
  };
  const verified = await verifiedUpdateRow(client, cache, clientId, appointmentId, intent);
  if ('refusal' in verified) return verified.refusal;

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

    return updateResult(response);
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
    const rejection = appointmentIdRejection(id, seen);
    if (rejection) rejected.push(rejection);
  }
  return rejected;
}

function appointmentIdRejection(id: unknown, seen: Set<number>): { id: number; reason: string } | null {
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
    return {
      id: typeof id === 'number' && Number.isFinite(id) ? id : -1,
      reason: `appointment id ${JSON.stringify(id)} is not a positive integer`,
    };
  }
  if (seen.has(id)) return { id, reason: 'duplicate appointment id in request' };
  seen.add(id);
  return null;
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

function lookupRefusalMessage(lookup: OwnershipLookup): string {
  return lookup.kind === 'site timezone'
    ? 'Could not determine the site timezone; no appointments were cancelled.'
    : 'Could not verify the appointments; no appointments were cancelled.';
}

function lateCancelSetup(lateCancel?: boolean): { refusal?: string; config?: LateCancelConfig } {
  if (!lateCancel) return {};
  const loaded = lateCancelConfig();
  const refusal = lateCancelConfigRefusal(loaded);
  return { refusal: refusal ?? undefined, config: 'config' in loaded ? loaded.config : undefined };
}

function cancellationOptionRefusal(test?: boolean, lateCancel?: boolean, sendEmail?: boolean): string | null {
  const flagRefusal = nonBooleanFlagRefusal({ test, lateCancel, sendEmail });
  if (flagRefusal) return flagRefusal;
  if (test === true && lateCancel === true) return 'test cannot be combined with lateCancel: a dry run must not forfeit a service';
  if (test === true && sendEmail === true) return 'test cannot be combined with sendEmail: a dry run must not email a client';
  return null;
}

function verifyCancellations(
  appointmentIds: number[],
  rows: any[],
  clientId: string,
  timeZone: string,
  lateConfig?: LateCancelConfig
): { rejected: Array<{ id: number; reason: string }>; verified: Map<number, any> } {
  const rejected: Array<{ id: number; reason: string }> = [];
  const verified = new Map<number, any>();
  const nowMs = Date.now();
  for (const id of appointmentIds) {
    const owned = ownedAppointmentRow(rows, id, clientId);
    if ('reason' in owned) {
      rejected.push({ id, reason: owned.reason });
      continue;
    }
    const reason = cancellationRejectionReason(owned.row, nowMs, timeZone, lateConfig);
    if (reason) rejected.push({ id, reason });
    else verified.set(id, owned.row);
  }
  return { rejected, verified };
}

function cancellationFailure(
  id: number,
  cancelled: CancelAppointmentsResult['cancelled'],
  appointmentIds: number[],
  test: boolean | undefined,
  error: unknown
): CancelAppointmentsResult {
  const notAttempted = appointmentIds.slice(cancelled.length + 1);
  const notAttemptedNote = notAttempted.length > 0 ? ` Not attempted: ${notAttempted.join(', ')}.` : '';
  const message = test === true
    ? `Dry run validated ${cancelled.length} of ${appointmentIds.length} before appointment ${id} failed; nothing was saved.${notAttemptedNote}`
    : `Cancelled ${cancelled.length} of ${appointmentIds.length} before appointment ${id} failed; stopped.${notAttemptedNote}`;
  return {
    success: false,
    cancelled: test === true ? [] : cancelled,
    rejected: [{ id, reason: errorMessage(error, 'cancellation failed') }],
    message,
  };
}

async function executeCancellations(
  client: IMindbodyClient,
  appointmentIds: number[],
  verified: Map<number, any>,
  lateCancel?: boolean,
  sendEmail?: boolean,
  test?: boolean
): Promise<{ cancelled: CancelAppointmentsResult['cancelled'] } | { failure: CancelAppointmentsResult }> {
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
      return { failure: cancellationFailure(id, cancelled, appointmentIds, test, error) };
    }
  }
  return { cancelled };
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

  const optionRefusal = cancellationOptionRefusal(test, lateCancel, sendEmail);
  if (optionRefusal) {
    return {
      success: false,
      cancelled: [],
      rejected: [{ id: -1, reason: optionRefusal }],
      message: 'Request rejected; no appointments were cancelled.',
    };
  }

  const setup = lateCancelSetup(lateCancel);
  if (setup.refusal) {
    return {
      success: false,
      cancelled: [],
      rejected: [{ id: -1, reason: setup.refusal }],
      message: 'Late-cancel window unknown; no appointments were cancelled.',
    };
  }

  const lookup = await lookupAppointmentsForClient(client, cache, clientId, appointmentIds, 0);
  if (!lookup.ok) {
    return {
      success: false,
      cancelled: [],
      rejected: [{ id: -1, reason: lookup.reason }],
      message: lookupRefusalMessage(lookup),
    };
  }

  const { rejected, verified } = verifyCancellations(appointmentIds, lookup.rows, clientId, lookup.timeZone, setup.config);

  if (rejected.length > 0) {
    return {
      success: false,
      cancelled: [],
      rejected,
      message: `${rejected.length} of ${appointmentIds.length} appointment(s) failed verification; none were cancelled (all-or-nothing).`,
    };
  }

  const execution = await executeCancellations(client, appointmentIds, verified, lateCancel, sendEmail, test);
  if ('failure' in execution) return execution.failure;
  return cancellationOutcome(execution.cancelled, lateCancel, test);
}

function cancellationOutcome(
  cancelled: CancelAppointmentsResult['cancelled'],
  lateCancel?: boolean,
  test?: boolean
): CancelAppointmentsResult {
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

function firstNonEmptyString(...values: Array<string | undefined>): string {
  const found = values.find((value) => value !== undefined && value !== '');
  return found ?? '';
}

function bookableStaff(item: any): { staffId: number; staffName: string } {
  const staff = item.Staff;
  return {
    staffId: item.StaffId ?? staff?.Id,
    staffName: firstNonEmptyString(staff?.Name, joinedName(staff?.FirstName, staff?.LastName)),
  };
}

function bookableSessionType(item: any): { sessionTypeId: number; sessionTypeName: string } {
  const sessionType = item.SessionType;
  return {
    sessionTypeId: item.SessionTypeId ?? sessionType?.Id,
    sessionTypeName: firstNonEmptyString(sessionType?.Name, item.SessionTypeName),
  };
}

function bookableLocation(item: any): { locationId: number; locationName: string } {
  const location = item.Location;
  return {
    locationId: item.LocationId ?? location?.Id,
    locationName: firstNonEmptyString(location?.Name, item.LocationName),
  };
}

function bookableItem(item: any): {
  scheduledItemId: number;
  staffId: number;
  staffName: string;
  sessionTypeId: number;
  sessionTypeName: string;
  locationId: number;
  locationName: string;
  startDateTime: string;
  endDateTime: string;
  bookableEndDateTime?: string;
} {
  return {
    scheduledItemId: item.ScheduledItemId ?? item.Id ?? item.ScheduledId,
    ...bookableStaff(item),
    ...bookableSessionType(item),
    ...bookableLocation(item),
    startDateTime: item.StartDateTime ?? item.StartTime,
    endDateTime: item.EndDateTime ?? item.EndTime,
    bookableEndDateTime: item.BookableEndDateTime,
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
    bookableEndDateTime?: string;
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

  const bookableItems = bookableRaw.map(bookableItem);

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
  const { items: scheduleRows } = await fetchAllPages<any>(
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
    totalItems: appointments.length + availabilities.length + unavailabilities.length,
  };
}