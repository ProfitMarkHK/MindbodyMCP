/**
 * Which writes an appointment accepts, by its status. One table decides every
 * status × action pair (issue #101); a status outside the spec's enum is refused
 * for every action. Applies only to statuses read from
 * GET /appointment/staffappointments or GET /client/clientschedule, never to a
 * POST response, whose statuses are unreliable (#82).
 */

/** `Appointment.Status` in docs/openapi.json (the Visit.AppointmentStatus enum is identical). */
export const APPOINTMENT_STATUSES = [
  'None',
  'Requested',
  'Booked',
  'Completed',
  'Confirmed',
  'Arrived',
  'NoShow',
  'Cancelled',
  'LateCancelled',
] as const;
export type AppointmentStatus = (typeof APPOINTMENT_STATUSES)[number];

/** `details` is notes, staffId and resourceIds. */
export const APPOINTMENT_ACTIONS = [
  'details',
  'reschedule',
  'sessionType',
  'applyPayment',
  'confirm',
  'unconfirm',
  'arrive',
  'unarrive',
  'complete',
  'cancel',
] as const;
export type AppointmentAction = (typeof APPOINTMENT_ACTIONS)[number];

const ALL: readonly AppointmentAction[] = APPOINTMENT_ACTIONS;
const SETTLED: readonly AppointmentAction[] = ['details'];
const CLOSED: readonly AppointmentAction[] = [];

/** Decided 2026-11-29 (#101). A status without a row is a compile error. */
export const APPOINTMENT_ALLOWED_ACTIONS = {
  Booked: ALL,
  Confirmed: ALL,
  Requested: ALL,
  // An arrived client is present: cancelling is a front-desk correction, not an AI write.
  Arrived: ALL.filter((action) => action !== 'cancel'),
  // Checked out or missed: annotate only, so attendance and revenue cannot be replayed.
  Completed: SETTLED,
  NoShow: SETTLED,
  // Nothing in this server reverses a cancellation.
  Cancelled: CLOSED,
  LateCancelled: CLOSED,
  // Not a booking state; nothing has decided what a write to it would mean.
  None: CLOSED,
} as const satisfies Record<AppointmentStatus, readonly AppointmentAction[]>;

const STATUS_NOTE: Record<AppointmentStatus, string> = {
  Booked: 'which is open',
  Confirmed: 'which is open',
  Requested: 'which is open',
  Arrived: 'which means the client is present',
  Completed: "which has settled the appointment's outcome",
  NoShow: "which has settled the appointment's outcome",
  Cancelled: 'which is final',
  LateCancelled: 'which is final',
  None: 'which is not a booking state',
};

const ACTION_REFUSED: Record<Exclude<AppointmentAction, 'cancel'>, string> = {
  details: 'no update can be made to it',
  reschedule: 'it cannot be rescheduled',
  sessionType: 'its session type cannot be changed',
  applyPayment: 'a payment cannot be applied to it',
  confirm: 'it cannot be confirmed',
  unconfirm: 'it cannot be unconfirmed',
  arrive: 'it cannot be arrived',
  unarrive: 'it cannot be un-arrived',
  complete: 'it cannot be completed',
};

export function parseAppointmentStatus(raw: unknown): AppointmentStatus | null {
  return (APPOINTMENT_STATUSES as readonly unknown[]).includes(raw) ? (raw as AppointmentStatus) : null;
}

/** Why `action` may not be applied to an appointment whose read status is `raw`, or null if it may. */
export function appointmentRefusal(raw: unknown, action: AppointmentAction): string | null {
  const status = parseAppointmentStatus(raw);
  if (status === null) {
    return `appointment status ${JSON.stringify(raw)} is not a known Mindbody appointment status; nothing is written to it`;
  }
  const allowed: readonly AppointmentAction[] = APPOINTMENT_ALLOWED_ACTIONS[status];
  if (allowed.includes(action)) return null;
  if (action === 'cancel') {
    const hint = status === 'Arrived'
      ? '; un-arrive it (updateAppointment execute "unarrive") or cancel it in Mindbody directly'
      : '';
    return `appointment status is ${status}, which cannot be cancelled${hint}`;
  }
  const onlyDetails = allowed.includes('details') ? '; only its notes, staff and resources can still be changed' : '';
  return `appointment status is ${status}, ${STATUS_NOTE[status]}; ${ACTION_REFUSED[action]}${onlyDetails}`;
}
