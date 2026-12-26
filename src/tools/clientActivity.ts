import { fetchAllPages, mindbodyClient, type IMindbodyClient } from '../api/client.js';
import { UnknownWriteOutcomeError } from '../api/unknownWriteOutcomeError.js';
import { classCache, SimpleCache } from '../cache/index.js';
import { errorMessage } from '../utils/errors.js';
import { resolveReadTimeZone, siteLocalToEpochMs, withDefaultDates } from '../utils/siteTime.js';
import { AddArrivalResponse, Visit } from '../types/mindbody.js';
import { locationNames, staffNames } from './lookups.js';

const DEFAULT_VISIT_LOOKBACK_DAYS = -30;
const FIXED_ARRIVAL_SUCCESS_MESSAGE = 'Client checked in successfully';
const NO_ARRIVAL_ADDED_MESSAGE = 'Mindbody added no arrival. The client was not checked in.';
const ARRIVAL_OUTCOME_UNKNOWN_MESSAGE =
  'Mindbody did not say whether the arrival was added, so the outcome is unknown. ' +
  'Check in Mindbody whether the client was checked in before retrying.';
const ARRIVAL_REQUEST_LOST_MESSAGE =
  'The request failed after it may have reached Mindbody, so the outcome is unknown. ' +
  'Check in Mindbody whether the client was checked in before retrying.';

export function nameFor(index: Map<number, string>, id: unknown): string | undefined {
  return typeof id === 'number' && Number.isFinite(id) ? index.get(id) : undefined;
}

function rollupKeyOrSkip(name: string | undefined, id: unknown): string | undefined {
  if (name !== undefined) return name;
  return typeof id === 'number' && Number.isFinite(id) ? String(id) : undefined;
}

async function countNoShows(visits: Visit[], client: IMindbodyClient, cache: SimpleCache): Promise<number> {
  const unattended = visits.filter((visit) => !visit.SignedIn && !visit.LateCancelled);
  if (unattended.length === 0) return 0;
  const timeZone = await resolveReadTimeZone(client, cache);
  const nowMs = Date.now();
  const notYetStarted = unattended.filter((visit) => siteLocalToEpochMs(visit.StartDateTime, timeZone) > nowMs);
  return unattended.length - notYetStarted.length;
}

export async function getClientVisitsTool(
  clientId: string,
  startDate?: string,
  endDate?: string,
  client: IMindbodyClient = mindbodyClient,
  cache: SimpleCache = classCache
): Promise<{
  visits: Array<{
    id: number;
    classId: number;
    className: string;
    startTime: string;
    endTime: string;
    locationId?: number;
    location?: string;
    staffId?: number;
    instructor?: string;
    signedIn: boolean;
    webSignup: boolean;
    lateCancel: boolean;
    serviceId?: number;
    serviceName?: string;
  }>;
  totalVisits: number;
  summary: {
    totalAttended: number;
    totalNoShows: number;
    totalLateCancels: number;
    byLocation: Record<string, number>;
    byClassType: Record<string, number>;
    byInstructor: Record<string, number>;
  };
}> {
  const dates = await withDefaultDates(startDate, endDate, DEFAULT_VISIT_LOOKBACK_DAYS, client, cache);
  const { items: visitsRaw, totalResults } = await fetchAllPages<Visit>(
    client,
    '/client/clientvisits',
    {
      ClientId: clientId,
      StartDate: dates.start,
      EndDate: dates.end,
    },
    'Visits'
  );

  const anyVisitHasLocationId = visitsRaw.some((visit: Visit) => typeof visit?.LocationId === 'number');
  const anyVisitHasStaffId = visitsRaw.some((visit: Visit) => typeof visit?.StaffId === 'number');
  const [locations, staff] = await Promise.all([
    anyVisitHasLocationId ? locationNames(client, cache) : new Map<number, string>(),
    anyVisitHasStaffId ? staffNames(client, cache) : new Map<number, string>(),
  ]);

  const visits = visitsRaw.map((visit: Visit) => ({
    id: visit.Id,
    classId: visit.ClassId,
    className: visit.Name,
    startTime: visit.StartDateTime,
    endTime: visit.EndDateTime,
    locationId: visit.LocationId,
    location: nameFor(locations, visit.LocationId),
    staffId: visit.StaffId,
    instructor: nameFor(staff, visit.StaffId),
    signedIn: visit.SignedIn,
    webSignup: visit.WebSignup,
    lateCancel: visit.LateCancelled,
    serviceId: visit.ServiceId,
    serviceName: visit.ServiceName,
  }));

  const summary = {
    totalAttended: visits.filter(v => v.signedIn).length,
    totalNoShows: await countNoShows(visitsRaw, client, cache),
    totalLateCancels: visits.filter(v => v.lateCancel).length,
    byLocation: {} as Record<string, number>,
    byClassType: {} as Record<string, number>,
    byInstructor: {} as Record<string, number>,
  };

  visits.forEach((visit) => {
    if (!visit.signedIn) return;
    const location = rollupKeyOrSkip(visit.location, visit.locationId);
    const instructor = rollupKeyOrSkip(visit.instructor, visit.staffId);
    if (location !== undefined) {
      summary.byLocation[location] = (summary.byLocation[location] || 0) + 1;
    }
    if (visit.className !== undefined) {
      summary.byClassType[visit.className] = (summary.byClassType[visit.className] || 0) + 1;
    }
    if (instructor !== undefined) {
      summary.byInstructor[instructor] = (summary.byInstructor[instructor] || 0) + 1;
    }
  });

  return {
    visits,
    totalVisits: totalResults || visits.length,
    summary,
  };
}

export async function addClientArrivalTool(
  clientId: string,
  locationId: number,
  client: IMindbodyClient = mindbodyClient
): Promise<{
  success: boolean;
  arrivalAdded?: boolean;
  message: string;
}> {
  try {
    const response = await client.post<AddArrivalResponse>('/client/addarrival', {
      ClientId: clientId,
      LocationId: locationId,
    });

    const arrivalAdded = response?.ArrivalAdded;
    if (arrivalAdded === undefined || arrivalAdded === null) {
      return { success: false, message: ARRIVAL_OUTCOME_UNKNOWN_MESSAGE };
    }
    if (arrivalAdded === false) {
      return { success: false, arrivalAdded: false, message: NO_ARRIVAL_ADDED_MESSAGE };
    }

    return {
      success: true,
      arrivalAdded,
      message: FIXED_ARRIVAL_SUCCESS_MESSAGE,
    };
  } catch (error: unknown) {
    if (error instanceof UnknownWriteOutcomeError) {
      return { success: false, message: `${ARRIVAL_REQUEST_LOST_MESSAGE} Details: ${error.message}` };
    }
    return {
      success: false,
      arrivalAdded: false,
      message: errorMessage(error, 'Failed to check in client'),
    };
  }
}
