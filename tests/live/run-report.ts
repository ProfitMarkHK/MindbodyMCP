export const PLANNED_WRITES: readonly string[] = [
  'one client, one appointment, one comp-paid sale, one custom-paid sale,',
  'two class seats (booked, then cancelled) and one account-credit contract',
  '(no payment instrument is ever sent)',
];

export interface CommittedSale {
  cartId: string | undefined;
  paidWith: 'comp' | 'custom';
}

export interface BookedClassSeat {
  classId: number;
  cancelled: boolean;
}

export function saleLeftoverLines(sales: CommittedSale[]): string[] {
  if (sales.length === 0) return ['   sale:           none'];
  return sales.map(
    (sale) =>
      `   sale:           ${sale.paidWith}-paid, cart ${sale.cartId ?? 'id unknown'} — on the client above; not reversible through this server`
  );
}

export function classSeatLeftoverLine(seats: BookedClassSeat[]): string {
  if (seats.length === 0) return '   class seats:    none';
  const stillBooked = seats.filter((seat) => !seat.cancelled).map((seat) => `class ${seat.classId}`);
  const summary = `   class seats:    ${seats.length} booked, ${seats.length - stillBooked.length} cancelled`;
  return stillBooked.length === 0 ? summary : `${summary} (LEFTOVER — cancel by hand: ${stillBooked.join(', ')})`;
}
