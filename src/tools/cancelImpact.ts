import type { IMindbodyClient } from '../api/client.js';
import type { SimpleCache } from '../cache/index.js';
import { errorMessage } from '../utils/errors.js';
import { lookupAppointmentsForClient, ownedAppointmentRow } from './appointmentManagement.js';
import { getClientCompleteInfoTool } from './clientCompleteInfo.js';
import type { ClientBooking } from './clientSchedule.js';

export interface CancelImpact {
  observed: boolean;
  reason?: string;
  serviceId?: number;
  serviceName?: string;
  remainingBefore?: number;
  remainingAfter?: number;
  consumed?: number;
  accountBalanceBefore?: number;
  accountBalanceAfter?: number;
  accountBalanceDelta?: number;
  readAtBefore: string;
  readAtAfter?: string;
  caveats: string[];
}

export const IMPACT_CAVEATS: readonly string[] = [
  'Mindbody exposes no fee ledger: no fee amount is reported, and accountBalanceDelta is the only money signal.',
  'A fee may be posted outside the read window (after readAtAfter), so a zero accountBalanceDelta does not mean no charge.',
  'An unlimited plan has no remaining count, so its forfeit cannot be observed.',
  'consumed is remainingBefore minus remainingAfter as read. A site that draws the session at booking returns it on a normal cancel, which shows as a negative consumed.',
];

interface Snapshot {
  readAt: string;
  accountBalance?: number;
  service?: { name?: string; remaining?: number };
  missing?: string;
  error?: string;
}

export interface ServiceRef {
  serviceId?: number;
  reason?: string;
}

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export async function resolvePayingService(
  booking: ClientBooking,
  clientId: string,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<ServiceRef> {
  if (booking.kind !== 'appointment') {
    return booking.serviceId !== undefined && booking.serviceId > 0
      ? { serviceId: booking.serviceId }
      : { reason: 'the visit carries no ServiceId, so the paying service is unknown' };
  }
  const lookup = await lookupAppointmentsForClient(client, cache, clientId, [booking.appointmentId!], 0);
  if (!lookup.ok) return { reason: `could not read the appointment's ClientServiceId: ${lookup.reason}` };
  const owned = ownedAppointmentRow(lookup.rows ?? [], booking.appointmentId!, clientId);
  if ('reason' in owned) return { reason: `could not read the appointment's ClientServiceId: appointment ${owned.reason}` };
  const id = Number(owned.row?.ClientServiceId);
  return Number.isInteger(id) && id > 0
    ? { serviceId: id }
    : { reason: 'the appointment has no ClientServiceId, so the paying service is unknown' };
}

function withoutIdenticalRows<T extends { name?: string; remaining?: number }>(rows: T[]): T[] {
  return rows.filter((row, i) => rows.findIndex((r) => r.name === row.name && r.remaining === row.remaining) === i);
}

export async function readSnapshot(
  clientId: string,
  serviceId: number | undefined,
  client: IMindbodyClient,
  cache: SimpleCache
): Promise<Snapshot> {
  const readAt = new Date().toISOString();
  try {
    const info = await getClientCompleteInfoTool(clientId, { requiredClientData: ['Services', 'Memberships'] }, client, cache);
    const snapshot: Snapshot = { readAt, accountBalance: finite(info.client?.accountBalance) };
    if (serviceId === undefined) return snapshot;
    const rows = [
      ...info.services.filter((s) => s.id === serviceId).map((s) => ({ name: s.name, remaining: s.remaining })),
      ...info.memberships.filter((m) => m.id === serviceId).map((m) => ({ name: m.name, remaining: m.remainingClasses })),
    ];
    const distinct = withoutIdenticalRows(rows);
    if (distinct.length === 0) snapshot.missing = `client service ${serviceId} was not found on the client's account`;
    else if (distinct.length > 1) snapshot.missing = `client service ${serviceId} matched ${distinct.length} different rows; not guessing`;
    else snapshot.service = { name: distinct[0].name, remaining: finite(distinct[0].remaining) };
    return snapshot;
  } catch (error: unknown) {
    return { readAt, error: errorMessage(error, 'unknown error') };
  }
}

function accountBalanceDelta(before?: number, after?: number): number | undefined {
  return before !== undefined && after !== undefined ? Math.round((after - before) * 100) / 100 : undefined;
}

function beforeReason(ref: ServiceRef, before: Snapshot, remainingBefore: number | undefined): string | undefined {
  if (before.error) return `the before read failed: ${before.error}`;
  if (ref.reason) return ref.reason;
  if (before.missing) return before.missing;
  if (remainingBefore === undefined) {
    return `client service ${ref.serviceId} has no Remaining count (an unlimited plan), so a forfeit cannot be observed`;
  }
  return undefined;
}

function afterReason(ref: ServiceRef, after: Snapshot | undefined, remainingAfter: number | undefined): string | undefined {
  if (!after) return 'no cancellation was sent, so the after read was not made';
  if (after.error) return `the after read failed: ${after.error}`;
  if (after.missing) return `after the cancel, ${after.missing}`;
  if (remainingAfter === undefined) return `after the cancel, client service ${ref.serviceId} has no Remaining count`;
  return undefined;
}

function baseImpact(ref: ServiceRef, before: Snapshot, after?: Snapshot): CancelImpact {
  return {
    observed: false,
    serviceId: ref.serviceId,
    serviceName: before.service?.name ?? after?.service?.name,
    accountBalanceBefore: before.accountBalance,
    accountBalanceAfter: after?.accountBalance,
    readAtBefore: before.readAt,
    readAtAfter: after?.readAt,
    caveats: [...IMPACT_CAVEATS],
  };
}

export function buildImpact(ref: ServiceRef, before: Snapshot, after?: Snapshot): CancelImpact {
  const impact = baseImpact(ref, before, after);
  impact.accountBalanceDelta = accountBalanceDelta(impact.accountBalanceBefore, impact.accountBalanceAfter);

  const remainingBefore = before.service?.remaining;
  const remainingAfter = after?.service?.remaining;
  impact.remainingBefore = remainingBefore;
  impact.remainingAfter = remainingAfter;

  const reason = beforeReason(ref, before, remainingBefore) ?? afterReason(ref, after, remainingAfter);
  if (reason) {
    impact.reason = reason;
  } else {
    impact.observed = true;
    impact.consumed = remainingBefore - remainingAfter;
  }
  return impact;
}
