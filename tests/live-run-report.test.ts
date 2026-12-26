import { describe, expect, it } from 'bun:test';
import { classSeatLeftoverLine, PLANNED_WRITES, saleLeftoverLines } from './live/run-report.js';

describe('live run banner', () => {
  it('names both committed sales and the two class seats a default run books', () => {
    const banner = PLANNED_WRITES.join('\n');
    expect(banner).toContain('one comp-paid sale');
    expect(banner).toContain('one custom-paid sale');
    expect(banner).toContain('two class seats (booked, then cancelled)');
  });
});

describe('live run LEFTOVERS', () => {
  it('lists each committed sale with its cart id and payment, and says so when the id is unknown', () => {
    expect(saleLeftoverLines([{ cartId: 'cart-501', paidWith: 'comp' }, { cartId: undefined, paidWith: 'custom' }])).toEqual([
      '   sale:           comp-paid, cart cart-501 — on the client above; not reversible through this server',
      '   sale:           custom-paid, cart id unknown — on the client above; not reversible through this server',
    ]);
  });

  it('says none when no sale was committed', () => {
    expect(saleLeftoverLines([])).toEqual(['   sale:           none']);
  });

  it('names only the class seats still booked, even when both bookings were for one class', () => {
    const line = classSeatLeftoverLine([{ classId: 77, cancelled: true }, { classId: 77, cancelled: false }]);
    expect(line).toBe('   class seats:    2 booked, 1 cancelled (LEFTOVER — cancel by hand: class 77)');
  });

  it('reports cancelled seats without calling them leftovers', () => {
    expect(classSeatLeftoverLine([{ classId: 77, cancelled: true }, { classId: 78, cancelled: true }])).toBe(
      '   class seats:    2 booked, 2 cancelled'
    );
  });

  it('says none when no class was booked', () => {
    expect(classSeatLeftoverLine([])).toBe('   class seats:    none');
  });
});
