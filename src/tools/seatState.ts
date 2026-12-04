export type SeatState = 'waitlisted' | 'late-cancelled' | 'signed-in' | 'booked';

export function seatState(visit: any): SeatState {
  if (visit?.WaitlistInfo?.WaitlistId != null) return 'waitlisted';
  if (visit?.LateCancelled) return 'late-cancelled';
  if (visit?.SignedIn) return 'signed-in';
  return 'booked';
}
