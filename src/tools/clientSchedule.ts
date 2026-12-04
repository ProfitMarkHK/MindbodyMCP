import { mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { withDefaultDates } from '../utils/siteTime.js';
import { fetchClientSchedule, isEnrollmentClass, lookupClasses } from './enrollmentManagement.js';
import { nameFor } from './clientActivity.js';
import { locationNames, staffNames } from './lookups.js';
import { seatState, type SeatState } from './seatState.js';

export const DEFAULT_CLIENT_SCHEDULE_WINDOW_DAYS = 30;

export type ClientBookingKind = 'waitlist' | 'appointment' | 'enrollment' | 'class';

export interface ClientBooking {
  kind: ClientBookingKind;
  visitId: number;
  classId?: number;
  classScheduleId?: number;
  appointmentId?: number;
  appointmentStatus?: string;
  startDateTime: string;
  endDateTime: string;
  name?: string;
  staffId?: number;
  staffName?: string;
  locationId?: number;
  locationName?: string;
  serviceId?: number;
  serviceName?: string;
  productId?: number;
  programId?: number;
  programName?: string;
  sessionTypeId?: number;
  state?: SeatState;
  signedIn: boolean;
  lateCancelled: boolean;
  missed: boolean;
  isWaitlisted: boolean;
  waitlistEntryId?: number;
}

function positiveId(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function bookingKind(visit: any, cls: any): ClientBookingKind {
  if (visit?.WaitlistInfo?.WaitlistId != null) return 'waitlist';
  if (positiveId(visit?.AppointmentId) !== undefined) return 'appointment';
  if (cls && isEnrollmentClass(cls)) return 'enrollment';
  return 'class';
}

export async function getClientScheduleTool(
  clientId: string,
  startDate?: string,
  endDate?: string,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{ bookings: ClientBooking[]; totalBookings: number }> {
  const dates = await withDefaultDates(startDate, endDate, DEFAULT_CLIENT_SCHEDULE_WINDOW_DAYS, client, cache);
  const visits = await fetchClientSchedule(client, clientId, dates.start, dates.end);
  if (visits.length === 0) return { bookings: [], totalBookings: 0 };

  const classIds = visits.map((visit) => positiveId(visit?.ClassId)).filter((id): id is number => id !== undefined);
  const wantsLocations = visits.some((visit) => typeof visit?.LocationId === 'number');
  const wantsStaff = visits.some((visit) => typeof visit?.StaffId === 'number');
  const [classes, locations, staff] = await Promise.all([
    classIds.length > 0
      ? lookupClasses(client, classIds, `${dates.start}T00:00:00`, `${dates.end}T23:59:59`)
      : new Map<number, any>(),
    wantsLocations ? locationNames(client, cache) : new Map<number, string>(),
    wantsStaff ? staffNames(client, cache) : new Map<number, string>(),
  ]);

  const bookings = visits.map((visit): ClientBooking => {
    const classId = positiveId(visit?.ClassId);
    const appointmentId = positiveId(visit?.AppointmentId);
    const cls = classId === undefined ? undefined : classes.get(classId);
    const program = cls?.ClassDescription?.Program;
    const waitlistEntryId = optionalNumber(visit?.WaitlistInfo?.WaitlistId);
    const kind = bookingKind(visit, cls);
    return {
      kind,
      visitId: Number(visit?.Id),
      classId,
      classScheduleId: positiveId(cls?.ClassScheduleId),
      appointmentId,
      appointmentStatus: appointmentId === undefined ? undefined : visit?.AppointmentStatus ?? undefined,
      startDateTime: visit?.StartDateTime,
      endDateTime: visit?.EndDateTime,
      name: visit?.Name ?? undefined,
      staffId: optionalNumber(visit?.StaffId),
      staffName: nameFor(staff, visit?.StaffId),
      locationId: optionalNumber(visit?.LocationId),
      locationName: nameFor(locations, visit?.LocationId),
      serviceId: optionalNumber(visit?.ServiceId),
      serviceName: visit?.ServiceName ?? undefined,
      productId: optionalNumber(visit?.ProductId),
      programId: optionalNumber(program?.Id),
      programName: program?.Name ?? undefined,
      sessionTypeId: optionalNumber(cls?.ClassDescription?.SessionType?.Id),
      state: kind === 'appointment' ? undefined : seatState(visit),
      signedIn: Boolean(visit?.SignedIn),
      lateCancelled: Boolean(visit?.LateCancelled),
      missed: Boolean(visit?.Missed),
      isWaitlisted: waitlistEntryId !== undefined,
      waitlistEntryId,
    };
  });
  bookings.sort((a, b) => String(a.startDateTime).localeCompare(String(b.startDateTime)));

  return { bookings, totalBookings: bookings.length };
}
