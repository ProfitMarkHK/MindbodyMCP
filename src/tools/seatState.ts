/**
 * The state of a client's seat in a class or enrollment session, read from a
 * Visit row (`GET /client/clientschedule`). One function decides it for every
 * cancel path (issue #102), so no caller reads the raw flags on its own.
 * Appointments are decided by their status instead (`appointmentStatus.ts`).
 */
export type SeatState = 'waitlisted' | 'late-cancelled' | 'signed-in' | 'booked';

/** Precedence: waitlisted, then late-cancelled, then signed-in, else booked. */
export function seatState(visit: any): SeatState {
  if (visit?.WaitlistInfo?.WaitlistId != null) return 'waitlisted';
  if (visit?.LateCancelled) return 'late-cancelled';
  if (visit?.SignedIn) return 'signed-in';
  return 'booked';
}
